import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { PackFacts, ServerType } from '../shared/types.ts'
import { UserError } from './errors.ts'
import { gameOfNeoForge } from './sources.ts'
import { listZip, readZipTexts } from './zip.ts'

/** The names inside a zip or a folder, and a way to read the small text files among them */
export interface Look {
  names: string[]
  read: (names: string[]) => Promise<Map<string, string>>
}

export async function lookInZip(file: string): Promise<Look> {
  const names = await listZip(file).then(
    (l) => l.map((i) => i.name),
    (e) => {
      throw e instanceof UserError ? e : new UserError('This file is damaged or is not a real .zip. Download it again.')
    },
  )
  return { names, read: (wanted) => readZipTexts(file, wanted) }
}

/** Looks only as deep as needed to tell what a server folder is */
export async function lookInFolder(folder: string): Promise<Look> {
  const names: string[] = []
  const walk = async (rel: string, depth: number) => {
    for (const e of await readdir(path.join(folder, rel), { withFileTypes: true }).catch(() => [])) {
      const name = rel ? `${rel}/${e.name}` : e.name
      names.push(e.isDirectory() ? `${name}/` : name)
      if (e.isDirectory() && (depth < 1 || /^libraries\/net(\/(minecraftforge|neoforged)(\/\w+(\/[^/]+)?)?)?$/.test(name))) await walk(name, depth + 1)
    }
  }
  await walk('', 0)
  return {
    names,
    async read(wanted) {
      const found = new Map<string, string>()
      for (const n of wanted) {
        const full = path.join(folder, n)
        if (names.includes(n) && (await stat(full)).size < 512 * 1024) found.set(n, await readFile(full, 'utf8'))
      }
      return found
    },
  }
}

type Found = { type: ServerType; version: string; build: string | null }
const forge = (version: string, build: string): Found => ({ type: 'forge', version, build })
const neo = (build: string): Found | null => {
  const version = gameOfNeoForge(build)
  return version ? { type: 'neoforge', version, build } : null
}

/** Finds a loader named in a file name, a path or a start script */
function named(text: string): Found | null {
  const n = /neoforge[-/](\d+\.\d+\.\d+(?:\.\d+)?(?:-beta)?)(?=[-/\s"'.]|$)/i.exec(text)
  if (n) return neo(n[1]!)
  const f = /(?<!neo)forge[-/](1\.\d+(?:\.\d+)?|\d\d\.\d+(?:\.\d+)?)-(\d+\.\d+\.\d+(?:\.\d+)?)/i.exec(text)
  if (f) return forge(f[1]!, f[2]!)
  const a = /fabric-server-mc\.([\d.]+)-loader\.([\d.]+\d)/i.exec(text)
  return a ? { type: 'fabric', version: a[1]!, build: a[2]! } : null
}

/** Reads NAME=value or name: value, as start scripts and settings files write it */
const setting = (text: string, ...keys: string[]) => {
  for (const k of keys) {
    const v = new RegExp(`(?:^|\\s)(?:set\\s+"?|export\\s+)?${k}\\s*[=:]\\s*["']?([^"'\\s#;]+)`, 'im').exec(text)?.[1]
    if (v) return v
  }
  return null
}
const GAME = /^(1\.\d+(\.\d+)?|\d\d\.\d+(\.\d+)?)$/

function fromSettings(text: string): Found | null {
  const game = setting(text, 'MINECRAFT_VERSION', 'MC_VERSION', 'MCVER', 'mcVersion', 'MINECRAFT')
  const loader = (setting(text, 'MODLOADER', 'MOD_LOADER', 'LOADER_TYPE') ?? '').toLowerCase()
  const version = setting(text, 'MODLOADER_VERSION', 'LOADER_VERSION', 'loaderVersion')
  const neoBuild = setting(text, 'NEOFORGE_VERSION', 'NEO_VERSION') ?? (loader === 'neoforge' ? version : null)
  if (neoBuild) return neo(neoBuild.replace(/^neoforge-/, ''))
  if (!game || !GAME.test(game)) return null
  const forgeBuild = setting(text, 'FORGE_VERSION', 'FORGEVER') ?? (loader === 'forge' || (!loader && /minecraftforge/i.test(text)) ? version : null)
  if (forgeBuild) return forge(game, forgeBuild.replace(`${game}-`, ''))
  if (loader === 'fabric' || setting(text, 'FABRIC_VERSION')) return { type: 'fabric', version: game, build: setting(text, 'FABRIC_VERSION') ?? version }
  return null
}

function fromManifest(text: string): Found | null {
  try {
    const j = JSON.parse(text)
    const game = j.minecraft?.version ?? j.dependencies?.minecraft
    const id: string = j.minecraft?.modLoaders?.find((l: { primary?: boolean }) => l.primary !== false)?.id ?? ''
    const [loader, build] = id ? [id.slice(0, id.indexOf('-')), id.slice(id.indexOf('-') + 1)] : j.dependencies?.neoforge ? ['neoforge', j.dependencies.neoforge] : j.dependencies?.forge ? ['forge', j.dependencies.forge] : ['fabric', j.dependencies?.['fabric-loader']]
    if (!game || !build) return null
    if (loader === 'neoforge') return neo(String(build).replace(/^1\.20\.1-/, ''))
    if (loader === 'forge') return forge(game, build)
    return loader === 'fabric' ? { type: 'fabric', version: game, build } : null
  } catch {
    return null
  }
}

const MARKS = /^(mods\/[^/]+\.jar|server\.properties|variables\.txt|run\.(sh|bat)|startserver\.(sh|bat)|server-setup-config\.yaml|libraries\/|(neo)?forge-[^/]*installer\.jar|fabric-server-[^/]+\.jar)$/i

/** The folder inside that is the server itself. Packs are often zipped with one more folder around them */
function serverRoot(names: string[]): string | null {
  let best: string | null = null
  for (const n of names) {
    const parts = n.split('/')
    for (let i = 0; i < Math.min(parts.length, 3); i++) {
      const root = parts.slice(0, i).map((p) => `${p}/`).join('')
      const rest = n.slice(root.length)
      if (!MARKS.test(rest) && !rest.startsWith('libraries/')) continue
      if (/^overrides\//.test(root)) break
      if (best === null || root.length < best.length) best = root
      break
    }
  }
  return best
}

export async function inspectPack(look: Look): Promise<PackFacts> {
  const { names } = look
  const root = serverRoot(names)
  const client = names.some((n) => /^([^/]+\/)?overrides\//.test(n)) && names.some((n) => /^([^/]+\/)?(manifest|modrinth\.index)\.json$/.test(n))
  if (root === null) {
    if (client) throw new UserError('This is the pack for players, not for servers. On the pack’s CurseForge page, open Files, pick the version, and download its Server Pack.')
    if (names.some((n) => /(^|\/)level\.dat$/.test(n))) throw new UserError('This is a world, not a Server Pack. Make a server first, then add the world under Settings.')
    throw new UserError('This file does not look like a Server Pack. It should hold a mods folder.')
  }
  const inside = names.filter((n) => n.startsWith(root)).map((n) => n.slice(root.length))
  const mods = inside.filter((n) => /^mods\/[^/]+\.jar$/i.test(n)).length
  const facts = (f: Found | null): PackFacts => ({ root, mods, type: f?.type ?? null, version: f?.version ?? null, build: f?.build ?? null, world: inside.some((n) => /^[^/]+\/level\.dat$/.test(n)) })

  if (inside.some((n) => /^libraries\/net\/neoforged\/forge\//.test(n) || /^forge-1\.20\.1-47\.1\.\d+-installer\.jar$/.test(n) && names.some((m) => /neoforge/i.test(m)))) {
    throw new UserError('This pack uses the first NeoForge for Minecraft 1.20.1, which the panel cannot install.')
  }
  for (const n of inside) {
    const f = /^(libraries\/net\/|(neo)?forge-[^/]*installer\.jar$|(neo)?forge-[^/]*\.jar$|fabric-server-)/i.test(n) ? named(n) : null
    if (f) return facts(f)
  }
  const small = inside.filter((n) => /^[^/]+\.(txt|sh|bat|ps1|cfg|ya?ml|json|properties|toml)$/i.test(n))
  const texts = await look.read(small.map((n) => root + n))
  const text = (n: string) => texts.get(root + n)
  for (const n of ['variables.txt', 'server-setup-config.yaml']) {
    const f = text(n) && fromSettings(text(n)!)
    if (f) return facts(f)
  }
  for (const n of ['manifest.json', 'modrinth.index.json']) {
    const f = text(n) && fromManifest(text(n)!)
    if (f) return facts(f)
  }
  for (const n of small.filter((x) => /\.(sh|bat|ps1|cfg|txt)$/i.test(x) && !/^(eula|user_jvm_args|readme|changelog|license)/i.test(x))) {
    const f = fromSettings(text(n) ?? '') ?? named(text(n) ?? '')
    if (f) return facts(f)
  }
  return facts(null)
}

/** What is taken from a pack. The loader comes from its official site, and scripts are never needed */
export function packTarget(root: string, name: string): string | null {
  if (!name.startsWith(root)) {
    // Some packs keep their datapacks beside the server folder instead of in it
    const beside = /^(?:[^/]+\/)?data[-_ ]?packs?\/(.+)$/i.exec(name)?.[1]
    return beside ? packTarget('', `datapacks/${beside}`) : null
  }
  const n = name.slice(root.length)
  if (!n || /^(libraries|logs|crash-reports|versions|\.fabric|\.mixin\.out|__MACOSX)\//i.test(n) || /^eula\.txt$/i.test(n)) return null
  if (/^[^/]+\.(jar|bat|cmd|sh|ps1|exe|vbs|com|msi)$/i.test(n) || /\.(bat|cmd|ps1|exe|vbs|msi|com|scr|lnk)$/i.test(n)) return null
  return n
}
