import { hasPlugins, type Health } from '../shared/types.ts'
import type { ServerRow } from './db.ts'
import type { Runner } from './runner.ts'
import { compareVersions } from './sources.ts'

/** How well the server keeps up. 20 ticks a second is full speed */
export async function healthOf(row: ServerRow, runner: Runner): Promise<Health | null> {
  if (runner.status !== 'running') return null
  if (compareVersions(row.version, '1.20.3') >= 0) {
    const said = await runner.ask(
      `${hasPlugins(row.type) ? 'minecraft:' : ''}tick query`,
      (m) => (/^Percentiles: /.test(m) ? 'done' : /^(The game is|Target tick rate|Average time per tick)/.test(m) ? 'more' : null),
      { ms: 3000, bare: true },
    )
    const ms = /Average time per tick: ([\d.]+)/.exec(said?.join('\n') ?? '')?.[1]
    if (ms) return { tps: Math.min(20, Math.round((10_000 / Math.max(Number(ms), 0.1))) / 10), ms: Number(ms) }
  }
  if (row.type === 'forge' || row.type === 'neoforge') {
    const said = await runner.ask(`${row.type} tps`, (m) => (/^Overall\s*:/.test(m) ? 'done' : /Mean tick time/.test(m) ? 'more' : null), { ms: 3000 })
    const m = /Mean tick time: ([\d.]+) ms\. Mean TPS: ([\d.]+)/.exec(said?.at(-1) ?? '')
    return m ? { tps: Math.round(Number(m[2]) * 10) / 10, ms: Number(m[1]) } : null
  }
  if (row.type === 'paper') {
    const said = await runner.ask('tps', (m) => (/^TPS from last/.test(m) ? 'done' : null), { ms: 3000 })
    const m = /: \*?([\d.]+)/.exec(said?.[0] ?? '')
    return m ? { tps: Math.min(20, Number(m[1])), ms: null } : null
  }
  return null
}
