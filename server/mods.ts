import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { MAX_MOD_BYTES, type ModAdded, type ModInfo, type ModLeaving, type Loader } from '../shared/types.ts'
import { UserError } from './errors.ts'
import { compareVersions } from './sources.ts'
import { saveUpload } from './uploads.ts'
import { listZip, readZipFiles, readZipTexts } from './zip.ts'

const OFF = '.disabled'

type Kind = 'forge' | 'neoforge' | 'fabric' | 'quilt' | 'plugin'
const KIND_NAMES: Record<Kind, string> = { forge: 'Forge', neoforge: 'NeoForge', fabric: 'Fabric', quilt: 'Quilt', plugin: 'Paper' }

/** Where each server type looks for add-ons, and which kind it can load */
interface Place {
  folder: 'mods' | 'plugins'
  kind: Kind
  /** Other kinds that load here too */
  also?: Kind
}
function placeFor(type: Loader, version: string): Place | null {
  if (type === 'vanilla') return null
  if (type === 'paper') return { folder: 'plugins', kind: 'plugin' }
  // NeoForge only got a file of its own with 1.20.5. Mods before that look the same as Forge mods
  if (type === 'neoforge') return { folder: 'mods', kind: 'neoforge', ...(compareVersions(version, '1.20.5') < 0 && { also: 'forge' }) }
  return { folder: 'mods', kind: type }
}

export interface JarFacts {
  ids: string[]
  name: string | null
  version: string | null
  kinds: Kind[]
  clientOnly: boolean
  /** IDs it cannot run without on a server */
  needs: string[]
  /** Other IDs it can stand in for */
  gives: string[]
  /** It asks for the game or loader only in the players' own game. That is a hint, not a promise */
  clientHint: boolean
}

const MANIFEST = 'META-INF/MANIFEST.MF'
const FILES: Record<string, Kind> = {
  'META-INF/mods.toml': 'forge',
  'META-INF/neoforge.mods.toml': 'neoforge',
  'fabric.mod.json': 'fabric',
  'quilt.mod.json': 'quilt',
  'plugin.yml': 'plugin',
  'paper-plugin.yml': 'plugin',
}

const tomlText = (part: string, key: string) => {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'm').exec(part)
  return m?.[1] ?? m?.[2] ?? null
}
const yamlText = (text: string, key: string) =>
  new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm').exec(text)?.[1]?.replace(/^(['"])(.*)\1$/, '$2') ?? null

/** Reads what a jar says about itself. Anything it does not say stays null or empty */
export async function inspectJar(file: string | Buffer): Promise<JarFacts> {
  const texts = await readZipTexts(file, [MANIFEST, ...Object.keys(FILES)])
  const facts: JarFacts = { ids: [], name: null, version: null, kinds: [], clientOnly: false, needs: [], gives: [], clientHint: false }
  for (const [name, kind] of Object.entries(FILES)) {
    const text = texts.get(name)
    if (text === undefined) continue
    if (!facts.kinds.includes(kind)) facts.kinds.push(kind)
    if (name.endsWith('.toml')) {
      for (const part of text.split(/^\s*(?=\[)/m).filter((p) => /^\[\[\s*mods\s*\]\]/.test(p))) {
        const id = tomlText(part, 'modId')
        if (id) facts.ids.push(id)
        facts.name ??= tomlText(part, 'displayName')
        facts.version ??= tomlText(part, 'version')
      }
      for (const part of text.split(/^\s*(?=\[)/m).filter((p) => /^\[\[\s*dependencies\b/.test(p))) {
        const id = tomlText(part, 'modId')
        const client = /^client$/i.test(tomlText(part, 'side') ?? '')
        if (client && /^(minecraft|forge|neoforge)$/.test(id ?? '')) facts.clientHint = true
        const type = tomlText(part, 'type')
        const must = type ? type.toLowerCase() === 'required' : !/^\s*mandatory\s*=\s*false/m.test(part)
        if (id && must && !client) facts.needs.push(id)
      }
      if (/^\s*clientSideOnly\s*=\s*true/m.test(text)) facts.clientOnly = true
    } else if (name === 'fabric.mod.json') {
      try {
        // Some mods have bare line breaks inside their texts, which strict JSON does not allow
        const json = JSON.parse(text.replace(/[\x00-\x1f]+/g, ' '))
        if (typeof json.id === 'string') facts.ids.push(json.id)
        if (typeof json.name === 'string') facts.name ??= json.name
        if (typeof json.version === 'string') facts.version ??= json.version
        if (json.environment === 'client') facts.clientOnly = true
        facts.needs.push(...Object.keys(json.depends ?? {}))
        if (Array.isArray(json.provides)) facts.gives.push(...json.provides.filter((x: unknown) => typeof x === 'string'))
      } catch {}
    } else if (kind === 'plugin') {
      const id = yamlText(text, 'name')
      if (id) facts.ids.push(id.toLowerCase())
      facts.name ??= id
      facts.version ??= yamlText(text, 'version')
    }
  }
  if (facts.version?.includes('${')) facts.version = /^Implementation-Version:\s*(.+?)\s*$/m.exec(texts.get(MANIFEST) ?? '')?.[1] ?? null
  facts.ids = [...new Set(facts.ids)]
  return facts
}

const NOTHING: JarFacts = { ids: [], name: null, version: null, kinds: [], clientOnly: false, needs: [], gives: [], clientHint: false }
const isOn = (file: string) => !file.toLowerCase().endsWith(OFF)
const jarName = (file: string) => (isOn(file) ? file : file.slice(0, -OFF.length))
const titleOf = (facts: JarFacts, file: string) => (facts.name ?? jarName(file).replace(/\.jar$/i, '')).slice(0, 100)

function checkName(name: string) {
  const bad = /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.startsWith('.') || name.length > 180 || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name)
  if (bad) throw new UserError('That file name cannot be used. Rename the file and try again.')
  if (/\.zip$/i.test(name)) throw new UserError('This is a .zip. Only .jar files can be added here for now.')
  if (!/\.jar$/i.test(name)) throw new UserError('Only .jar files can be added here.')
}

/** What the mods packed inside a mod say. Forge and Fabric load those by themselves */
async function innerFacts(jar: string | Buffer, depth = 0): Promise<JarFacts[]> {
  if (depth > 3) return []
  const inner = await readZipFiles(jar, (n) => /^META-INF\/(jarjar|jars)\/[^/]+\.jar$/.test(n), 64 * 1024 ** 2).catch(() => new Map<string, Buffer>())
  const all: JarFacts[] = []
  for (const b of inner.values()) all.push(await inspectJar(b).catch(() => NOTHING), ...(await innerFacts(b, depth + 1)))
  return all
}

/** A mod and how it hangs together with the others */
export interface ModLinks {
  file: string
  name: string
  version: string | null
  clientOnly: boolean
  clientHint: boolean
  gives: string[]
  needs: string[]
  /** It seems to add blocks, which would vanish from the world without it */
  blocks: boolean
}

const addsBlocks = async (jar: string, ids: string[]) =>
  (await listZip(jar).catch(() => [])).some(({ name }) => ids.includes(/^assets\/([^/]+)\/blockstates\/[^/]+\.json$/.exec(name)?.[1] ?? ''))

/** The mods or plugins of one server. Turning one off adds .disabled to its name, so the game skips it */
export class Mods {
  readonly place: Place
  private dir: string
  /** Throws when files may not be changed now, because a running server has them open */
  private guard: () => void
  /** Makes a way back before the first change */
  private before: () => Promise<void>
  private cache = new Map<string, { stamp: string; facts: JarFacts }>()

  constructor(type: Loader, version: string, folder: string, guard: () => void, before: () => Promise<void> = async () => {}) {
    const place = placeFor(type, version)
    if (!place) throw new UserError('A Vanilla server cannot load mods. Make a Forge, NeoForge or Fabric server instead.', 409)
    this.place = place
    this.dir = path.join(folder, place.folder)
    this.guard = guard
    this.before = before
  }

  private async facts(file: string): Promise<{ facts: JarFacts; size: number }> {
    const full = path.join(this.dir, file)
    const s = await stat(full)
    const stamp = `${s.size} ${s.mtimeMs}`
    const hit = this.cache.get(jarName(file))
    if (hit?.stamp === stamp) return { facts: hit.facts, size: s.size }
    // A jar that cannot be read still shows up, under its file name
    const facts = await inspectJar(full).catch(() => NOTHING)
    this.cache.set(jarName(file), { stamp, facts })
    return { facts, size: s.size }
  }

  private wrong({ kinds }: JarFacts) {
    return kinds.length > 0 && !kinds.some((k) => k === this.place.kind || k === this.place.also)
  }

  private async files(): Promise<string[]> {
    const all = await readdir(this.dir, { withFileTypes: true }).catch(() => [])
    return all.filter((f) => f.isFile() && /\.jar(\.disabled)?$/i.test(f.name)).map((f) => f.name)
  }

  private async all(): Promise<(ModInfo & { ids: string[] })[]> {
    const list = await Promise.all(
      (await this.files()).map(async (file) => {
        const { facts, size } = await this.facts(file)
        const wrong = this.wrong(facts)
        return {
          file, name: titleOf(facts, file), version: facts.version, on: isOn(file), size, ids: facts.ids,
          clientOnly: facts.clientOnly, madeFor: wrong ? facts.kinds.map((k) => KIND_NAMES[k]).join(' or ') : null,
        }
      }),
    )
    return list.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }))
  }

  /** With the IDs that logs use */
  known() {
    return this.all()
  }

  async list(): Promise<ModInfo[]> {
    return (await this.all()).map(({ ids: _, ...m }) => m)
  }

  /** Every mod ID the game will load, also from inside other mods */
  async loadedIds(): Promise<Set<string>> {
    const on = (await this.all()).filter((m) => m.on)
    const inner = await Promise.all(on.map((m) => innerFacts(path.join(this.dir, m.file))))
    return new Set([...on.flatMap((m) => m.ids), ...inner.flat().flatMap((f) => f.ids)])
  }

  /** The mods that are on, with what each one needs and brings along */
  async links(): Promise<ModLinks[]> {
    const out: ModLinks[] = []
    for (const m of (await this.all()).filter((x) => x.on && !x.madeFor)) {
      const { facts } = await this.facts(m.file)
      const inner = await innerFacts(path.join(this.dir, m.file))
      out.push({
        file: m.file, name: m.name, version: m.version, clientOnly: facts.clientOnly, clientHint: facts.clientHint,
        gives: [...facts.ids, ...facts.gives, ...inner.flatMap((f) => [...f.ids, ...f.gives])],
        needs: [...facts.needs, ...inner.flatMap((f) => f.needs)],
        blocks: await addsBlocks(path.join(this.dir, m.file), facts.ids),
      })
    }
    return out
  }

  /** The game refuses to start with two copies of one mod, so the others are turned off. Returns their names */
  private async turnOffTwins(file: string, ids: string[]): Promise<string[]> {
    const twins = (await this.all()).filter((m) => m.on && m.file !== file && m.ids.some((id) => ids.includes(id)))
    for (const t of twins) await this.move(t.file, `${t.file}${OFF}`)
    return twins.map((t) => (t.version ? `${t.name} ${t.version}` : t.name))
  }

  private async move(from: string, to: string) {
    if (existsSync(path.join(this.dir, to))) throw new UserError(`There is already a file named ${to}. Move one of them away first.`, 409)
    this.guard()
    try {
      await rename(path.join(this.dir, from), path.join(this.dir, to))
    } catch {
      throw new UserError(`${jarName(from)} is in use by another program. Close it and try again.`, 409)
    }
  }

  async add(name: string, body: Readable, limit = MAX_MOD_BYTES): Promise<ModAdded> {
    checkName(name)
    this.guard()
    const same = (await this.files()).find((f) => jarName(f).toLowerCase() === name.toLowerCase())
    if (same) throw new UserError(isOn(same) ? `${name} is already here.` : `${name} is already here, but turned off. Turn it on in the list.`, 409)

    const temp = path.join(await this.folder(), `.${randomUUID()}.part`)
    try {
      await saveUpload(body, temp, limit)
      return await this.take(name, temp)
    } catch (e) {
      await rm(temp, { force: true })
      throw e
    }
  }

  async folder(): Promise<string> {
    await mkdir(this.dir, { recursive: true })
    return this.dir
  }
  pathOf(file: string): string {
    return path.join(this.dir, file)
  }

  /** Puts a file that is already in the folder, under a temporary name, in its place. Removes it when it does not fit */
  async take(name: string, temp: string): Promise<ModAdded> {
    checkName(name)
    this.guard()
    try {
      const facts = await inspectJar(temp).catch(() => {
        throw new UserError(`${name} is damaged or is not a real .jar. Download it again.`)
      })
      if (this.wrong(facts)) {
        const made = facts.kinds.map((k) => KIND_NAMES[k]).join(' or ')
        throw new UserError(`${titleOf(facts, name)} is made for ${made}, not ${KIND_NAMES[this.place.kind]}. Look for a ${KIND_NAMES[this.place.kind]} version.`)
      }
      await this.before()
      const turnedOff = await this.turnOffTwins(name, facts.ids)
      await this.move(path.basename(temp), name)
      return { name: titleOf(facts, name), turnedOff, unknown: facts.kinds.length === 0, clientOnly: facts.clientOnly }
    } catch (e) {
      await rm(temp, { force: true })
      throw e
    }
  }

  async set(file: string, on: boolean): Promise<{ turnedOff: string[] }> {
    this.guard()
    // Matched against the folder's own list, so a made-up name can never reach another folder
    if (!(await this.files()).includes(file)) throw new UserError('That file is no longer there. Reload the page.', 404)
    if (isOn(file) === on) return { turnedOff: [] }
    await this.before()
    if (!on) {
      await this.move(file, `${file}${OFF}`)
      return { turnedOff: [] }
    }
    const { facts } = await this.facts(file)
    const turnedOff = await this.turnOffTwins(file, facts.ids)
    await this.move(file, jarName(file))
    return { turnedOff }
  }

  /** What to say before a mod is deleted */
  async leaving(file: string): Promise<ModLeaving> {
    const all = await this.links()
    const mod = all.find((m) => m.file === file)
    if (!mod) return { neededBy: [], blocks: false }
    const stays = all.filter((m) => m !== mod)
    const have = new Set(stays.flatMap((m) => m.gives))
    const lost = mod.gives.filter((id) => !have.has(id))
    return { neededBy: stays.filter((m) => m.needs.some((id) => lost.includes(id))).map((m) => m.name), blocks: mod.blocks }
  }

  /** Deletes the file. The backup made before the first change after playing may still hold it */
  async remove(file: string) {
    this.guard()
    if (!(await this.files()).includes(file)) throw new UserError('That file is no longer there. Reload the page.', 404)
    await this.before()
    this.guard()
    try {
      await rm(path.join(this.dir, file))
    } catch {
      throw new UserError(`${jarName(file)} is in use by another program. Close it and try again.`, 409)
    }
    this.cache.delete(jarName(file))
  }
}
