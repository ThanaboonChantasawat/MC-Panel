import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Crash } from '../shared/types.ts'
import type { Db, ServerRow } from './db.ts'
import { loadersOf, type Modrinth } from './modrinth.ts'
import type { Mods } from './mods.ts'
import { listZip } from './zip.ts'

/** Parts of the game, the loaders and Java. A crash there says nothing about which mod did it */
const NOT_MODS = /^(java|javax|jdk|sun|com\/sun|net\/minecraft|com\/mojang|cpw|net\/minecraftforge|net\/neoforged|net\/fabricmc\/(loader|fabric)|org\/(spongepowered|slf4j|apache|bukkit)|io\/(netty|papermc)|com\/llamalad7|it\/unimi|TRANSFORMER)\//

interface Need {
  id: string
  by: string
}
/** Mods that others ask for and that are not there, as each loader says it */
export function missingMods(log: string): Need[] {
  const text = log.replace(/§./g, '')
  const out = new Map<string, Need>()
  const add = (id: string, by: string) => !['minecraft', 'java', 'forge', 'neoforge', 'fabricloader', 'fabric-loader'].includes(id) && !out.has(id) && out.set(id, { id, by })
  // Fabric: Mod 'Create' (create) 0.5 requires version 1.0 or later of mod 'Porting' (porting_lib), which is missing!
  for (const m of text.matchAll(/[Mm]od '([^'\n]+)' \([^)\n]*\) \S+ requires [^\n]*?(?:mod '[^'\n]+' \(([\w-]+)\)|of ([\w-]+)), which is missing!/g)) add((m[2] ?? m[3])!, m[1]!)
  // Forge and NeoForge: Mod a requires b 1.0 or above ... Currently, b is not installed
  const gone = new Set([...text.matchAll(/Currently, (\S+) is not installed/g)].map((m) => m[1]!))
  for (const m of text.matchAll(/\bMod (\S+) requires (\S+)/g)) if (gone.has(m[2]!)) add(m[2]!, m[1]!)
  // Paper: Unknown/missing dependency plugins: [Vault]
  for (const m of text.matchAll(/Could not load '?(?:plugins[\\/])?([^'\n]+?)\.jar'?[^\n]*\n(?:[^\n]*\n)?[^\n]*Unknown(?:\/missing)? dependency(?: plugins)?:? \[?([\w, -]+)/g)) for (const id of m[2]!.split(',')) add(id.trim(), m[1]!)
  return [...out.values()].slice(0, 10)
}

/** Mod IDs that the log names as the cause, in the words of the loaders */
export function namedMods(text: string): string[] {
  const out = new Set<string>()
  for (const r of [
    /Failed to create mod instance\. ModID: ([\w-]+)/g, /Mod ID: '?([\w-]+)'?, Requested by/g, /Failure message: .*? \(([\w-]+)\) (?:has failed|encountered)/g, /due to errors, provided by '([\w-]+)'/g,
    /Mixin apply for mod ([\w-]+) failed/g, /from mod ([\w-]+)(?:\]| failed)/g, /(?:handler|redirect|modify|wrapOperation|modifyExpressionValue|inject)\$\w{6}\$([a-z][\w-]*?)\$/g,
  ]) for (const m of text.matchAll(r)) if (m[1] !== 'minecraft') out.add(m[1]!)
  return [...out]
}

export async function explainCrash(row: ServerRow, mods: Mods | null, modrinth: Modrinth, db: Db, run: { problem: string; lines: string[]; since: number }, limitGb: number): Promise<Crash> {
  // The newest crash report, if this run wrote one
  let report: { name: string; text: string } | null = null
  const dir = path.join(row.folder, 'crash-reports')
  for (const name of (await readdir(dir).catch(() => [])).filter((n) => n.endsWith('.txt')).sort().reverse().slice(0, 3)) {
    const s = await stat(path.join(dir, name)).catch(() => null)
    if (s && s.mtimeMs >= run.since && s.size < 8 * 1024 ** 2) {
      report = { name, text: (await readFile(path.join(dir, name), 'utf8')).replace(/\r\n/g, '\n') }
      break
    }
  }
  const log = run.lines.join('\n')
  const all = `${log}\n${report?.text ?? ''}`
  const first = report ? report.text.split(/\n-- |\nA detailed walkthrough/)[0]! : ''
  const list = mods ? await mods.known() : []
  const on = list.filter((m) => m.on)

  const suspects = new Map<string, Crash['suspects'][number]>()
  const suspect = (file: string, name: string, sure: boolean) => !suspects.has(file) && suspects.set(file, { file, name, sure })
  for (const id of namedMods(all)) for (const m of on) if (m.ids.includes(id)) suspect(m.file, m.name, true)
  const missing = missingMods(all)
  for (const n of missing) for (const m of on) if (m.ids.includes(n.by) || m.name === n.by || m.file === `${n.by}.jar`) suspect(m.file, m.name, true)
  // Otherwise the mods whose code was running when it broke, found by looking for the classes inside the jars
  if (!suspects.size && mods) {
    const trace = report ? first : lastTrace(run.lines)
    const classes = [...new Set([...trace.matchAll(/^\s*at (?:[\w.@-]+\/+)*([\w.$]+)\.[\w$<>]+\(/gm)].map((m) => m[1]!.replace(/\./g, '/').replace(/\$.*/, '')))].filter((c) => c.includes('/') && !NOT_MODS.test(c)).slice(0, 40)
    if (classes.length) {
      for (const m of on) {
        const names = new Set((await listZip(mods.pathOf(m.file)).catch(() => [])).map((f) => f.name))
        if (classes.some((c) => names.has(`${c}.class`))) suspect(m.file, m.name, false)
        if (suspects.size >= 3) break
      }
    }
  }

  const loaders = loadersOf(row.type, row.version)
  const wants = await Promise.all(missing.map(async (n) => {
    // The ID a mod uses inside is often, but not always, its name on Modrinth. Only an exact hit is offered
    const slug = n.id.toLowerCase().replace(/_/g, '-')
    for (const id of new Set([slug, n.id])) {
      try {
        const p = await modrinth.project(id)
        if (await modrinth.best(id, loaders, row.version)) return { id: n.id, by: n.by, project: p.slug, name: p.title }
      } catch {}
    }
    return { id: n.id, by: n.by, project: null, name: n.id }
  }))

  const heap = /OutOfMemoryError|Could not reserve enough space|Not enough memory resources/.test(all)
  const better = /Could not reserve/.test(all) ? Math.max(2, row.maxRam - 2) : Math.min(row.maxRam + 2, limitGb)
  const undo = db.backups(row.id).find((b) => b.kind === 'change' && (!row.lastPlayed || b.made > row.lastPlayed))
  const cause = /^Description: (.+)$/m.exec(first)?.[1]?.trim()
  const error = /^((?:[\w$]+\.)+[\w$]*(?:Exception|Error)[^\n]*)$/m.exec(first)?.[1]?.slice(0, 300)
  const words = wants.map((w) => `${w.by} needs ${w.name}, which is not here`).join('. ')
  return {
    problem: words && /The console shows why/.test(run.problem) ? `${words}.` : run.problem, during: row.state === 'ready' && /Done \(/.test(log) ? 'playing' : 'starting',
    detail: cause ? [cause, error].filter(Boolean).join(': ') : null,
    suspects: [...suspects.values()].slice(0, 5), missing: wants, memory: heap && better !== row.maxRam ? better : null,
    undo: undo ? { id: undo.id, name: undo.name, made: undo.made } : null, report: report?.name ?? null, log: important(run.lines),
  }
}

/** The last error in the console with the lines below it that belong to it */
function lastTrace(lines: string[]): string {
  let from = lines.length
  while (from > 0 && !/^\s*at /.test(lines[from - 1]!)) from--
  let start = from
  while (start > 0 && /^\s*at |^Caused by|^\s*\.\.\. |Exception|Error/.test(lines[start - 1]!) && from - start < 200) start--
  return lines.slice(start, from).join('\n')
}

/** The lines worth reading: errors with a little around them, or else the end */
function important(lines: string[]): string[] {
  const bad = lines.findIndex((l) => /\/(ERROR|FATAL)\]|Exception|Incompatible mods|Missing or unsupported/.test(l))
  const cut = bad < 0 ? lines.slice(-20) : lines.slice(Math.max(0, bad - 1), bad + 24)
  return cut.map((l) => l.slice(0, 300))
}
