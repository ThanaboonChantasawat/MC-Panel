import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createReadStream, existsSync } from 'node:fs'
import { cp, mkdir, rm, statfs, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { hasPlugins, loaderOf } from '../shared/types.ts'
import type { BackupInfo, BackupPlan, Backups as BackupList, Machine, NewServer, ServerInfo, TrashInfo, Unneeded, WorldUpload, DatapackInfo, LooseDatapack, FoundMod, FriendMod, ModUpdate, Report, Template, Trial, Crash, PastCrash, Slow, StarterMod, ToolsInfo } from '../shared/types.ts'
import { ASIDE, Backups, levelName, move, worldFolders, type Step } from './backups.ts'
import { Commands } from './commands.ts'
import { Players } from './players.ts'
import { healthOf } from './health.ts'
import { LandMaker, Pictures } from './land.ts'
import { Online } from './online.ts'
import { Awake } from './awake.ts'
import { copyServer } from './clone.ts'
import { applyUpdates, findUpdates } from './updates.ts'
import { explainCrash } from './crash.ts'
import { makeReport } from './report.ts'
import { checkConnection, findSlow, presets, PROPS, space } from './tools.ts'
import { Copies } from './copies.ts'
import { Configs } from './configs.ts'
import { friendMods, friendsReadme, installMod, projectsHere, stillNeeded, unneededMods } from './addons.ts'
import { loadersOf, Modrinth, notHere, type What } from './modrinth.ts'
import { Datapacks } from './datapacks.ts'
import { Alerts } from './alerts.ts'
import type { Db, ServerRow } from './db.ts'
import { download } from './download.ts'
import { messageOf, UserError } from './errors.ts'
import { checkRoot, freeFolder, lanAddresses, portFree, readPort, readProperty, setProperty, writeProperties } from './files.ts'
import { runInstaller } from './installer.ts'
import { JavaStore } from './java.ts'
import { Mods } from './mods.ts'
import type { Change } from './formats.ts'
import { Runner, type RunnerOptions } from './runner.ts'
import { compareVersions, Sources, type Urls } from './sources.ts'
import { readIcon, removeIcon, saveIcon } from './icon.ts'
import { packTarget } from './packs.ts'
import { Uploads } from './uploads.ts'
import { inspectServer } from './import.ts'
import { worldTarget } from './worlds.ts'
import { filesUnder, unzip, writeZip } from './zip.ts'

const GB = 1024 ** 3
const FIRST_PORT = 25565

interface Entry {
  row: ServerRow
  runner: Runner
  install: { phase: string; progress: number } | null
  mods: Mods | null
  /** The plugins folder of a server that has mods too */
  plugins?: Mods
  /** True from the moment Play is pressed until Java exists, so two presses cannot start it twice */
  preparing: boolean
  /** The one thing being done to its files right now. Nothing else may touch them, and Play waits */
  job: { text: string; progress: number | null; stop: AbortController; done: Promise<unknown> } | null
  /** Set while a backup before a change is being made, so many changes at once share it */
  safety: Promise<void> | null
  commands: Commands
  online: Online
  land: LandMaker
  /** The running job itself is changing mods */
  ownJob: boolean
  /** Started without any datapacks */
  safe: boolean
  /** When it crashed, as far as that is recent */
  crashes: number[]
}

const hidden = (e: Entry) => e.row.state === 'trashed' || e.row.state === 'detached' || e.row.state === 'template'

/** After this many crashes in this time it stays off, because starting again does not help */
const CRASHES = 3
const CRASH_TIME = 15 * 60_000
const REVIVE_MS = 5000

/** What Best settings changed, to put it back */
interface Undo {
  at: string
  name: string
  minRam: number
  maxRam: number
  props: Record<string, string | null>
  mods: string[]
}
const HOUR = 3_600_000
const PLAYING = 'playing'
const PLAN: BackupPlan = { every: 3, keep: 10 }

export class Manager extends EventEmitter<{ change: [ServerInfo]; gone: [string]; crashed: [{ name: string; problem: string; again: boolean; often: boolean }] }> {
  readonly sources: Sources
  private db: Db
  private java: JavaStore
  private runnerOptions: RunnerOptions
  private entries = new Map<string, Entry>()
  private closing = false
  private trying = new Set<string>()
  private watching = new Set<string>()
  private slowError = new Map<string, string>()
  /** Off in tests, which should not hold the computer awake */
  keepAwake = false
  readonly backups: Backups
  readonly uploads: Uploads
  readonly configs: Configs
  private packs: Datapacks
  readonly modrinth: Modrinth
  readonly copies: Copies
  readonly alerts: Alerts
  readonly pictures: Pictures
  private people: Players
  readonly awake: Awake
  private cpu = { at: 0, idle: 0, total: 0, percent: null as number | null }
  private disk: Machine['disk'] = null
  private clock: NodeJS.Timeout
  private stopInstallers = new AbortController()

  constructor(db: Db, dataDir: string, urls?: Urls, runnerOptions: RunnerOptions = {}) {
    super()
    this.setMaxListeners(0)
    this.db = db
    this.pictures = new Pictures(dataDir)
    this.runnerOptions = runnerOptions
    this.sources = new Sources(urls)
    this.java = new JavaStore(dataDir, this.sources.urls)
    for (const row of db.servers()) {
      if (row.state === 'installing') {
        row.state = 'failed'
        row.problem = 'The panel was closed before this finished. Try again.'
        db.saveServer(row)
      }
      this.track(row)
    }
    this.backups = new Backups(db, dataDir)
    this.backups.made = () => void this.copies.run(true)
    this.uploads = new Uploads(dataDir)
    this.configs = new Configs(db, dataDir)
    this.packs = new Datapacks(db)
    this.people = new Players(db, this.sources.urls.names)
    this.copies = new Copies(db, dataDir, (id) => this.entries.get(id)?.row.name ?? 'server')
    this.alerts = new Alerts(db, this.sources.urls.discord)
    this.copies.failed = (problem) => void this.alerts.send(`The second copy of the backups did not work. ${problem}`)
    this.on('crashed', (c) => void this.alerts.send(`**${c.name}** crashed. ${c.problem}\n${c.again ? 'It is being started again.' : c.often ? 'It keeps crashing, so it stays off now.' : 'It is off now.'}`))
    this.awake = new Awake(() => {})
    this.modrinth = new Modrinth(this.sources.urls.modrinth)
    void this.uploads.tidy(db.servers().map((r) => (JSON.parse(db.get(`pack:${r.id}`) ?? 'null') as { file: string } | null)?.file ?? ''))
    void this.backups.tidy(db.servers()).catch(() => {})
    this.clock = setInterval(() => this.tick(), 60_000)
    this.clock.unref()
  }

  get defaultRoot() {
    return path.join(os.homedir(), 'minecraft-servers')
  }
  get root() {
    return this.db.get('root') ?? this.defaultRoot
  }
  async setRoot(folder: string) {
    const root = checkRoot(folder)
    try {
      await mkdir(root, { recursive: true })
    } catch {
      throw new UserError(`The folder ${root} could not be made. Pick another place.`)
    }
    this.db.set('root', root)
  }

  machine(): Machine {
    const total = os.totalmem() / GB
    const whole = Math.round(total)
    return {
      totalGb: whole,
      usedGb: Math.round((total - os.freemem() / GB) * 10) / 10,
      // Leave Windows about 4 GB, but never go below 2 GB on a small computer
      maxServerGb: Math.max(2, whole - 4),
      addresses: lanAddresses(),
      cpu: this.measureCpu(),
      disk: this.disk,
      power: this.awake.power,
    }
  }

  private measureCpu(): number | null {
    const now = Date.now()
    if (now - this.cpu.at < 2000) return this.cpu.percent
    let idle = 0
    let total = 0
    for (const { times } of os.cpus()) {
      idle += times.idle
      total += times.user + times.nice + times.sys + times.irq + times.idle
    }
    const percent = this.cpu.at ? Math.round((1 - (idle - this.cpu.idle) / Math.max(1, total - this.cpu.total)) * 100) : null
    this.cpu = { at: now, idle, total, percent }
    // The servers folder may not exist before the first server
    void statfs(existsSync(this.root) ? this.root : os.homedir()).then((f) => (this.disk = { freeGb: Math.round((f.bavail * f.bsize) / GB), totalGb: Math.round((f.blocks * f.bsize) / GB) })).catch(() => {})
    return percent
  }

  private track(row: ServerRow): Entry {
    const runner = new Runner(this.runnerOptions)
    const paper = hasPlugins(row.type)
    const online = new Online(runner, paper, () => {
      this.changed(entry)
      entry.land.playersChanged()
    })
    const land = new LandMaker(row, runner, online, this.db, this.pictures, () => {
      runner.say('The land is ready, so the server turns off.')
      void this.stop(row.id).catch(() => {})
    })
    const entry: Entry = { row, runner, commands: new Commands(runner, paper), online, land, install: null, mods: null, preparing: false, job: null, safety: null, safe: false, ownJob: false, crashes: [] }
    this.entries.set(row.id, entry)
    let wasRunning = false
    entry.runner.on('change', () => {
      if (entry.runner.status === 'running' && !wasRunning) {
        entry.row.lastPlayed = new Date().toISOString()
        this.db.saveServer(entry.row)
        // The world keeps changing from here on, so no backup made earlier or meanwhile counts as the way back
        this.db.set(`since:${row.id}`, PLAYING)
        this.db.unset(`starter:${row.id}`)
        // The order and new packs are only known to the game once it runs
        entry.online.soon(1000)
        entry.land.ready()
        if (!entry.safe) void this.packs.sync(row, entry.runner).catch((e) => entry.runner.say(`The datapacks could not be put in order. ${messageOf(e)}`))
      }
      wasRunning = entry.runner.status === 'running'
      if (this.keepAwake) this.awake.set([...this.entries.values()].some((e) => e.runner.alive))
      this.changed(entry)
    })
    // A copy made while the server was going down cannot be trusted
    entry.runner.on('ended', () => {
      const starters = entry.runner.problem && this.db.get(`starter:${row.id}`)
      if (starters && !this.closing) {
        this.db.unset(`starter:${row.id}`)
        void this.withoutStarters(entry, JSON.parse(starters)).catch((e) => entry.runner.say(messageOf(e)))
      }
      entry.job?.stop.abort()
      if (entry.runner.crashed && !this.closing && row.state === 'ready' && !this.isTrial(row.id)) void this.crashedNow(entry).catch((e) => entry.runner.say(messageOf(e)))
      if (!this.closing && this.db.get(`since:${row.id}`) === PLAYING) this.db.set(`since:${row.id}`, new Date().toISOString())
    })
    return entry
  }

  private isTrial(id: string) {
    return [...this.trying].some((t) => this.trial(t)?.copy === id)
  }

  /** Writes down what broke, then starts the server again unless it keeps crashing */
  private async crashedNow(entry: Entry) {
    const { row, runner } = entry
    const now = Date.now()
    entry.crashes = [...entry.crashes.filter((t) => now - t < CRASH_TIME), now]
    const again = this.db.get(`revive:${row.id}`) !== '0' && !entry.safe && entry.crashes.length <= CRASHES
    const problem = runner.problem ?? 'The server closed by itself.'
    // Read before anything starts, because the console and the problem belong to the newest run
    const crash = await this.crash(row.id).catch(() => null)
    if (this.closing) return
    this.db.set(`crash:${row.id}`, JSON.stringify({ at: new Date(now).toISOString(), crash: crash && { ...crash, log: crash.log.slice(0, 60) } }))
    this.emit('crashed', { name: row.name, problem, again, often: entry.crashes.length > CRASHES })
    this.changed(entry)
    if (!again) {
      if (entry.crashes.length > CRASHES) runner.say(`It crashed ${entry.crashes.length} times in a short while, so it stays off now.`)
      return
    }
    runner.say('Starting it again in a moment.')
    const started = runner.startedAt
    await new Promise((r) => setTimeout(r, this.runnerOptions.reviveMs ?? REVIVE_MS).unref())
    // A backup that was cut off by the crash may still be tidying up
    await entry.job?.done.catch(() => {})
    // The owner may have started, moved or changed it in the meantime
    if (this.closing || runner.alive || entry.preparing || runner.startedAt !== started || row.state !== 'ready' || this.db.get(`revive:${row.id}`) === '0') return
    const failed = await this.start(row.id).then(() => null, messageOf)
    if (failed) runner.say(`It could not be started again. ${failed}`)
    if (failed || (!(await this.settled(entry, 15 * 60_000)) && !this.closing && !runner.alive)) this.emit('crashed', { name: row.name, problem: `It did not start again. ${failed ?? runner.problem ?? ''}`.trim(), again: false, often: false })
  }
  pastCrash(id: string): PastCrash | null {
    this.entry(id)
    const past = JSON.parse(this.db.get(`crash:${id}`) ?? 'null') as PastCrash | null
    return past?.crash ? past : null
  }
  seenCrash(id: string) {
    this.db.unset(`crash:${id}`)
    this.changed(this.entry(id))
  }

  private changed(entry: Entry) {
    if (this.entries.has(entry.row.id) && !hidden(entry)) this.emit('change', this.info(entry))
  }

  private info({ row, runner, install, preparing, job, online }: Entry): ServerInfo {
    const { id, name, type, build, version, java, minRam, maxRam, port, folder, lastPlayed } = row
    const base = { id, name, type, loader: loaderOf({ type, build }), version, java, minRam, maxRam, port, folder, lastPlayed, stuck: runner.stuck, online: online.players, maxPlayers: online.max, job: job && { text: job.text, progress: job.progress }, imported: this.db.get(`imported:${id}`) !== null, crashed: (JSON.parse(this.db.get(`crash:${id}`) ?? 'null') as { at: string } | null)?.at ?? null, revive: this.db.get(`revive:${id}`) !== '0' }
    if (row.state === 'installing' || row.state === 'failed') {
      return { ...base, status: row.state, phase: install?.phase ?? '', progress: install ? Math.round(install.progress) : null, problem: row.problem }
    }
    if (preparing) return { ...base, status: 'starting', phase: install?.phase ?? 'Getting ready', progress: 2, problem: null }
    return { ...base, status: runner.status, phase: runner.phase, progress: runner.progress, problem: runner.problem }
  }

  private entry(id: string): Entry {
    const e = this.entries.get(id)
    if (!e || hidden(e)) throw new UserError('That server does not exist.', 404)
    return e
  }

  private shown() {
    return [...this.entries.values()].filter((e) => !hidden(e))
  }

  list(): ServerInfo[] {
    return this.shown().map((e) => this.info(e))
  }
  get(id: string): ServerInfo {
    return this.info(this.entry(id))
  }
  runner(id: string): Runner {
    return this.entry(id).runner
  }

  /** plugins: the other folder of a server that loads both */
  mods(id: string, plugins = false): Mods {
    const entry = this.entry(id)
    if (plugins && entry.row.type === 'arclight') {
      return (entry.plugins ??= new Mods('paper', entry.row.version, entry.row.folder, () => this.mustBeOff(entry, entry.ownJob), () => this.safety(entry, 'Before changing plugins')))
    }
    entry.mods ??= new Mods(loaderOf(entry.row), entry.row.version, entry.row.folder, () => this.mustBeOff(entry, entry.ownJob), () => this.safety(entry, `Before changing ${entry.row.type === 'paper' ? 'plugins' : 'mods'}`))
    return entry.mods
  }

  /** Files may only be changed while Java does not have them open and nothing else is working on them */
  private mustBeOff(entry: Entry, own = false) {
    if (entry.row.state !== 'ready') throw new UserError('This server is not ready yet.', 409)
    if (entry.runner.alive || entry.preparing) throw new UserError('Stop the server first. It keeps these files open while it is on.', 409)
    if (entry.job && !own) throw new UserError(`Wait a moment. ${entry.job.text}.`, 409)
  }

  /** Runs something that works on a server's files, one at a time, and shows how far it is */
  private async run<T>(entry: Entry, text: string, work: (s: Step) => Promise<T>): Promise<T> {
    if (this.closing) throw new UserError('The panel is closing.', 409)
    if (entry.job) throw new UserError(`Wait a moment. ${entry.job.text}.`, 409)
    if (entry.preparing) throw new UserError('Wait until the server is on, then try again.', 409)
    const stop = new AbortController()
    let last = 0
    const job: NonNullable<Entry['job']> = { text, progress: null, stop, done: Promise.resolve() }
    const step: Step['step'] = (phase, fraction) => {
      const same = job.text === phase
      job.text = phase
      job.progress = fraction === undefined ? null : Math.round(fraction * 100)
      if (same && Date.now() - last < 250) return
      last = Date.now()
      this.changed(entry)
    }
    entry.job = job
    this.changed(entry)
    const going = work({ signal: stop.signal, step })
    job.done = going.catch(() => {})
    try {
      return await going
    } finally {
      entry.job = null
      if (!this.closing) this.changed(entry)
    }
  }

  // Backups

  private plan(id: string): BackupPlan {
    return { ...PLAN, ...JSON.parse(this.db.get(`backups:${id}`) ?? '{}') }
  }
  setPlan(id: string, plan: BackupPlan) {
    this.entry(id)
    this.db.set(`backups:${id}`, JSON.stringify(plan))
  }

  async listBackups(id: string): Promise<BackupList> {
    const { row } = this.entry(id)
    const disk = await statfs(row.folder).catch(() => null)
    const list = this.db.backups(id).map(({ id, made, kind, name, what, size, note, copied, path: p }): BackupInfo => ({ id, made, kind, name, what, size, note, copied, there: existsSync(p) }))
    return { ...this.plan(id), list, freeBytes: disk ? disk.bavail * disk.bsize : 0 }
  }

  backUp(id: string, name: string) {
    const entry = this.entry(id)
    if (entry.row.state !== 'ready') throw new UserError('This server is not ready yet.', 409)
    if (entry.runner.alive && entry.runner.status !== 'running') throw new UserError('Wait until the server is fully on or off, then make the backup.', 409)
    return this.run(entry, 'Getting the backup ready', (s) => this.backups.make(entry.row, entry.runner, 'user', name.trim() || 'Made by you', 'all', s))
  }

  async restore(id: string, backup: string, what: 'world' | 'all') {
    const entry = this.entry(id)
    this.mustBeOff(entry)
    const b = this.backups.find(id, backup)
    await this.run(entry, 'Getting the backup ready', (s) => this.backups.restore(entry.row, b, what, s))
    await this.otherWorld(entry)
    entry.runner.say(`${what === 'all' ? 'The world, mods and settings were' : 'The world was'} put back from the backup "${b.name}". What was there before is kept under Backups.`)
  }

  async removeBackup(id: string, backup: string) {
    const entry = this.entry(id)
    if (entry.job) throw new UserError(`Wait a moment. ${entry.job.text}.`, 409)
    await this.backups.remove(id, backup)
  }

  /**
   * Makes a full backup before a change, unless the server has not been on since the last one: then that one still
   * holds the world as it is, and is the better point to go back to
   */
  async safety(entry: Entry, name: string): Promise<void> {
    if (entry.safety) return entry.safety
    const since = this.db.get(`since:${entry.row.id}`)
    // Never played, so there is nothing to lose
    if (!since) return
    // The panel was closed the hard way while the server was on
    if (since === PLAYING) this.db.set(`since:${entry.row.id}`, new Date().toISOString())
    if (this.db.backups(entry.row.id).some((b) => b.what === 'all' && b.kind !== 'aside' && since !== PLAYING && b.made > since && existsSync(b.path))) return
    entry.safety = this.run(entry, 'Getting the backup ready', async (s) => {
      await this.backups.make(entry.row, entry.runner, 'change', name, 'all', s)
    }).finally(() => (entry.safety = null))
    return entry.safety
  }

  /** Once a minute: makes the backups that are due */
  private tick() {
    if (!this.closing) {
      void this.copies.run()
      void this.alerts.checkSpace(this.root)
    }
    for (const entry of this.shown()) {
      const { row, runner } = entry
      void entry.land.check()
      const { every, keep } = this.plan(row.id)
      if (!every || runner.status !== 'running' || entry.job || this.closing) continue
      const last = this.db.backups(row.id).find((b) => b.kind !== 'aside')?.made ?? ''
      const from = Math.max(Date.parse(last) || 0, Date.parse(row.lastPlayed ?? '') || 0)
      if (Date.now() - from < every * HOUR) continue
      this.run(entry, 'Getting the backup ready', async (s) => {
        await this.backups.make(row, runner, 'scheduled', 'Automatic', 'world', s)
        await this.backups.prune(row.id, keep)
      }).then(() => this.db.unset(`backup:failed:${row.id}`), (e) => {
        runner.say(`The automatic backup did not work. ${messageOf(e)}`)
        // It is tried again every minute, so only the first one is worth a message. Being stopped halfway is not a failure
        if (this.closing || runner.status !== 'running' || this.db.get(`backup:failed:${row.id}`)) return
        this.db.set(`backup:failed:${row.id}`, '1')
        void this.alerts.send(`The automatic backup of **${row.name}** did not work. ${messageOf(e)}`)
      })
    }
  }

  // Trash

  private trashOf(id: string): { from: string; at: string; state: ServerRow['state'] } {
    return JSON.parse(this.db.get(`trash:${id}`) ?? 'null') ?? { from: '', at: '', state: 'ready' }
  }

  /** Moves the whole folder to a _trash folder beside it. Nothing is deleted */
  async trash(id: string) {
    const entry = this.entry(id)
    const { row } = entry
    if (row.state === 'installing') throw new UserError('Wait until the installation has finished.', 409)
    if (row.state === 'ready') this.mustBeOff(entry)
    await this.moveToTrash(entry)
  }
  private async moveToTrash(entry: Entry) {
    const { row } = entry
    const { id } = row
    await this.run(entry, 'Moving to Trash', async () => {
      const at = new Date().toISOString()
      const to = path.join(path.dirname(row.folder), '_trash', `${path.basename(row.folder)} ${Date.now()}`)
      if (existsSync(row.folder)) await move(row.folder, to)
      this.db.set(`trash:${id}`, JSON.stringify({ from: row.folder, at, state: row.state }))
      // Files set aside by a restore moved along with the folder
      for (const b of this.db.backups(id)) if (b.kind === 'aside') this.db.setBackup(b.id, { path: path.join(to, path.relative(row.folder, b.path)) })
      Object.assign(row, { folder: to, state: 'trashed' })
      this.db.saveServer(row)
    })
    entry.mods = null
    this.emit('gone', id)
  }

  private trashed(id: string): Entry {
    const e = this.entries.get(id)
    if (e?.row.state !== 'trashed') throw new UserError('That server is not in Trash.', 404)
    return e
  }

  async listTrash(): Promise<TrashInfo[]> {
    const all = [...this.entries.values()].filter((e) => e.row.state === 'trashed')
    return Promise.all(
      all.map(async ({ row }) => {
        const files = await filesUnder(path.dirname(row.folder), path.basename(row.folder), true)
        const own = files.reduce((n, f) => n + f.size, 0)
        const saved = this.db.backups(row.id).filter((b) => b.kind !== 'aside').reduce((n, b) => n + b.size, 0)
        return { id: row.id, name: row.name, type: row.type, version: row.version, at: this.trashOf(row.id).at, size: own + saved, folder: row.folder }
      }),
    )
  }

  async putBack(id: string): Promise<ServerInfo> {
    const entry = this.trashed(id)
    const { row } = entry
    const { from, state } = this.trashOf(id)
    const others = this.shown().map((e) => e.row)
    const to = existsSync(from) || others.some((r) => r.folder.toLowerCase() === from.toLowerCase()) ? freeFolder(path.dirname(from), path.basename(from), others.map((r) => r.folder)) : from
    const old = row.folder
    if (existsSync(old)) await move(old, to)
    for (const b of this.db.backups(id)) if (b.kind === 'aside') this.db.setBackup(b.id, { path: path.join(to, path.relative(old, b.path)) })
    Object.assign(row, { folder: to, state })
    // Another server may have been given its port in the meantime
    if (others.some((r) => r.port === row.port)) {
      row.port = this.nextPort()
      if (existsSync(path.join(to, 'server.properties'))) await setProperty(to, 'server-port', String(row.port))
    }
    this.db.saveServer(row)
    this.db.unset(`trash:${id}`)
    entry.mods = null
    this.changed(entry)
    return this.info(entry)
  }

  async deleteForever(id: string) {
    const { row } = this.trashed(id)
    const full = path.resolve(row.folder)
    // Checked again here, because this cannot be undone
    if (path.basename(path.dirname(full)) !== '_trash' || path.parse(full).root === full) throw new UserError('This folder is not in Trash, so it was left alone.', 409)
    await rm(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {
      throw new UserError('Some files are in use by another program. Close it and try again.', 409)
    })
    await this.backups.removeAll(id)
    await this.pictures.forget(id)
    this.entries.delete(id)
    this.db.forget(id)
  }

  // Existing servers and worlds

  /** Adds a server folder as it is. Nothing in it is moved or changed, except the EULA when the owner just accepted it */
  async importServer(input: { folder: string; name: string; eula: boolean }): Promise<ServerInfo> {
    const found = await inspectServer(input.folder)
    if (!found.eula && !input.eula) throw new UserError('The Minecraft EULA must be accepted first.')
    const same = [...this.entries.values()].find((e) => path.resolve(e.row.folder).toLowerCase() === found.folder.toLowerCase())
    if (same && !hidden(same)) throw new UserError(`This folder is already in the panel, as "${same.row.name}".`, 409)
    if (same?.row.state === 'trashed') throw new UserError('This folder is in Trash. Put it back from there.', 409)
    const java = await this.sources.javaFor(found.version)
    if (!found.eula) await writeFile(path.join(found.folder, 'eula.txt'), 'eula=true\n')
    const heavy = ['forge', 'neoforge'].includes(loaderOf(found))
    const facts = { name: input.name.trim() || found.name, type: found.type, version: found.version, build: found.build, jar: found.jar, java, port: (await readPort(found.folder)) ?? FIRST_PORT, state: 'ready' as const, problem: null }
    let entry = same
    if (entry) {
      // It was here before, so its backups and settings are still known
      Object.assign(entry.row, facts)
      entry.mods = null
      this.db.saveServer(entry.row)
    } else {
      const max = Math.min(found.mods > 100 ? 8 : heavy ? 6 : 4, this.machine().maxServerGb)
      const row: ServerRow = { id: randomUUID(), ...facts, minRam: Math.min(2, max), maxRam: max, folder: found.folder, lastPlayed: null }
      this.db.addServer(row)
      entry = this.track(row)
    }
    const { id } = entry.row
    this.db.set(`imported:${id}`, '1')
    // It may have been played outside the panel, so the first change needs a backup
    this.db.set(`since:${id}`, new Date().toISOString())
    this.changed(entry)
    return this.info(entry)
  }

  /** Takes an imported server off the list and leaves every file where it is */
  detach(id: string) {
    const entry = this.entry(id)
    if (this.db.get(`imported:${id}`) === null) throw new UserError('This server was made by the panel. Move it to Trash instead.', 409)
    this.mustBeOff(entry)
    entry.row.state = 'detached'
    this.db.saveServer(entry.row)
    this.emit('gone', id)
  }

  async lookAtWorld(id: string, name: string, body: Readable): Promise<WorldUpload> {
    const { row } = this.entry(id)
    const { root: _, parts: __, mods, ...world } = await this.uploads.addWorld(id, name, body)
    if (world.version && /^\d+(\.\d+)+$/.test(world.version) && compareVersions(world.version, row.version) > 0) {
      await this.uploads.forgetWorld(world.id)
      throw new UserError(`This world was last played in Minecraft ${world.version}. A server on ${row.version} would damage it. Make a server with ${world.version} or newer.`, 409)
    }
    const have = row.type === 'vanilla' || row.type === 'paper' ? new Set<string>() : await this.mods(id).loadedIds()
    return {
      id: world.id, name: world.name ?? name.replace(/\.zip$/i, ''), version: world.version, missing: mods.filter((m) => !have.has(m)),
      older: !!world.version && world.version !== row.version, replaces: worldFolders(await levelName(row.folder)).some((w) => existsSync(path.join(row.folder, w))),
    }
  }

  /** Puts a sent world in place. The current one is set aside and shows up under Backups */
  async useWorld(id: string, upload: string) {
    const entry = this.entry(id)
    const { row } = entry
    this.mustBeOff(entry)
    const w = this.uploads.world(id, upload)
    await this.run(entry, 'Unpacking the world', async ({ signal, step }) => {
      const level = await levelName(row.folder)
      const threeFolders = row.type === 'paper' && compareVersions(row.version, '26.1') < 0
      const incoming = path.join(row.folder, ASIDE, `.new-${upload}`)
      try {
        await unzip(w.file, incoming, { signal, rename: (n) => worldTarget(w.facts.root, level, threeFolders, n), onProgress: (f) => step('Unpacking the world', f) })
        step('Putting it in place')
        await this.backups.swap(row, incoming, worldFolders(level), worldFolders(level).map((n) => [n, n]), 'world', `Before the world "${(w.facts.name ?? 'new').slice(0, 40)}"`)
      } finally {
        await rm(incoming, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
      }
    })
    await this.uploads.forgetWorld(upload)
    await this.otherWorld(entry)
  }

  /**
   * Sets the world aside, so the next start makes a new one. The old one shows up under Backups.
   * keep: the datapacks go along. They are copied, so the old world still has its own
   */
  async newWorld(id: string, seed: string, keep: boolean) {
    const entry = this.entry(id)
    const { row, runner } = entry
    this.mustBeOff(entry)
    await this.run(entry, 'Setting the old world aside', async () => {
      // Changes that wait for the next start could otherwise bring back another seed or world name
      for (const line of await this.configs.flush(row)) runner.say(line)
      await this.packs.settle(row)
      const level = await levelName(row.folder)
      const incoming = path.join(row.folder, ASIDE, `.new-${randomUUID()}`)
      try {
        // Forge and NeoForge keep the settings of some mods inside the world
        for (const part of ['serverconfig', ...(keep ? ['datapacks', 'datapacks-off'] : [])]) {
          const from = path.join(row.folder, level, part)
          if (existsSync(from)) await cp(from, path.join(incoming, level, part), { recursive: true, preserveTimestamps: true })
        }
        // Also when it is empty, or the new world would be the old one again
        await setProperty(row.folder, 'level-seed', seed.trim())
        await this.backups.swap(row, incoming, worldFolders(level), [[level, level]], 'world', 'Before the new world')
      } finally {
        await rm(incoming, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
      }
    })
    await this.otherWorld(entry)
    runner.say('The old world is kept under Backups. A new one is made the next time the server starts.')
  }

  /** What was remembered about the land and the last safety backup belongs to the world that was here before */
  private async otherWorld({ row, land }: Entry) {
    this.db.set(`since:${row.id}`, new Date().toISOString())
    await land.cancel()
    await this.pictures.forget(row.id)
  }

  // Settings files

  /** Names and IDs of the mods and plugins, to tell whose settings a file holds */
  private async owners(row: ServerRow) {
    if (row.type === 'vanilla') return []
    const places = [this.mods(row.id), ...(row.type === 'arclight' ? [this.mods(row.id, true)] : [])]
    return (await Promise.all(places.map((m) => m.known().catch(() => [])))).flat()
  }
  async listConfigs(id: string) {
    const { row } = this.config(id)
    return this.configs.list(row, await this.owners(row))
  }
  async searchConfigs(id: string, words: string) {
    const { row } = this.config(id)
    return this.configs.search(row, words, await this.owners(row))
  }

  /** Settings can be read and changed at any time, but not while a restore moves the files */
  config(id: string): { row: ServerRow; on: boolean } {
    const entry = this.entry(id)
    if (entry.row.state !== 'ready') throw new UserError('This server is not ready yet.', 409)
    if (entry.job && !entry.runner.alive) throw new UserError(`Wait a moment. ${entry.job.text}.`, 409)
    return { row: entry.row, on: entry.runner.alive || entry.preparing }
  }

  async saveConfig(id: string, file: string, hash: string, change: { changes: Change[] } | { text: string }): Promise<{ waits: boolean }> {
    const { row, on } = this.config(id)
    const { commands, waits } = await this.configs.save(row, file, hash, change, on)
    const { runner } = this.entry(id)
    if (runner.status === 'running') for (const c of commands) runner.send(c)
    return { waits: waits || (commands.length > 0 && runner.status !== 'running') }
  }

  // Picture

  async icon(id: string): Promise<{ image: string | null }> {
    return { image: await readIcon(this.entry(id).row.folder) }
  }

  /** The server reads it only while starting, so this is fine at any time except while files are moved */
  async setIcon(id: string, body: Readable | null): Promise<{ image: string | null }> {
    const { row } = this.config(id)
    await (body ? saveIcon(row.folder, body) : removeIcon(row.folder))
    return this.icon(id)
  }

  // Datapacks

  async listDatapacks(id: string): Promise<DatapackInfo[]> {
    return this.packs.list(this.entry(id).row)
  }

  async looseDatapacks(id: string): Promise<LooseDatapack[]> {
    const { row } = this.entry(id)
    return row.state === 'ready' ? this.packs.loose(row) : []
  }

  async addLooseDatapacks(id: string): Promise<{ added: string[] }> {
    const entry = this.entry(id)
    this.mustBeOff(entry)
    await this.safety(entry, 'Before changing datapacks')
    return { added: await this.run(entry, 'Adding the datapacks', () => this.packs.addLoose(entry.row)) }
  }

  private packReady(entry: Entry, world: boolean) {
    if (entry.row.state !== 'ready') throw new UserError('This server is not ready yet.', 409)
    if (world && (entry.runner.alive || entry.preparing)) throw new UserError('This datapack changes the land. Stop the server first.', 409)
    if (entry.preparing || (entry.runner.alive && entry.runner.status !== 'running')) throw new UserError('Wait until the server is fully on or off.', 409)
  }

  async addDatapack(id: string, name: string, body: Readable): Promise<{ text: string }> {
    const entry = this.entry(id)
    this.packReady(entry, false)
    const got = await this.packs.receive(entry.row, name, body)
    try {
      this.packReady(entry, got.facts.world)
      if (!entry.runner.alive) await this.safety(entry, 'Before changing datapacks')
      return { text: await this.run(entry, 'Adding the datapack', () => this.packs.add(entry.row, got, entry.runner)) }
    } finally {
      await rm(got.temp, { force: true }).catch(() => {})
    }
  }

  async setDatapack(id: string, file: string, on: boolean): Promise<{ text: string }> {
    const entry = this.entry(id)
    this.packReady(entry, (await this.packs.find(entry.row, file)).world)
    if (!entry.runner.alive) await this.safety(entry, 'Before changing datapacks')
    return { text: await this.run(entry, 'Changing datapacks', () => this.packs.set(entry.row, file, on, entry.runner)) }
  }

  async removeDatapack(id: string, file: string) {
    const entry = this.entry(id)
    this.mustBeOff(entry)
    await this.packs.find(entry.row, file)
    await this.safety(entry, 'Before changing datapacks')
    this.mustBeOff(entry)
    await this.run(entry, 'Deleting the datapack', () => this.packs.remove(entry.row, file))
  }

  async orderDatapacks(id: string, order: string[]) {
    const entry = this.entry(id)
    this.packReady(entry, false)
    await this.run(entry, 'Changing datapacks', () => this.packs.order(entry.row, order, entry.runner))
  }

  async safeStart(id: string) {
    const entry = this.entry(id)
    if (entry.row.type !== 'vanilla' && entry.row.type !== 'paper') throw new UserError('Safe mode also leaves out the data of mods, which would damage this world. Turn off the broken datapack instead.', 409)
    this.mustBeOff(entry)
    await this.safety(entry, 'Before safe mode')
    await this.start(id, true)
  }

  // Modrinth

  /** usable: leaves out mods that are only for the players' own game */
  async searchMods(id: string, q: string, what: What, offset: number, usable = false): Promise<{ hits: FoundMod[]; total: number }> {
    const { row } = this.entry(id)
    const loaders = loadersOf(row, what)
    if (!loaders.length) throw new UserError('A Vanilla server cannot load mods. Datapacks work on it.', 409)
    const found = await this.modrinth.search(q.trim().slice(0, 100), loaders, row.version, what, offset, usable && what === 'mod')
    if (what !== 'datapack') {
      const here = await projectsHere(this.modrinth, this.mods(id, what === 'plugin')).catch(() => new Map())
      for (const h of found.hits) h.installed = here.has(h.id)
    }
    return found
  }

  async installFound(id: string, project: string, what: What): Promise<{ text: string }> {
    const entry = this.entry(id)
    const { row } = entry
    if (what === 'datapack') {
      const v = await this.modrinth.best(project, ['datapack'], row.version)
      if (!v) throw new UserError(`It has no build for Minecraft ${row.version}.`, 409)
      const { file, name } = await this.modrinth.fetch(v, this.uploads.dir)
      try {
        return await this.addDatapack(id, name, createReadStream(file))
      } finally {
        await rm(file, { force: true }).catch(() => {})
      }
    }
    this.mustBeOff(entry)
    const plugin = what === 'plugin'
    const mods = this.mods(id, plugin)
    await this.safety(entry, `Before changing ${plugin || row.type === 'paper' ? 'plugins' : 'mods'}`)
    // The lock is held here, so the check inside only looks at whether the server is off
    const r = await this.run(entry, 'Adding from Modrinth', ({ step }) => this.locked(entry, () => installMod(this.modrinth, row, mods, project, step, plugin)))
    return { text: [`Added ${r.added.join(', ')}.`, ...r.notes].join(' ') }
  }

  /** Lets the mods code change files while its own job holds the lock */
  private async locked<T>(entry: Entry, work: () => Promise<T>): Promise<T> {
    entry.ownJob = true
    try {
      return await work()
    } finally {
      entry.ownJob = false
    }
  }

  /** The starter set of a new server. A mod that cannot be had is left out and never stops the server from being made */
  private async addStarters(entry: Entry, slugs: string[]) {
    const { row, runner } = entry
    const files: string[] = []
    await this.run(entry, 'Adding the starter set', ({ step }) =>
      this.locked(entry, async () => {
        for (const slug of slugs) {
          try {
            const r = await installMod(this.modrinth, row, this.mods(row.id), slug, step)
            files.push(...r.files)
            runner.say(`Added ${r.added.join(', ')}.`)
          } catch (e) {
            if (!/already here/.test(messageOf(e))) runner.say(`${slug} was left out. ${messageOf(e)}`)
          }
        }
      }),
    )
    if (files.length) this.db.set(`starter:${row.id}`, JSON.stringify(files))
  }

  /** The first start failed. Tries once without the starter set, to learn whether that was the cause */
  private async withoutStarters(entry: Entry, files: string[]) {
    const { row, runner } = entry
    const mods = this.mods(row.id)
    runner.say('The first start failed. Trying again without the starter set, to see if that is the cause.')
    const here = new Set((await mods.list()).filter((m) => m.on).map((m) => m.file))
    const mine = files.filter((f) => here.has(f))
    if (!mine.length) return
    const problem = runner.problem
    for (const f of mine) await mods.set(f, false)
    const ended = new Promise<boolean>((resolve) => {
      const on = () => {
        if (runner.status !== 'running' && runner.alive) return
        if (runner.status === 'starting') return
        runner.off('change', on)
        resolve(runner.status === 'running')
      }
      runner.on('change', on)
    })
    await this.start(row.id)
    if (await ended) {
      runner.say(`It works without the starter set, so one of these is the cause: ${mine.join(', ')}. They are turned off now. Turn them on one at a time.`)
      return
    }
    for (const f of mine) await mods.set(f.endsWith('.disabled') ? f : `${f}.disabled`, true).catch(() => {})
    runner.say('It also fails without the starter set, so that is not the cause. The set is on again.')
    if (problem) runner.problem = problem
    this.changed(entry)
  }

  /** Starter mods that have a build for this server and are not in it, turned off or not */
  async suggested(id: string): Promise<StarterMod[]> {
    const { row } = this.entry(id)
    if (row.type === 'vanilla') return []
    return notHere((await this.modrinth.starter(row)).filter((s) => s.available), await this.mods(id).known())
  }

  async unneeded(id: string): Promise<Unneeded> {
    const { row } = this.entry(id)
    if (row.type === 'paper' || row.type === 'vanilla') return { mods: [], kept: [], unknown: [], offline: false }
    return unneededMods(this.modrinth, row, this.mods(id))
  }

  /** Turns several mods off, or the same ones on again. Either all of them change or none */
  async setMods(id: string, files: string[], on: boolean): Promise<{ files: string[] }> {
    const entry = this.entry(id)
    const mods = this.mods(id)
    this.mustBeOff(entry)
    if (!on) {
      const all = await mods.links()
      const held = [...stillNeeded(all, new Set(files))].map(([file, by]) => `${by} needs ${all.find((m) => m.file === file)!.name}`)
      if (held.length) throw new UserError(`Nothing was changed, because ${held.slice(0, 5).join(', and ')}. Keep both or turn both off.`, 409)
    }
    await this.safety(entry, 'Before changing mods')
    return this.run(entry, on ? 'Turning mods on' : 'Turning mods off', () => this.locked(entry, async () => {
      const done: string[] = []
      const other = (f: string) => (on ? f.replace(/\.disabled$/i, '') : `${f}.disabled`)
      try {
        for (const f of files) {
          await mods.set(f, on)
          done.push(other(f))
        }
      } catch (e) {
        for (const f of done) await mods.set(f, !on).catch(() => {})
        throw e
      }
      return { files: done }
    }))
  }

  async friendMods(id: string): Promise<FriendMod[]> {
    const { row } = this.entry(id)
    if (row.type === 'paper' || row.type === 'vanilla') return []
    return friendMods(this.modrinth, row, this.mods(id))
  }

  /** Packs the mods friends need, without the ones named. The caller removes the file */
  async friendsZip(id: string, leave: string[]): Promise<{ file: string; name: string }> {
    const { row } = this.entry(id)
    const mods = this.mods(id)
    const list = (await mods.list()).filter((m) => m.on && !m.madeFor && !leave.includes(m.file))
    if (!list.length) throw new UserError('Pick at least one mod.')
    const to = path.join(this.uploads.dir, `friends-${randomUUID()}.zip`)
    await mkdir(this.uploads.dir, { recursive: true })
    await writeZip(to, list.map((m) => ({ full: mods.pathOf(m.file), name: `mods/${m.file}`, size: m.size, mtime: new Date(), optional: false })), { extra: { 'READ ME.txt': friendsReadme(row, list.length) } })
    return { file: to, name: `${row.name.replace(/[^\p{L}\p{M}\p{N} ._-]/gu, '').trim() || 'server'} mods for friends.zip` }
  }

  async suggest(id: string, text: string) {
    const { commands, online } = this.entry(id)
    return commands.suggest(text, online.players.map((p) => p.name))
  }

  // Copies of whole servers

  /** A template is a server without a world that is kept out of the list */
  async copy(id: string, name: string, world: boolean, as: 'server' | 'template' = 'server'): Promise<ServerInfo> {
    const entry = this.entries.get(id)
    if (!entry || (hidden(entry) && entry.row.state !== 'template')) throw new UserError('That server does not exist.', 404)
    name = name.trim()
    if (!name) throw new UserError('Give it a name.')
    if (entry.row.state !== 'template') this.mustBeOff(entry)
    else if (entry.job) throw new UserError(`Wait a moment. ${entry.job.text}.`, 409)
    const rows = [...this.entries.values()].map((e) => e.row)
    const folder = freeFolder(as === 'template' ? path.join(this.root, '_templates') : this.root, name, rows.map((r) => r.folder))
    const row: ServerRow = { ...entry.row, id: randomUUID(), name, folder, port: this.nextPort(), state: 'installing', problem: null, lastPlayed: null }
    this.db.addServer(row)
    const made = this.track(row)
    if (as === 'template') this.entries.delete(row.id)
    made.install = { phase: 'Copying', progress: 0 }
    this.changed(made)
    try {
      await this.run(entry, 'Copying', (s) =>
        copyServer(entry.row.folder, folder, row.port, world, { signal: s.signal, step: (text, f) => {
          s.step(text, f)
          made.install = { phase: text, progress: Math.round((f ?? 0) * 100) }
          this.changed(made)
        } }),
      )
    } catch (e) {
      // Only what this copy made. The first server is somewhere else
      await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
      this.entries.delete(row.id)
      this.db.forget(row.id)
      this.emit('gone', row.id)
      throw e instanceof UserError ? e : new UserError('The copy was stopped, or a file could not be read. Nothing was changed.', 409)
    }
    made.install = null
    row.state = as === 'template' ? 'template' : 'ready'
    // It has a world from the first server, so changes to it deserve a backup too
    if (world && as === 'server') this.db.set(`since:${row.id}`, new Date().toISOString())
    this.db.saveServer(row)
    this.entries.set(row.id, made)
    this.changed(made)
    return this.info(made)
  }
  templates(): Template[] {
    return [...this.entries.values()].filter((e) => e.row.state === 'template').map(({ row }) => ({ id: row.id, name: row.name, type: row.type, version: row.version }))
  }
  /** Templates go to Trash like servers do */
  async trashTemplate(id: string) {
    const e = this.entries.get(id)
    if (e?.row.state !== 'template') throw new UserError('That template does not exist.', 404)
    await this.moveToTrash(e)
  }

  // Mod updates

  async updates(id: string): Promise<{ updates: ModUpdate[]; unknown: number }> {
    return findUpdates(this.modrinth, this.ready(id).row, this.mods(id))
  }
  trial(id: string): Trial | null {
    const t = JSON.parse(this.db.get(`trial:${id}`) ?? 'null') as Trial | null
    if (t?.copy && this.entries.get(t.copy)?.row.state !== 'ready' && t.state !== 'working') t.copy = null
    // The panel was closed in the middle of it
    if (t?.state === 'working' && !this.trying.has(id)) return { ...t, state: 'bad', text: 'The panel was closed before this finished. Try again.' }
    return t
  }
  /** Copies the server, updates the copy, and starts it to see whether it comes up. The real server is only read */
  async tryUpdates(id: string) {
    const entry = this.ready(id)
    this.mustBeOff(entry)
    if (this.trying.has(id)) throw new UserError('This is already being tried.', 409)
    this.trying.add(id)
    const t: Trial = { state: 'working', text: 'Looking for updates', updates: [], copy: null, errors: [], at: new Date().toISOString(), applied: false }
    const say = (change: Partial<Trial>) => this.db.set(`trial:${id}`, JSON.stringify(Object.assign(t, change)))
    say({})
    void (async () => {
      const { updates } = await findUpdates(this.modrinth, entry.row, this.mods(id))
      if (!updates.length) return say({ state: 'good', text: 'Every mod that Modrinth knows is up to date.' })
      say({ text: 'Copying the server', updates })
      const copy = await this.copy(id, `${entry.row.name} (trying updates)`, true)
      say({ text: 'Updating the mods in the copy', copy: copy.id })
      const c = this.entry(copy.id)
      // The copy can be made again, so it needs no backup of its own
      this.db.unset(`since:${copy.id}`)
      await this.run(c, 'Updating mods', (s) => this.locked(c, () => applyUpdates(this.modrinth, c.row, this.mods(copy.id), updates, s)))
      say({ text: 'Starting the copy' })
      await this.start(copy.id)
      const up = await this.settled(c, 15 * 60_000)
      const lines = c.runner.lines.filter((l) => l.kind === 'out' && /\/(ERROR|FATAL)\]/.test(l.text)).map((l) => l.text.replace(/^(\[[^\]]*\] ?)+:? ?/, '').slice(0, 300))
      const errors = [...new Set(lines)].slice(0, 12)
      if (c.runner.alive) {
        c.runner.stop()
        await c.runner.ended(120_000)
      }
      if (up) say({ state: 'good', text: 'The copy started and stopped as it should.', errors })
      else say({ state: 'bad', text: c.runner.problem ?? 'The copy did not start.', errors })
    })().catch((e) => say({ state: 'bad', text: messageOf(e) })).finally(() => this.trying.delete(id))
  }
  /** True when the server came up, false when it ended or took too long */
  private settled(entry: Entry, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const { runner } = entry
      const check = () => {
        if (runner.status === 'starting') return
        clearTimeout(timer)
        runner.off('change', check)
        resolve(runner.status === 'running')
      }
      const timer = setTimeout(() => {
        runner.off('change', check)
        resolve(false)
      }, ms)
      runner.on('change', check)
      check()
    })
  }
  async applyTrial(id: string) {
    const entry = this.ready(id)
    const t = this.trial(id)
    if (t?.state !== 'good' || !t.updates.length || t.applied) throw new UserError('Try the updates in a copy first.', 409)
    this.mustBeOff(entry)
    // Always its own backup, so going back undoes exactly this
    await this.run(entry, 'Getting the backup ready', (s) => this.backups.make(entry.row, entry.runner, 'change', 'Before updating mods', 'all', s))
    await this.run(entry, 'Updating mods', (s) => this.locked(entry, () => applyUpdates(this.modrinth, entry.row, this.mods(id), t.updates, s)))
    this.db.set(`trial:${id}`, JSON.stringify({ ...t, applied: true }))
  }

  // Tools

  async tools(id: string): Promise<ToolsInfo> {
    const { row } = this.ready(id)
    const starters = row.type === 'vanilla' ? [] : (await this.modrinth.starter(row).catch(() => [])).filter((s) => s.ticked)
    const undo = JSON.parse(this.db.get(`preset:${id}`) ?? 'null') as Undo | null
    const slow = JSON.parse(this.db.get(`slow:${id}`) ?? '{}') as { now?: Slow; before?: Slow }
    return {
      presets: await presets(row, row.type === 'vanilla' ? null : this.mods(id), starters, this.machine().maxServerGb),
      undo: undo && { at: undo.at, name: undo.name },
      slow: { running: this.watching.has(id), error: this.watching.has(id) ? null : (this.slowError.get(id) ?? null), now: slow.now ?? null, before: slow.before ?? null },
    }
  }
  async applyPreset(id: string, preset: string, keys: string[]): Promise<{ text: string }> {
    const entry = this.ready(id)
    const { row } = entry
    this.mustBeOff(entry)
    const plan = (await this.tools(id)).presets.find((p) => p.id === preset)
    const rows = plan?.rows.filter((r) => keys.includes(r.key) && !r.same) ?? []
    if (!plan || !rows.length) throw new UserError('Nothing to change.', 409)
    await this.safety(entry, 'Before best settings')
    const undo: Undo = { at: new Date().toISOString(), name: plan.name, minRam: row.minRam, maxRam: row.maxRam, props: {}, mods: [] }
    const notes: string[] = []
    try {
      for (const r of rows) {
        const prop = PROPS[r.key]
        if (prop) {
          undo.props[prop] = await readProperty(row.folder, prop)
          await setProperty(row.folder, prop, r.value)
        } else if (r.key === 'memory') this.update(id, { maxRam: Number(r.value), minRam: Math.min(row.minRam, Number(r.value)) })
        else if (r.key === 'mods') {
          await this.run(entry, 'Adding mods', ({ step }) => this.locked(entry, async () => {
            for (const slug of r.value.split(',')) {
              try {
                undo.mods.push(...(await installMod(this.modrinth, row, this.mods(id), slug, step)).files)
              } catch (e) {
                notes.push(`${slug} was left out. ${messageOf(e)}`)
              }
            }
          }))
        }
      }
    } finally {
      // Also after a stop halfway, so what was changed can go back
      this.db.set(`preset:${id}`, JSON.stringify(undo))
    }
    return { text: [`Applied "${plan.name}".`, ...notes].join(' ') }
  }
  /** Puts back the settings from before, and turns off mods that were added. The world is not touched */
  async undoPreset(id: string) {
    const entry = this.ready(id)
    this.mustBeOff(entry)
    const undo = JSON.parse(this.db.get(`preset:${id}`) ?? 'null') as Undo | null
    if (!undo) throw new UserError('There is nothing to undo.', 409)
    for (const [k, v] of Object.entries(undo.props)) await setProperty(entry.row.folder, k, v ?? '')
    this.update(id, { minRam: undo.minRam, maxRam: undo.maxRam })
    if (undo.mods.length) {
      const here = new Set((await this.mods(id).list()).filter((m) => m.on).map((m) => m.file))
      for (const f of undo.mods) if (here.has(f)) await this.mods(id).set(f, false)
    }
    this.db.unset(`preset:${id}`)
  }
  /** Takes about half a minute, so the page asks for the result later */
  findSlow(id: string) {
    const { row, runner } = this.ready(id)
    if (runner.status !== 'running') throw new UserError('Turn the server on first, and play while it is checked.', 409)
    if (this.watching.has(id)) return
    this.watching.add(id)
    this.slowError.delete(id)
    void findSlow(row, runner, this.machine().maxServerGb)
      .then((now) => {
        const old = JSON.parse(this.db.get(`slow:${id}`) ?? '{}') as { now?: Slow }
        this.db.set(`slow:${id}`, JSON.stringify({ now, before: old.now }))
      })
      .catch((e) => this.slowError.set(id, messageOf(e)))
      .finally(() => this.watching.delete(id))
  }
  checkConnection(id: string) {
    const { row, runner } = this.ready(id)
    return checkConnection(row, runner, this.java.find(row.java), lanAddresses()[0] ?? 'localhost')
  }
  async space(id: string) {
    const { row } = this.ready(id)
    const trash = (await this.listTrash()).reduce((n, t) => n + t.size, 0)
    const f = await statfs(row.folder).catch(() => null)
    return space(row, this.db, trash, f && f.bavail * f.bsize)
  }
  async report(id: string): Promise<Report> {
    const entry = this.ready(id)
    const { row, runner } = entry
    const loader = loaderOf(row)
    const list = async (plugins: boolean) => (await this.mods(id, plugins).list().catch(() => [])).map((m) => `${m.name}${m.version ? ` ${m.version}` : ''}${m.on ? '' : ' (off)'}`)
    const lists = [
      ...(loader === 'vanilla' || row.type === 'paper' ? [] : [{ name: 'Mods', items: await list(false) }]),
      ...(hasPlugins(row.type) ? [{ name: 'Plugins', items: await list(row.type !== 'paper') }] : []),
      { name: 'Datapacks', items: (await this.packs.list(row).catch(() => [])).map((d) => `${d.name}${d.on ? '' : ' (off)'}`) },
    ].filter((l) => l.items.length)
    const { totalGb } = this.machine()
    const past = JSON.parse(this.db.get(`crash:${id}`) ?? 'null') as PastCrash | null
    const crash = runner.problem ? { since: runner.startedAt, log: [], at: null } : past && { since: Date.parse(past.at) - 5 * 60_000, log: past.crash?.log ?? [], at: new Date(past.at).toString().slice(4, 21) }
    return makeReport({
      folder: row.folder, lists, since: runner.startedAt, lines: runner.lastRun(), crash,
      facts: [
        `Minecraft ${row.version}, ${row.type}${row.build ? ` ${row.build}` : ''}`, `Java ${row.java}, may use ${row.maxRam} GB of memory. The computer has ${totalGb} GB`, `Windows, run without a window by a web panel`,
        `Right now: ${runner.status}`, ...(runner.problem ? [`The panel says: ${runner.problem}`] : []),
      ],
    })
  }

  /** null when it did not crash */
  async crash(id: string): Promise<Crash | null> {
    const { row, runner } = this.ready(id)
    if (runner.alive || !runner.problem || !runner.startedAt) return null
    return explainCrash(row, row.type === 'vanilla' ? null : this.mods(id), this.modrinth, this.db, { problem: runner.problem, lines: runner.lastRun(), since: runner.startedAt }, this.machine().maxServerGb)
  }

  // Players

  private ready(id: string): Entry {
    const entry = this.entry(id)
    if (entry.row.state !== 'ready') throw new UserError('This server is not ready yet.', 409)
    return entry
  }
  players(id: string) {
    const { row, online } = this.ready(id)
    return this.people.list(row, online)
  }
  player(id: string, uuid: string) {
    const { row, online, runner } = this.ready(id)
    return this.people.details(row, online, runner, uuid)
  }
  async playerAct(id: string, uuid: string, what: Parameters<Players['act']>[4], more: string) {
    const { row, online, runner } = this.ready(id)
    const text = await this.people.act(row, online, runner, uuid, what, more)
    if (runner.alive) online.soon(200)
    return { text }
  }
  async invite(id: string, name: string) {
    const { row, online, runner } = this.ready(id)
    return { text: await this.people.invite(row, online, runner, name.trim()) }
  }
  async inviteOnly(id: string, on: boolean) {
    const { row, runner } = this.ready(id)
    await this.people.inviteOnly(row, runner, on)
  }
  playerPoints(id: string, uuid: string) {
    return this.people.points(this.ready(id).row, uuid)
  }
  /** The player may not be on, because the server holds their data and writes it again when they leave */
  async giveBack(id: string, uuid: string, backup: string) {
    const entry = this.ready(id)
    if (entry.preparing || (entry.runner.alive && entry.runner.status !== 'running')) throw new UserError('Wait until the server is fully on or off.', 409)
    if (entry.runner.alive) await entry.online.refresh()
    if (entry.online.players.some((p) => p.uuid === uuid)) throw new UserError('They must leave the server first. Their items can be put back once they are gone.', 409)
    await this.run(entry, 'Putting the items back', () => this.people.giveBack(entry.row, uuid, backup))
  }
  async land(id: string, dim: string, since: number) {
    const { row, land } = this.ready(id)
    const chunky = row.type === 'vanilla' ? null : (await this.mods(id).list()).some((m) => m.on && /^chunky$/i.test(m.name))
    return land.look(dim, since, chunky)
  }
  async makeLand(id: string, what: 'start' | 'pause' | 'resume' | 'cancel', input?: Parameters<LandMaker['start']>[0]) {
    const { land } = this.ready(id)
    if (what === 'start') {
      if (!input) throw new UserError('Choose an area first.')
      await land.start(input)
    } else await land[what]()
  }
  health(id: string) {
    const { row, runner } = this.ready(id)
    return healthOf(row, runner)
  }

  private nextPort() {
    const taken = new Set(this.shown().map((e) => e.row.port))
    let port = FIRST_PORT
    while (taken.has(port)) port++
    return port
  }

  async create(input: NewServer): Promise<ServerInfo> {
    const name = input.name.trim()
    if (!name) throw new UserError('Give the server a name.')
    if (!input.eula) throw new UserError('The Minecraft EULA must be accepted first.')
    const pack = input.upload ? this.uploads.get(input.upload) : null
    if (pack && input.type === 'arclight') throw new UserError('A Server Pack brings its own mod loader, so it cannot be used with Arclight.')
    const found = await this.sources.resolve(input.type, input.version, pack || input.type === 'arclight' ? input.build : null)

    // Nothing may wait between choosing the port and folder and saving them, or two new servers could get the same ones
    const rows = [...this.entries.values()].map((e) => e.row)
    const port = this.nextPort()
    const heavy = ['forge', 'neoforge'].includes(loaderOf(input))
    const max = Math.min((pack?.facts.mods ?? 0) > 100 ? 8 : heavy ? 6 : 4, this.machine().maxServerGb)
    const row: ServerRow = {
      id: randomUUID(), name, type: input.type, version: input.version, java: found.java, jar: found.jar,
      minRam: Math.min(2, max), maxRam: max, port, folder: freeFolder(this.root, name, rows.map((r) => r.folder)), state: 'installing', problem: null, lastPlayed: null, build: pack || found.setsUp ? (found.build ?? null) : null,
    }
    this.db.addServer(row)
    // Kept until the server is ready, so Try again does not need it sent once more
    if (pack) {
      this.db.set(`pack:${row.id}`, JSON.stringify({ file: pack.file, root: pack.facts.root }))
      this.uploads.used(input.upload!)
    }
    const entry = this.track(row)
    void this.install(entry, input.seed?.trim() ?? '', true).then(async () => {
      if (row.state === 'ready' && input.starter?.length) await this.addStarters(entry, input.starter)
    }).catch((e) => entry.runner.say(messageOf(e)))
    return this.info(entry)
  }

  retry(id: string) {
    const entry = this.entry(id)
    if (entry.row.state !== 'failed') throw new UserError('This server is already set up.', 409)
    void this.install(entry, this.db.get(`seed:${id}`) ?? '', false)
  }

  private async install(entry: Entry, seed: string, first: boolean) {
    const { row } = entry
    let last = 0
    const step = (phase: string, progress: number) => {
      const now = Date.now()
      const same = entry.install?.phase === phase
      entry.install = { phase, progress }
      if (same && now - last < 200) return
      last = now
      this.changed(entry)
    }
    row.state = 'installing'
    row.problem = null
    step('Looking up the files', 2)
    try {
      this.db.saveServer(row)
      if (first && seed) this.db.set(`seed:${row.id}`, seed)
      const found = await this.sources.resolve(row.type, row.version, row.build)
      row.jar = found.jar
      row.build = found.build ?? null
      row.java = found.java
      await mkdir(row.folder, { recursive: true })
      const label = { vanilla: 'Minecraft', paper: 'Paper', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', arclight: 'Arclight' }[row.type]
      const pack = JSON.parse(this.db.get(`pack:${row.id}`) ?? 'null') as { file: string; root: string } | null
      if (pack) {
        if (!existsSync(pack.file)) throw new UserError('The Server Pack is no longer here. Move this server to Trash and drop the pack again.')
        await unzip(pack.file, row.folder, { rename: (n) => packTarget(pack.root, n), signal: this.stopInstallers.signal, onProgress: (f) => step('Unpacking the Server Pack', 2 + f * 3) })
      }
      // An installer takes longer than its download, so it gets the larger part of the bar
      const [fileShare, javaShare] = found.installer || found.setsUp ? [10, 30] : [45, 40]
      const file = path.join(row.folder, found.installer ?? found.jar)
      await download(found, file, (f) => step(`Downloading ${label} ${row.version}`, 5 + f * fileShare))
      const java = await this.java.ensure(row.java, (f) => step(`Downloading Java ${row.java}`, 5 + fileShare + f * javaShare))
      if (found.setsUp) {
        // It would write its own settings file, and then the ones below would be left out
        await this.firstSettings(row, seed)
        await rm(path.join(row.folder, 'eula.txt'), { force: true })
      }
      if (found.installer || found.setsUp) {
        const began = Date.now()
        // The installer does not say how far it is, so the bar slows down as it nears the end
        let attempt = 1
        const tick = () => step(attempt > 1 ? `Some downloads broke. Trying again, ${attempt} of 5` : `Installing ${label} ${row.version}. This takes a minute or two`, 45 + 48 * (1 - Math.exp((began - Date.now()) / 40_000)))
        tick()
        const timer = setInterval(tick, 1000)
        try {
          await runInstaller(java, found.installer ?? found.jar, row.folder, this.stopInstallers.signal, (n) => (attempt = n), found.setsUp ? ['nogui'] : undefined)
        } finally {
          clearInterval(timer)
        }
        if (!existsSync(path.join(row.folder, found.jar))) throw new UserError(`The ${label} installer finished, but its start file is missing. Try again.`)
        if (found.installer) await rm(file, { force: true })
        else if (!existsSync(path.join(row.folder, 'eula.txt'))) throw new UserError(`${label} stopped before it was done. Try again.`)
      }
      step('Writing settings', 95)
      // The person ticked the EULA box on the New server page; create() refuses without it
      await writeFile(path.join(row.folder, 'eula.txt'), 'eula=true\n')
      if (pack) {
        // The pack's own settings stay, except the ones that belong to this computer
        await setProperty(row.folder, 'server-port', String(row.port))
        await setProperty(row.folder, 'server-ip', '')
        // Now, because packs that change the land only work on land that is not made yet. Ones that fail are shown under Datapacks
        await this.packs.addLoose(row).catch((e) => entry.runner.say(`The datapacks of the Server Pack could not be added. ${messageOf(e)}`))
      } else await this.firstSettings(row, seed)
      row.state = 'ready'
      if (pack) {
        await rm(pack.file, { force: true }).catch(() => {})
        this.db.unset(`pack:${row.id}`)
      }
    } catch (e) {
      row.state = 'failed'
      row.problem = messageOf(e)
    }
    entry.install = null
    // The database may be closed by now. The next start of the panel marks this server as not finished
    if (this.closing) return
    this.db.saveServer(row)
    this.changed(entry)
  }

  private async firstSettings(row: ServerRow, seed: string) {
    if (existsSync(path.join(row.folder, 'server.properties'))) return
    await writeProperties(row.folder, { 'server-port': String(row.port), motd: row.name, ...(seed && { 'level-seed': seed }) })
  }

  update(id: string, change: { name?: string; minRam?: number; maxRam?: number; revive?: boolean }): ServerInfo {
    const entry = this.entry(id)
    const name = change.name?.trim() ?? entry.row.name
    const minRam = change.minRam ?? entry.row.minRam
    const maxRam = change.maxRam ?? entry.row.maxRam
    const limit = this.machine().maxServerGb
    if (!name) throw new UserError('Give the server a name.')
    if (maxRam > limit) throw new UserError(`This computer can give a server up to ${limit} GB.`)
    if (minRam > maxRam) throw new UserError('Starting memory cannot be more than the most it may use.')
    if (change.revive !== undefined) this.db.set(`revive:${id}`, change.revive ? '1' : '0')
    Object.assign(entry.row, { name, minRam, maxRam })
    this.db.saveServer(entry.row)
    this.changed(entry)
    return this.info(entry)
  }

  /** safe: only the game's own data is loaded, to get in when a datapack is broken */
  async start(id: string, safe = false) {
    const entry = this.entry(id)
    const { row, runner } = entry
    if (this.closing) throw new UserError('The panel is closing.', 409)
    if (row.state !== 'ready') throw new UserError('This server is not ready yet.', 409)
    if (runner.alive || entry.preparing) throw new UserError('This server is already on.', 409)
    if (entry.job) throw new UserError(`Wait a moment. ${entry.job.text}.`, 409)
    entry.preparing = true
    this.changed(entry)
    try {
      if (!existsSync(path.join(row.folder, row.jar))) throw new UserError(`The server file is missing from ${row.folder}.`)
      // Written here, after the last run and before the next, because a server writes some files again when it stops
      for (const line of await this.configs.flush(row)) runner.say(line)
      await this.packs.settle(row)
      const port = await readPort(row.folder)
      if (port && port !== row.port) {
        row.port = port
        this.db.saveServer(row)
      }
      if (!(await portFree(row.port))) {
        throw new UserError(`Port ${row.port} is in use. Another server may still be on, or an old Java is still running in Task Manager.`, 409)
      }
      const java = await this.java.ensure(row.java, () => {
        entry.install = { phase: `Downloading Java ${row.java}`, progress: 0 }
      })
      if (this.closing) throw new UserError('The panel is closing.', 409)
      runner.say(`Starting with ${row.maxRam} GB of memory and Java ${row.java}.`)
      const utf8 = ['file.encoding', 'stdout.encoding', 'stderr.encoding', 'sun.stdout.encoding', 'sun.stderr.encoding'].map((k) => `-D${k}=UTF-8`)
      entry.preparing = false
      const memory = [`-Xms${row.minRam}G`, `-Xmx${row.maxRam}G`]
      // Forge starts from files of options. Memory comes after the owner's own file, so the setting in the panel wins
      const own = existsSync(path.join(row.folder, 'user_jvm_args.txt')) ? ['@user_jvm_args.txt'] : []
      const launch = row.jar.endsWith('.txt') ? [...own, ...memory, ...utf8, `@${row.jar}`] : [...memory, ...utf8, '-jar', row.jar]
      entry.safe = safe
      runner.start(java, [...launch, 'nogui', ...(safe ? ['--safeMode'] : [])], row.folder)
    } finally {
      entry.install = null
      if (entry.preparing) {
        entry.preparing = false
        this.changed(entry)
      }
    }
  }

  /** Stops cleanly. A backup that is being made is given up first, because the world is about to change */
  async stop(id: string) {
    const entry = this.entry(id)
    if (!entry.runner.alive) throw new UserError('The server is already off.', 409)
    if (entry.job) {
      entry.job.stop.abort()
      await entry.job.done
    }
    if (entry.runner.alive) entry.runner.stop()
  }

  async restart(id: string) {
    const { runner } = this.entry(id)
    await this.stop(id)
    if (await runner.ended(10 * 60_000)) await this.start(id)
  }

  /** Stops every server cleanly before the panel itself closes */
  async close(ms = 90_000) {
    this.closing = true
    this.stopInstallers.abort()
    clearInterval(this.clock)
    await Promise.all(
      [...this.entries.values()].map((e) => {
        e.job?.stop.abort()
        return e.job?.done
      }),
    )
    const on = [...this.entries.values()].map((e) => e.runner).filter((r) => r.alive)
    for (const r of on) r.stop()
    await Promise.all(on.map((r) => r.ended(ms)))
    this.keepAwake = false
    this.pictures.close()
    this.awake.set(false)
    // A copy that is still going is made again next time, so it only gets a moment
    await Promise.race([this.copies.done, new Promise((r) => setTimeout(r, 5000).unref())])
  }
}
