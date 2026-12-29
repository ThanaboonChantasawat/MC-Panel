import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import type { LogLine } from '../shared/types.ts'
import { UserError } from './errors.ts'

const KEEP_LINES = 1000
const LONG_LINE = 4000

/** What the server said, without the time and thread in front, or null if the line has another shape. Minecraft 26 adds "System chat:" */
export const messageOfLine = (text: string) => /^(?:\[[^\]]*\]\s*)+:\s?(?:System chat: )?(.*)$/.exec(text)?.[1] ?? null

/** Decides whether a line belongs to a question the panel asked: part of the answer, the end of it, or neither */
export type Listen = (message: string) => 'more' | 'done' | null

export interface RunnerOptions {
  /** How long a stop may take before force stop is offered */
  stuckAfterMs?: number
  /** How long to wait before starting again after a crash */
  reviveMs?: number
}

/** One Java process: starts it, reads its console, and stops it cleanly */
export class Runner extends EventEmitter<{ change: []; line: [LogLine]; ended: [] }> {
  status: 'stopped' | 'starting' | 'running' | 'stopping' = 'stopped'
  phase = ''
  progress: number | null = null
  problem: string | null = null
  stuck = false
  readonly lines: LogLine[] = []

  private child: ChildProcess | null = null
  private count = 0
  /** The last line of earlier runs, so an old problem is not blamed for a new one */
  private before = 0
  private stuckTimer: NodeJS.Timeout | undefined
  private forced = false
  private stuckAfterMs: number
  startedAt = 0
  /** The last run broke off while people could play, without anyone asking for a stop */
  crashed = false
  private broke = false
  private asking = new Set<{ listen: Listen; hide: boolean; bare: boolean; got: string[]; done: () => void }>()

  constructor(options: RunnerOptions = {}) {
    super()
    this.stuckAfterMs = options.stuckAfterMs ?? 60_000
    this.setMaxListeners(0)
  }

  get alive() {
    return this.child !== null
  }

  private set(next: Partial<Pick<Runner, 'status' | 'phase' | 'progress' | 'problem' | 'stuck'>>) {
    Object.assign(this, next)
    this.emit('change')
  }

  say(text: string, kind: LogLine['kind'] = 'panel') {
    const line = { n: ++this.count, text: text.slice(0, LONG_LINE), kind }
    this.lines.push(line)
    if (this.lines.length > KEEP_LINES) this.lines.shift()
    this.emit('line', line)
  }

  start(java: string, args: string[], cwd: string) {
    if (this.child) throw new UserError('This server is already on.', 409)
    this.forced = false
    this.crashed = this.broke = false
    this.before = this.count
    this.startedAt = Date.now()
    // Outside Windows, Java needs a UTF-8 language setting to open folders with non-English names
    const env = process.platform === 'win32' ? process.env : { ...process.env, LC_ALL: 'C.UTF-8' }
    const child = spawn(java, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    this.set({ status: 'starting', phase: 'Starting Java', progress: 5, problem: null, stuck: false })

    // Without this, writing to a process that just died would take the whole panel down
    child.stdin!.on('error', () => {})
    for (const stream of [child.stdout!, child.stderr!]) {
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', (raw) => this.read(raw))
    }

    let failed: Error | null = null
    child.on('error', (e) => {
      failed = e
      if (child.pid === undefined) this.finish(null, e)
    })
    child.on('close', (code) => this.finish(code, failed))
  }

  private read(raw: string) {
    const child = this.child
    const text = stripVTControlCharacters(raw)
    if (!this.answers(text)) this.say(text, 'out')
    // Minecraft closes in an orderly way after a crash, even with code 0, so its own words are needed too
    if (/^(Encountered an unexpected exception|This crash report has been saved to: )/.test(messageOfLine(text) ?? '')) this.broke = true
    if (this.status !== 'starting') return
    // Chat cannot fake these, because nobody can be on before the server is ready
    if (/\bDone \([\d.,]+ ?m?s\)!/.test(text)) return this.set({ status: 'running', phase: '', progress: null })
    // Forge stays open for ever after this. The world was not opened yet, so closing it is safe
    if (/^(?:.*: )?Failed to load datapacks, can't proceed/.test(text)) setTimeout(() => this.status === 'starting' && child?.kill('SIGKILL'), 4000)
    const area = /Preparing spawn area: (\d+)%/.exec(text)
    if (area) return this.set({ phase: 'Almost ready', progress: 60 + Math.round(Number(area[1]) * 0.35) })
    if (/Preparing level|Preparing start region|Loading \d+ persistent chunks/.test(text)) return this.set({ phase: 'Opening the world', progress: 55 })
    if (/Starting minecraft server version/i.test(text)) return this.set({ phase: 'Loading the game', progress: 40 })
    if (/ModLauncher running/.test(text)) return this.set({ phase: 'Loading mods', progress: 20 })
    if (/Loading \d+ mods|Downloading|Applying patches|Unpacking/i.test(text) && (this.progress ?? 0) < 25) this.set({ phase: 'Preparing files', progress: 25 })
  }

  /** Gives a line to whoever asked for it. True when it should stay out of the console */
  private answers(text: string): boolean {
    const message = this.asking.size ? messageOfLine(text) : null
    for (const q of this.asking) {
      if (message === null && !q.bare) continue
      const is = q.listen(message ?? text)
      if (!is) continue
      q.got.push(message ?? text)
      if (is === 'done') q.done()
      return q.hide
    }
    return false
  }

  /**
   * Sends a command and waits for the answer. The listener sees each message without its prefix, and chat always starts
   * with <name>, so patterns must match from the start of the message or a player could fake the answer.
   * bare also shows it lines without any prefix, which some answers have in the middle.
   * After the time runs out it gives what came so far, or null if the end was needed
   */
  async ask(command: string, listen: Listen, { ms = 5000, hide = true, needEnd = true, bare = false, signal }: { ms?: number; bare?: boolean; hide?: boolean; needEnd?: boolean; signal?: AbortSignal } = {}): Promise<string[] | null> {
    if (!this.child || this.status !== 'running') return null
    return new Promise((resolve) => {
      const end = (value: string[] | null) => {
        clearTimeout(timer)
        this.asking.delete(q)
        this.off('ended', gone)
        signal?.removeEventListener('abort', gone)
        resolve(value)
      }
      const gone = () => end(null)
      const q = { listen, hide, bare, got: [] as string[], done: () => end(q.got) }
      const timer = setTimeout(() => end(needEnd ? null : q.got), ms)
      this.asking.add(q)
      this.once('ended', gone)
      signal?.addEventListener('abort', gone)
      if (!hide) this.say(command, 'in')
      this.child!.stdin!.write(`${command}\n`)
    })
  }

  /** Sends a command that the owner did not type, so it is not shown */
  tell(command: string) {
    if (this.status === 'running') this.child?.stdin!.write(`${command}\n`)
  }

  private finish(code: number | null, error: Error | null) {
    if (!this.child) return
    this.child = null
    clearTimeout(this.stuckTimer)
    const asked = this.status === 'stopping'
    let problem: string | null = null
    if (error) problem = `Java could not be started: ${error.message}`
    else if (!asked && this.status === 'starting') problem = this.explain() ?? `The server closed while starting (code ${code}). The console shows why.`
    else if (!asked && (code !== 0 || this.broke)) problem = this.explain() ?? `The server closed by itself (code ${code}). The console shows why.`
    this.crashed = !!problem && this.status === 'running'
    this.say(problem ?? (this.forced ? 'Server was force stopped.' : 'Server is off.'))
    this.set({ status: 'stopped', phase: '', progress: null, stuck: false, problem })
    this.emit('ended')
  }

  /** What the server wrote since it was last started */
  lastRun(): string[] {
    return this.lines.filter((l) => l.n > this.before && l.kind === 'out').map((l) => l.text)
  }

  /** Common reasons a server does not start, in plain words */
  private explain(): string | null {
    const lines = this.lines.filter((l) => l.n > this.before)
    const text = lines.map((l) => l.text).join('\n')
    const mods = explainMods(text)
    if (mods) return mods
    const broken = [...new Set([...text.matchAll(/Failed to create mod instance\. ModID: ([^\s,]+)/g)].map((m) => m[1]))].join(', ')
    if (broken && /for invalid dist DEDICATED_SERVER/.test(text)) return `This mod works only in the players’ own game, not on a server: ${broken}. Turn it off under Mods.`
    if (broken) return `This mod could not be loaded: ${broken}. Turn it off under Mods, or try another version of it.`
    if (/Failed to load datapacks, can't proceed/.test(text)) {
      const packs = [...new Set([...text.matchAll(/from pack file\/(.+?)(?=\s*$)/gm)].map((m) => m[1]))].join(', ')
      return `${packs ? `This datapack is broken or made for another Minecraft version: ${packs}` : 'A datapack is broken or made for another Minecraft version'}. Turn it off under Datapacks.`
    }
    const recent = lines.slice(-200).map((l) => l.text).join('\n')
    if (/You need to agree to the EULA/i.test(recent)) return 'The Minecraft EULA has not been accepted for this server.'
    if (/FAILED TO BIND TO PORT|Address already in use/i.test(recent)) return 'Another program is using this server’s port.'
    if (/UnsupportedClassVersionError/.test(recent)) return 'This server needs a newer Java version.'
    if (/Could not reserve enough space|Invalid maximum heap size/.test(recent)) return 'There is not enough free memory. Close some programs or give this server less memory.'
    if (/OutOfMemoryError/.test(recent)) return 'The server ran out of memory. Give it more in Settings.'
    if (/session\.lock|DirectoryLock/.test(recent)) return 'The world is open in another program. Close it and try again.'
    return null
  }

  send(command: string) {
    if (!this.child || this.status === 'stopping') throw new UserError('The server is off. Press Play first.', 409)
    this.say(command, 'in')
    this.child.stdin!.write(`${command}\n`)
  }

  stop() {
    if (!this.child) throw new UserError('The server is already off.', 409)
    if (this.status === 'stopping') return
    this.set({ status: 'stopping', phase: 'Saving the world, then stopping', progress: null })
    this.say('stop', 'in')
    this.child.stdin!.write('stop\n')
    this.stuckTimer = setTimeout(() => this.set({ stuck: true }), this.stuckAfterMs)
  }

  /** Ends Java at once. The world may lose its last few minutes */
  kill() {
    if (!this.child) throw new UserError('The server is already off.', 409)
    this.forced = true
    this.set({ status: 'stopping', phase: 'Force stopping' })
    this.child.kill('SIGKILL')
  }

  /** Resolves once Java has ended, or after the time runs out */
  ended(ms: number): Promise<boolean> {
    if (!this.child) return Promise.resolve(true)
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        this.off('ended', done)
        resolve(false)
      }, ms)
      this.once('ended', done)
    })
  }
}

/**
 * Says which mods Forge could not match up. It writes, for example:
 *   Mod §ewaystones§r requires §6balm§r §o7.3.28 or above§r
 *   §7Currently, §6balm§r§7 is §o§nnot installed
 *   Mod File waystones.jar needs language provider javafml:51 or above to load
 */
export function explainMods(log: string): string | null {
  const text = log.replace(/§./g, '')
  const have = new Map([...text.matchAll(/Currently, (\S+) is ([^\n,]+)/g)].map((m) => [m[1]!, m[2]!.trim()]))
  const wrong = new Set([...text.matchAll(/Mod File (.+?) needs language provider/g)].map((m) => m[1]!))
  const loader = new Set<string>()
  const needs = new Set<string>()
  for (const [, mod, other, range] of text.matchAll(/\bMod (\S+) requires (\S+)[ \t]*([^\r\n]*)/g)) {
    // A comma ends each entry but the last where Forge lists them all
    const wants = range!.trim().replace(/,$/, '')
    const now = have.get(other!)
    if (other === 'minecraft') wrong.add(mod!)
    else if (other === 'forge' || other === 'neoforge') loader.add(`${mod} needs ${other === 'forge' ? 'Forge' : 'NeoForge'} ${wants}`.trim())
    else needs.add(`${mod} needs ${other}${wants && ` (${wants})`}${now && now !== 'not installed' ? `, but ${now} is here` : ''}`)
  }
  const some = (set: Set<string>, between: string) => [...set].slice(0, 8).join(between) + (set.size > 8 ? ` and ${set.size - 8} more` : '')
  const parts: string[] = []
  if (wrong.size) {
    const game = have.get('minecraft')
    parts.push(`Made for another Minecraft version: ${some(wrong, ', ')}. Get the version for ${game ? `Minecraft ${game}` : 'this server'}, or turn it off under Mods.`)
  }
  if (loader.size) parts.push(`${some(loader, '; ')}. This server has ${have.get('forge') ?? have.get('neoforge') ?? 'another version'}. Get another version of the mod, or turn it off under Mods.`)
  if (needs.size) parts.push(`Some mods need another mod: ${some(needs, '; ')}. Add or update it under Mods, or turn off the mod that needs it.`)
  return parts.join(' ') || null
}
