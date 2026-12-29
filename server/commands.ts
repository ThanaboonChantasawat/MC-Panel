import type { Suggestion } from '../shared/types.ts'
import type { Runner } from './runner.ts'

/** One step of a command: words that can be typed here, and arguments such as <target> */
interface Part {
  words: string[]
  args: string[]
}
const END = /^(Unknown command or insufficient permissions|Unknown or incomplete command|.*<--\[HERE\])/
const MODES = ['survival', 'creative', 'adventure', 'spectator']

/** Splits "gamerule (a|<b>) [<c>]" into steps. Brackets can hold spaces only between steps */
export function partsOf(usage: string): Part[] {
  return usage.split(' ').filter(Boolean).map((t) => {
    const options = t.replace(/^\[(.*)\]$/, '$1').replace(/^\((.*)\)$/, '$1').split('|')
    const isArg = (o: string) => /^<.*>$/.test(o)
    // An argument can be called <a|b>, which must stay in one piece
    if (/^<[^>]*\|[^>]*>$/.test(options.join('|'))) return { words: [], args: [options.join('|')] }
    return { words: options.filter((o) => o && !isArg(o)), args: options.filter(isArg) }
  })
}

/** Knows the commands of one running server, by asking it for help. Forgets them when the server stops */
export class Commands {
  private runner: Runner
  private prefix: string
  private known = new Map<string, Promise<string[]>>()
  private line: Promise<unknown> = Promise.resolve()

  constructor(runner: Runner, paper: boolean) {
    this.runner = runner
    // Plugins replace the plain help on Paper
    this.prefix = paper ? 'minecraft:' : ''
    runner.on('ended', () => this.known.clear())
  }

  /** What can follow these words, without the words themselves */
  private help(path: string): Promise<string[]> {
    const hit = this.known.get(path)
    if (hit) return hit
    const ask = async () => {
      const got: string[] = []
      const start = path ? `/${path}` : '/'
      const listen = (m: string) => {
        if (END.test(m)) return 'done' as const
        if (!m.startsWith(start)) return null
        got.push(m.slice(1))
        return 'more' as const
      }
      // help does not say when it is finished, so a question without an answer marks the end
      const asked = this.runner.ask(`${this.prefix}help ${path}`.trim(), listen, { ms: 8000, needEnd: false })
      this.runner.tell(`${this.prefix}help panel-end`)
      await asked
      return got.filter((g) => !path || g === path || g.startsWith(`${path} `)).map((g) => g.slice(path.length).trim())
    }
    const answer = this.line.then(ask, ask)
    this.line = answer.catch(() => {})
    this.known.set(path, answer)
    void answer.then((a) => !a.length && !path && this.known.delete(path))
    return answer
  }

  async suggest(text: string, players: string[]): Promise<Suggestion[]> {
    if (this.runner.status !== 'running') return []
    const words = text.replace(/^\s*\/?/, '').split(/\s+/)
    const typing = words.pop()!.toLowerCase()
    let path: string[] | null = []
    let states = (await this.help('')).filter((l) => !/^\S*:/.test(l)).map(partsOf)
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!
      const next: Part[][] = []
      let literal = false
      for (const s of states) {
        const [first, ...rest] = s
        if (first?.words.includes(w)) {
          if (!literal) next.length = 0
          literal = true
          next.push(rest)
        } else if (!literal && first?.args.length) next.push(first.args.some((a) => /args|message|action|command/i.test(a)) ? [first] : rest)
      }
      // A place is three words, and the help calls it one argument
      if (!literal && /pos|location|destination|begin|<(end|start|from|to)>/i.test(states.map((s) => s[0]?.args.join()).join()) && /^[~^\d.-]/.test(w)) {
        if (i + 2 >= words.length) return [{ text: '', hint: '<x y z>' }]
        i += 2
      }
      path = path && literal ? [...path, w] : null
      // After run comes a whole new command
      if (literal && w === 'run' && words[0] === 'execute') {
        path = []
        states = (await this.help('')).filter((l) => !/^\S*:/.test(l)).map(partsOf)
        continue
      }
      states = next
      if (path && states.some((s) => !s.length)) states = (await this.help(path.join(' '))).map(partsOf)
      // "-> execute" means that the rest starts over from there
      const back = states.find((s) => s[0]?.words[0] === '->')?.[1]?.words[0]
      if (back) {
        path = [back]
        states = (await this.help(back)).map(partsOf)
        if (states.every((s) => !s.length)) states = (await this.help('')).filter((l) => l.split(' ')[0] === back).map((l) => partsOf(l).slice(1))
      }
      if (!states.length) return []
    }
    const out = new Map<string, Suggestion>()
    for (const [first, ...rest] of states) {
      const more = rest.map((p) => [...p.words, ...p.args].slice(0, 6).join('|')).join(' ').slice(0, 80)
      for (const w of first?.words ?? []) if (w !== '->') out.set(w, { text: w, hint: out.has(w) ? '' : more })
      for (const a of first?.args ?? []) {
        const names = /mode/i.test(a) ? MODES : /player|target|entit/i.test(a) ? [...players, '@a', '@p', '@s'] : []
        for (const n of names) out.set(n, { text: n, hint: a })
        // Shown as a reminder of what to type, and cannot be picked
        if (!names.length) out.set(a, { text: '', hint: a })
      }
    }
    const list = [...out.values()].filter((s) => (s.text ? s.text.toLowerCase().startsWith(typing) && s.text.toLowerCase() !== typing : true))
    return (words.length ? list : list.sort((a, b) => a.text.localeCompare(b.text))).slice(0, 40)
  }
}
