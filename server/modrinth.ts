import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { loaderOf, type FoundMod, type ServerType, type StarterMod } from '../shared/types.ts'
import { download, getJson, postJson } from './download.ts'
import { UserError } from './errors.ts'
import { compareVersions } from './sources.ts'

export interface ModVersion {
  id: string
  project_id: string
  name: string
  version_number: string
  date_published?: string
  version_type: 'release' | 'beta' | 'alpha'
  game_versions: string[]
  loaders: string[]
  files: { url: string; filename: string; primary: boolean; size: number; hashes: { sha1: string; sha512: string } }[]
  dependencies: { project_id: string | null; version_id: string | null; dependency_type: 'required' | 'optional' | 'incompatible' | 'embedded' }[]
}
interface Project {
  id: string
  slug: string
  title: string
  description: string
  client_side: string
  server_side: string
}
interface Hit extends Omit<Project, 'id'> {
  project_id: string
  downloads: number
}
export type What = 'mod' | 'plugin' | 'datapack'
/** What decides which files fit */
export interface Fits {
  type: ServerType
  version: string
  build?: string | null
}

/** What Modrinth calls the things this server can load */
export function loadersOf(server: Fits, what: What = 'mod'): string[] {
  const type = loaderOf(server)
  if (what === 'datapack') return ['datapack']
  // Arclight knows what Spigot knows, not what only Paper has
  if (what === 'plugin' && type !== 'paper') return ['spigot', 'bukkit']
  if (type === 'paper') return ['paper', 'spigot', 'bukkit']
  if (type === 'neoforge' && compareVersions(server.version, '1.20.5') < 0) return ['neoforge', 'forge']
  return type === 'vanilla' ? [] : [type]
}

const SLUG = /^[\w!@$()`.+,"\-']{1,80}$/
const json = (v: unknown) => encodeURIComponent(JSON.stringify(v))

/** Reads Modrinth. Every file is checked against the hash Modrinth lists for it */
export class Modrinth {
  private url: string
  private starters = new Map<string, { at: number; list: StarterMod[] }>()

  constructor(url: string) {
    this.url = `${url}/v2`
  }

  async search(q: string, loaders: string[], game: string, what: What, offset: number, serverOnly = false): Promise<{ hits: FoundMod[]; total: number }> {
    const facets = [loaders.map((l) => `categories:${l}`), [`versions:${game}`], [`project_type:${what === 'datapack' ? 'datapack' : loaders.includes('spigot') ? 'plugin' : 'mod'}`]]
    // Asked of Modrinth and not sorted out here, so every page is full and the total is right
    if (serverOnly) facets.push(['server_side!=unsupported'])
    const r = await getJson<{ hits: Hit[]; total_hits: number }>(`${this.url}/search?limit=20&offset=${offset}&index=${q ? 'relevance' : 'downloads'}&query=${encodeURIComponent(q)}&facets=${json(facets)}`)
    return {
      total: r.total_hits,
      hits: r.hits.map((h) => ({ id: h.project_id, slug: h.slug, name: h.title, description: h.description.slice(0, 300), downloads: h.downloads, onServer: h.server_side !== 'unsupported', inGame: h.client_side, installed: false })),
    }
  }

  async project(id: string): Promise<Project> {
    if (!SLUG.test(id)) throw new UserError('That mod was not found on Modrinth.', 404)
    return getJson<Project>(`${this.url}/project/${encodeURIComponent(id)}`)
  }
  async projects(ids: string[]): Promise<Project[]> {
    return ids.length ? getJson<Project[]>(`${this.url}/projects?ids=${json(ids)}`) : []
  }

  /** The newest finished build for exactly this loader and game version, or null */
  async best(id: string, loaders: string[], game: string): Promise<ModVersion | null> {
    if (!SLUG.test(id)) return null
    const all = await getJson<ModVersion[]>(`${this.url}/project/${encodeURIComponent(id)}/version?loaders=${json(loaders)}&game_versions=${json([game])}`)
    const fits = all.filter((v) => v.game_versions.includes(game) && v.loaders.some((l) => loaders.includes(l)) && v.files.length)
    // A project can have separate builds for Paper and Spigot. The first loader in our list suits best
    const rank = (v: ModVersion) => Math.min(...loaders.map((l, i) => (v.loaders.includes(l) ? i : 99)))
    const good = fits.filter((v) => v.version_type === 'release')
    return (good.length ? good : fits).toSorted((a, b) => rank(a) - rank(b))[0] ?? null
  }

  async version(id: string): Promise<ModVersion> {
    return getJson<ModVersion>(`${this.url}/version/${encodeURIComponent(id)}`)
  }

  /** Which Modrinth versions these files are. Files it does not know are left out */
  async identify(files: string[]): Promise<Map<string, ModVersion>> {
    const byHash = new Map<string, string>()
    for (const f of files) byHash.set(createHash('sha1').update(await readFile(f)).digest('hex'), f)
    if (!byHash.size) return new Map()
    const found = await postJson<Record<string, ModVersion>>(`${this.url}/version_files`, { hashes: [...byHash.keys()], algorithm: 'sha1' })
    return new Map(Object.entries(found).flatMap(([h, v]) => (byHash.has(h) ? [[byHash.get(h)!, v] as const] : [])))
  }

  /** The newest version for each file hash, also test versions */
  async newest(hashes: string[], loaders: string[], game: string): Promise<Map<string, ModVersion>> {
    if (!hashes.length) return new Map()
    return new Map(Object.entries(await postJson<Record<string, ModVersion>>(`${this.url}/version_files/update`, { hashes, algorithm: 'sha1', loaders, game_versions: [game] })))
  }

  /** Downloads into a folder under a temporary name. Whoever gets the file moves or removes it */
  async fetch(v: ModVersion, dir: string, onProgress: (f: number) => void = () => {}): Promise<{ file: string; name: string }> {
    const f = v.files.find((x) => x.primary) ?? v.files[0]!
    const host = new URL(f.url)
    const mine = new URL(this.url)
    if (host.host !== 'cdn.modrinth.com' && host.host !== mine.host) throw new UserError('Modrinth pointed to a file somewhere else, so it was not downloaded.', 502)
    const file = path.join(dir, `.${randomUUID()}.part`)
    await download({ url: f.url, hash: { algo: 'sha512', value: f.hashes.sha512 } }, file, onProgress)
    return { file, name: path.basename(f.filename) }
  }

  /** The starter list, with whether each one has a build for this version */
  async starter(server: Fits): Promise<StarterMod[]> {
    const { type, version } = server
    const key = `${type} ${loaderOf(server)} ${version}`
    const hit = this.starters.get(key)
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.list
    const all = await starterList(type)
    // One name that is wrong in the owner's own list must not hide the others
    const failed: unknown[] = []
    const list = await Promise.all(all.map(async (s): Promise<StarterMod> => {
      const v = await this.best(s.slug, loadersOf(server), version).catch((e) => (failed.push(e), null))
      return { slug: s.slug, id: s.id ?? s.slug, name: s.name, why: s.why, ticked: s.ticked && !!v, available: !!v }
    }))
    if (failed.length && failed.length === all.length) throw failed[0]
    if (!failed.length) this.starters.set(key, { at: Date.now(), list })
    return list
  }
}

interface Starter {
  slug: string
  /** What the mod calls itself inside its file, when that is not the slug */
  id?: string
  name: string
  why: string
  ticked: boolean
  /** Friends need it in their own game too */
  friends?: boolean
}
const plain = (s: string) => s.toLowerCase().replace(/\(.*\)|[^a-z0-9]/g, '')
/** The ones that are not here. The ID decides, because C2ME calls itself Concurrent Chunk Management Engine. The name is for files that say no ID */
export const notHere = <T extends { id: string; name: string }>(starters: T[], mods: { name: string; ids: string[] }[]): T[] =>
  starters.filter((s) => !mods.some((m) => m.ids.includes(s.id) || plain(m.name).startsWith(plain(s.name))))

/** Read each time, so the owner can change the file without a restart */
export async function starterList(type: ServerType): Promise<Starter[]> {
  try {
    return (JSON.parse(await readFile(path.join(import.meta.dirname, 'starter-mods.json'), 'utf8')) as Record<string, Starter[]>)[type] ?? []
  } catch {
    throw new UserError('server/starter-mods.json could not be read. Check its commas and quotes.')
  }
}
