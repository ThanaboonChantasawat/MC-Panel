import { rm } from 'node:fs/promises'
import path from 'node:path'
import { loaderOf, type FriendMod, type Unneeded, type UnneededMod } from '../shared/types.ts'
import type { Step } from './backups.ts'
import type { ServerRow } from './db.ts'
import { UserError } from './errors.ts'
import { loadersOf, starterList, type Modrinth, type ModVersion } from './modrinth.ts'
import { inspectJar, type ModLinks, type Mods } from './mods.ts'

const LOADERS = { forge: 'Forge', neoforge: 'NeoForge', fabric: 'Fabric', paper: 'Paper', vanilla: 'Vanilla' }
const nameOf = (row: ServerRow) => LOADERS[loaderOf(row)]

/** Modrinth project IDs of the jars that are on, and the file of each */
export async function projectsHere(modrinth: Modrinth, mods: Mods): Promise<Map<string, { file: string; version: ModVersion }>> {
  const on = (await mods.list()).filter((m) => m.on)
  const found = await modrinth.identify(on.map((m) => mods.pathOf(m.file)))
  return new Map([...found].map(([full, version]) => [version.project_id, { file: path.basename(full), version }]))
}

/** Adds something from Modrinth with everything it needs. Nothing is added when one of the parts cannot be had */
export async function installMod(modrinth: Modrinth, row: ServerRow, mods: Mods, id: string, step: Step['step'], plugin = false): Promise<{ added: string[]; files: string[]; notes: string[] }> {
  const loaders = loadersOf(row, plugin ? 'plugin' : 'mod')
  const what = `${plugin && row.type === 'arclight' ? 'Arclight' : nameOf(row)} ${row.version}`
  step('Looking it up on Modrinth')
  const first = await modrinth.best(id, loaders, row.version)
  if (!first) throw new UserError(`${(await modrinth.project(id)).title} has no build for ${what}.`, 409)
  const here = await projectsHere(modrinth, mods)
  if (here.has(first.project_id)) throw new UserError(`${(await modrinth.project(id)).title} is already here.`, 409)

  const plan = new Map<string, ModVersion>([[first.project_id, first]])
  for (const v of plan.values()) {
    for (const d of v.dependencies) {
      if (d.dependency_type === 'incompatible' && d.project_id && (here.has(d.project_id) || plan.has(d.project_id))) {
        const [a, b] = await modrinth.projects([v.project_id, d.project_id])
        throw new UserError(`${a?.title ?? 'This mod'} and ${b?.title ?? 'another mod here'} do not work together. Turn one of them off first.`, 409)
      }
      if (d.dependency_type !== 'required') continue
      const exact = d.version_id ? await modrinth.version(d.version_id).catch(() => null) : null
      const project = d.project_id ?? exact?.project_id
      if (!project || here.has(project) || plan.has(project)) continue
      const fits = exact?.game_versions.includes(row.version) && exact.loaders.some((l) => loaders.includes(l))
      const need = fits ? exact! : await modrinth.best(project, loaders, row.version)
      if (!need) throw new UserError(`It also needs ${(await modrinth.project(project)).title}, which has no build for ${what}. Nothing was added.`, 409)
      plan.set(project, need)
      if (plan.size > 60) throw new UserError('This needs too many other mods to add by itself.')
    }
  }

  const titles = new Map((await modrinth.projects([...plan.keys()])).map((p) => [p.id, p.title]))
  const got: { file: string; name: string; title: string; first: boolean }[] = []
  const notes: string[] = []
  const added: string[] = []
  const files: string[] = []
  try {
    for (const [i, v] of [...plan.values()].entries()) {
      const title = titles.get(v.project_id) ?? v.name
      got.push({ ...(await modrinth.fetch(v, await mods.folder(), (f) => step(`Downloading ${title}`, (i + f) / plan.size))), title, first: v === first })
    }
    step('Adding the files')
    // What others need goes first, so a stop halfway never leaves a mod without its parts
    for (const g of got.toReversed()) {
      const { ids } = await inspectJar(g.file)
      const have = await mods.loadedIds()
      if (!g.first && ids.some((x) => have.has(x))) continue
      const r = await mods.take(g.name, g.file)
      if (r.turnedOff.length) notes.push(`${r.turnedOff.join(', ')} was turned off, because it is the same thing in another version.`)
      added.push(g.title)
      files.push(g.name)
    }
  } finally {
    await Promise.all(got.map((g) => rm(g.file, { force: true }).catch(() => {})))
  }
  return { added: added.reverse(), files, notes }
}

/** For each mod that is to go and is still needed: the name of a mod that stays and needs it */
export function stillNeeded(all: ModLinks[], leaving: Set<string>): Map<string, string> {
  const held = new Map<string, string>()
  const gone = new Set(leaving)
  // A mod that is held back stays, so what it needs has to stay too
  for (let again = true; again; ) {
    again = false
    const stays = all.filter((m) => !gone.has(m.file))
    const have = new Set(stays.flatMap((m) => m.gives))
    for (const m of all.filter((x) => gone.has(x.file))) {
      const by = stays.find((s) => s.needs.some((id) => !have.has(id) && m.gives.includes(id)))
      if (!by) continue
      held.set(m.file, by.name)
      gone.delete(m.file)
      again = true
    }
  }
  return held
}

const label = (m: { name: string; version: string | null }) => (m.version ? `${m.name} ${m.version}` : m.name)

/** Finds mods the server can do without, from what the files and Modrinth say. Nothing is changed */
export async function unneededMods(modrinth: Modrinth, row: ServerRow, mods: Mods): Promise<Unneeded> {
  const all = await mods.links()
  const about = new Map<string, { slug: string; client: string; server: string }>()
  let offline = false
  try {
    const here = await projectsHere(modrinth, mods)
    for (const p of await modrinth.projects([...here.keys()])) about.set(here.get(p.id)!.file, { slug: p.slug, client: p.client_side, server: p.server_side })
  } catch {
    offline = true
  }
  const starters = new Set((await starterList(row.type)).map((s) => s.slug))
  const found: UnneededMod[] = []
  const unknown: string[] = []
  for (const m of all) {
    const a = about.get(m.file)
    const client = m.clientOnly || a?.server === 'unsupported'
    // A mod that helps both sides is there for a reason. Only ones made for players first are worth a question
    const maybe = a ? a.server === 'optional' && a.client === 'required' : m.clientHint
    if (a && starters.has(a.slug)) continue
    if (client || maybe) {
      const why = client ? (m.clientOnly ? 'The mod itself says it is only for the players’ own game' : 'Modrinth says it does nothing on a server')
        : a ? 'The server runs without it, but it may do something extra there' : 'It looks made for the players’ own game, but that is not certain'
      found.push({ file: m.file, name: label(m), kind: client ? 'client' : 'maybe', ticked: client && !m.blocks, why: m.blocks ? `${why}. It seems to add blocks, which would vanish from the world` : why })
    } else if (!a || a.server === 'unknown') unknown.push(label(m))
  }
  // Each doubtful one is looked at alone, as if only the sure ones leave with it
  const sure = found.filter((f) => f.kind === 'client').map((f) => f.file)
  const held = new Map<string, string>()
  for (const f of found) {
    const by = stillNeeded(all, new Set([...sure, f.file])).get(f.file)
    if (by) held.set(f.file, by)
  }
  return {
    mods: found.filter((f) => !held.has(f.file)).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'client' ? -1 : 1)),
    kept: found.filter((f) => held.has(f.file)).map((f) => ({ name: f.name, by: held.get(f.file)! })),
    unknown, offline,
  }
}

/** Which mods friends need in their own game, and why the panel thinks so */
export async function friendMods(modrinth: Modrinth, row: ServerRow, mods: Mods): Promise<FriendMod[]> {
  const list = (await mods.list()).filter((m) => m.on && !m.madeFor)
  const known = new Map<string, string>()
  const sides = new Map<string, string>()
  const slugs = new Map<string, string>()
  let offline = false
  try {
    const here = await projectsHere(modrinth, mods)
    for (const [project, { file }] of here) known.set(file, project)
    for (const p of await modrinth.projects([...here.keys()])) {
      sides.set(p.id, p.client_side)
      slugs.set(p.id, p.slug)
    }
  } catch {
    offline = true
  }
  const starters = new Set((await starterList(row.type)).filter((s) => !s.friends).map((s) => s.slug))
  return list.map((m) => {
    const project = known.get(m.file) ?? ''
    const side = sides.get(project)
    const [include, why] =
      side === 'unsupported' ? [false, 'Only does something on the server']
      : side && starters.has(slugs.get(project) ?? '') ? [false, 'Helps the server, friends can do without']
      : side === 'optional' ? [true, 'Might work without it, but keep it to be safe']
      : side === 'required' ? [true, 'Friends need it']
      : [true, offline ? 'Modrinth could not be reached, so this is not checked' : 'Not on Modrinth, so this is not checked']
    return { file: m.file, name: m.version ? `${m.name} ${m.version}` : m.name, include, why }
  })
}

export const friendsReadme = (row: ServerRow, count: number) =>
  [
    `Mods for playing on ${row.name}`,
    '',
    `1. Install ${nameOf(row)}${row.build && row.type !== 'arclight' ? ` ${row.build}` : ''} for Minecraft ${row.version}.`,
    loaderOf(row) === 'forge' ? '   Get it from https://files.minecraftforge.net' : loaderOf(row) === 'neoforge' ? '   Get it from https://neoforged.net' : '   Get it from https://fabricmc.net/use',
    '2. Start the game once with it, then close the game.',
    '3. Press Windows + R, type %appdata%\\.minecraft and press Enter.',
    `4. Copy the ${count} files from the "mods" folder of this zip into the "mods" folder there.`,
    '   If mods from another server are in there, move those away first.',
    `5. Start the game with ${nameOf(row)} and join.`,
    '',
  ].join('\r\n')
