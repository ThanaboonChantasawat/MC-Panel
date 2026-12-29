import type { OnlinePlayer } from '../shared/types.ts'
import { messageOfLine, type Runner } from './runner.ts'

const LIST = /^There are (\d+)(?: of a max(?: of)? |\/)(\d+) players online:\s*(.*)$/

/** Reads "Steve (uuid), Alex (uuid)" */
export function readList(message: string): { max: number; players: OnlinePlayer[] } | null {
  const m = LIST.exec(message)
  if (!m) return null
  const players = [...m[3]!.matchAll(/([^\s,()]{1,40}) \(([0-9a-f-]{36})\)/gi)].map(([, name, uuid]) => ({ name: name!, uuid: uuid!.toLowerCase() }))
  return { max: Number(m[2]), players }
}

/** Follows who is on. Join and leave messages only say when to ask, and the answer to list is what counts */
export class Online {
  players: OnlinePlayer[] = []
  max = 0
  private runner: Runner
  private command: string
  private timer: NodeJS.Timeout | undefined
  private changed: () => void

  constructor(runner: Runner, paper: boolean, changed: () => void) {
    this.runner = runner
    this.command = `${paper ? 'minecraft:' : ''}list uuids`
    this.changed = changed
    runner.on('line', (l) => {
      if (l.kind === 'out' && / (joined|left) the game$/.test(l.text) && /^[^<]/.test(messageOfLine(l.text) ?? '<')) this.soon(300)
    })
    runner.on('ended', () => {
      clearTimeout(this.timer)
      this.players = []
      changed()
    })
  }

  soon(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.refresh(), ms)
    this.timer.unref()
  }

  async refresh() {
    const said = await this.runner.ask(this.command, (m) => (LIST.test(m) ? 'done' : null), { ms: 5000 })
    const got = said && readList(said.at(-1)!)
    if (!got) return
    const same = got.max === this.max && got.players.map((p) => p.uuid).join() === this.players.map((p) => p.uuid).join()
    this.players = got.players
    this.max = got.max
    if (!same) this.changed()
  }
}
