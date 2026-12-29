import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Machine, NewServer, ServerInfo } from '../shared/types.ts'
import type { Db, ServerRow } from './db.ts'
import { download } from './download.ts'
import { messageOf, UserError } from './errors.ts'
import { checkRoot, freeFolder, lanAddresses, portFree, readPort, writeProperties } from './files.ts'
import { runInstaller } from './installer.ts'
import { JavaStore } from './java.ts'
import { Mods } from './mods.ts'
import { Runner, type RunnerOptions } from './runner.ts'
import { Sources, type Urls } from './sources.ts'

const GB = 1024 ** 3
const FIRST_PORT = 25565

interface Entry {
  row: ServerRow
  runner: Runner
  install: { phase: string; progress: number } | null
  mods: Mods | null
  /** True from the moment Play is pressed until Java exists, so two presses cannot start it twice */
  preparing: boolean
}

export class Manager extends EventEmitter<{ change: [ServerInfo]; gone: [string] }> {
  readonly sources: Sources
  private db: Db
  private java: JavaStore
  private runnerOptions: RunnerOptions
  private entries = new Map<string, Entry>()
  private closing = false
  private stopInstallers = new AbortController()

  constructor(db: Db, dataDir: string, urls?: Urls, runnerOptions: RunnerOptions = {}) {
    super()
    this.setMaxListeners(0)
    this.db = db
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
    }
  }

  private track(row: ServerRow): Entry {
    const entry: Entry = { row, runner: new Runner(this.runnerOptions), install: null, mods: null, preparing: false }
    this.entries.set(row.id, entry)
    let wasRunning = false
    entry.runner.on('change', () => {
      if (entry.runner.status === 'running' && !wasRunning) {
        entry.row.lastPlayed = new Date().toISOString()
        this.db.saveServer(entry.row)
      }
      wasRunning = entry.runner.status === 'running'
      this.changed(entry)
    })
    return entry
  }

  private changed(entry: Entry) {
    if (this.entries.has(entry.row.id)) this.emit('change', this.info(entry))
  }

  private info({ row, runner, install, preparing }: Entry): ServerInfo {
    const { id, name, type, version, java, minRam, maxRam, port, folder, lastPlayed } = row
    const base = { id, name, type, version, java, minRam, maxRam, port, folder, lastPlayed, stuck: runner.stuck }
    if (row.state !== 'ready') {
      return { ...base, status: row.state, phase: install?.phase ?? '', progress: install ? Math.round(install.progress) : null, problem: row.problem }
    }
    if (preparing) return { ...base, status: 'starting', phase: install?.phase ?? 'Getting ready', progress: 2, problem: null }
    return { ...base, status: runner.status, phase: runner.phase, progress: runner.progress, problem: runner.problem }
  }

  private entry(id: string): Entry {
    const e = this.entries.get(id)
    if (!e) throw new UserError('That server does not exist.', 404)
    return e
  }

  list(): ServerInfo[] {
    return [...this.entries.values()].map((e) => this.info(e))
  }
  get(id: string): ServerInfo {
    return this.info(this.entry(id))
  }
  runner(id: string): Runner {
    return this.entry(id).runner
  }

  mods(id: string): Mods {
    const entry = this.entry(id)
    entry.mods ??= new Mods(entry.row.type, entry.row.folder, () => {
      if (entry.row.state !== 'ready') throw new UserError('This server is not ready yet.', 409)
      if (entry.runner.alive || entry.preparing) throw new UserError('Stop the server first. It keeps these files open while it is on.', 409)
    })
    return entry.mods
  }

  async create(input: NewServer): Promise<ServerInfo> {
    const name = input.name.trim()
    if (!name) throw new UserError('Give the server a name.')
    if (!input.eula) throw new UserError('The Minecraft EULA must be accepted first.')
    const found = await this.sources.resolve(input.type, input.version)

    // Nothing may wait between choosing the port and folder and saving them, or two new servers could get the same ones
    const rows = [...this.entries.values()].map((e) => e.row)
    const taken = new Set(rows.map((r) => r.port))
    let port = FIRST_PORT
    while (taken.has(port)) port++
    const max = Math.min(input.type === 'forge' ? 6 : 4, this.machine().maxServerGb)
    const row: ServerRow = {
      id: randomUUID(), name, type: input.type, version: input.version, java: found.java, jar: found.jar,
      minRam: Math.min(2, max), maxRam: max, port, folder: freeFolder(this.root, name, rows.map((r) => r.folder)), state: 'installing', problem: null, lastPlayed: null,
    }
    this.db.addServer(row)
    const entry = this.track(row)
    void this.install(entry, input.seed?.trim() ?? '', true)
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
      const found = await this.sources.resolve(row.type, row.version)
      row.jar = found.jar
      row.java = found.java
      await mkdir(row.folder, { recursive: true })
      const label = { vanilla: 'Minecraft', paper: 'Paper', fabric: 'Fabric', forge: 'Forge' }[row.type]
      // An installer takes longer than its download, so it gets the larger part of the bar
      const [fileShare, javaShare] = found.installer ? [10, 30] : [45, 40]
      const file = path.join(row.folder, found.installer ?? found.jar)
      await download(found, file, (f) => step(`Downloading ${label} ${row.version}`, 5 + f * fileShare))
      const java = await this.java.ensure(row.java, (f) => step(`Downloading Java ${row.java}`, 5 + fileShare + f * javaShare))
      if (found.installer) {
        const began = Date.now()
        // The installer does not say how far it is, so the bar slows down as it nears the end
        const tick = () => step(`Installing ${label} ${row.version}. This takes a minute or two`, 45 + 48 * (1 - Math.exp((began - Date.now()) / 40_000)))
        tick()
        const timer = setInterval(tick, 1000)
        try {
          await runInstaller(java, found.installer, row.folder, this.stopInstallers.signal)
        } finally {
          clearInterval(timer)
        }
        if (!existsSync(path.join(row.folder, found.jar))) throw new UserError(`The ${label} installer finished, but its start file is missing. Try again.`)
        await rm(file, { force: true })
      }
      step('Writing settings', 95)
      // The person ticked the EULA box on the New server page; create() refuses without it
      await writeFile(path.join(row.folder, 'eula.txt'), 'eula=true\n')
      if (!existsSync(path.join(row.folder, 'server.properties'))) {
        await writeProperties(row.folder, { 'server-port': String(row.port), motd: row.name, ...(seed && { 'level-seed': seed }) })
      }
      row.state = 'ready'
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

  /** Clears away a server that never finished installing. The files are moved aside, not deleted */
  async discard(id: string) {
    const entry = this.entry(id)
    if (entry.row.state !== 'failed') throw new UserError('Only a server that did not finish installing can be removed here.', 409)
    if (existsSync(entry.row.folder)) {
      const trash = path.join(path.dirname(entry.row.folder), '_trash')
      await mkdir(trash, { recursive: true })
      await rename(entry.row.folder, path.join(trash, `${path.basename(entry.row.folder)} ${Date.now()}`))
    }
    this.entries.delete(id)
    this.db.removeServer(id)
    this.emit('gone', id)
  }

  update(id: string, change: { name?: string; minRam?: number; maxRam?: number }): ServerInfo {
    const entry = this.entry(id)
    const name = change.name?.trim() ?? entry.row.name
    const minRam = change.minRam ?? entry.row.minRam
    const maxRam = change.maxRam ?? entry.row.maxRam
    const limit = this.machine().maxServerGb
    if (!name) throw new UserError('Give the server a name.')
    if (maxRam > limit) throw new UserError(`This computer can give a server up to ${limit} GB.`)
    if (minRam > maxRam) throw new UserError('Starting memory cannot be more than the most it may use.')
    Object.assign(entry.row, { name, minRam, maxRam })
    this.db.saveServer(entry.row)
    this.changed(entry)
    return this.info(entry)
  }

  async start(id: string) {
    const entry = this.entry(id)
    const { row, runner } = entry
    if (this.closing) throw new UserError('The panel is closing.', 409)
    if (row.state !== 'ready') throw new UserError('This server is not ready yet.', 409)
    if (runner.alive || entry.preparing) throw new UserError('This server is already on.', 409)
    entry.preparing = true
    this.changed(entry)
    try {
      if (!existsSync(path.join(row.folder, row.jar))) throw new UserError(`The server file is missing from ${row.folder}.`)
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
      runner.start(java, [...launch, 'nogui'], row.folder)
    } finally {
      entry.install = null
      if (entry.preparing) {
        entry.preparing = false
        this.changed(entry)
      }
    }
  }

  async restart(id: string) {
    const { runner } = this.entry(id)
    runner.stop()
    if (await runner.ended(10 * 60_000)) await this.start(id)
  }

  /** Stops every server cleanly before the panel itself closes */
  async close(ms = 90_000) {
    this.closing = true
    this.stopInstallers.abort()
    const on = [...this.entries.values()].map((e) => e.runner).filter((r) => r.alive)
    for (const r of on) r.stop()
    await Promise.all(on.map((r) => r.ended(ms)))
  }
}
