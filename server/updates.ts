import { mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { ModUpdate } from '../shared/types.ts'
import { ASIDE, type Step } from './backups.ts'
import type { ServerRow } from './db.ts'
import { UserError } from './errors.ts'
import { loadersOf, type Modrinth, type ModVersion } from './modrinth.ts'
import type { Mods } from './mods.ts'

/** Newer finished builds of the mods that are on. Mods that Modrinth does not know are only counted */
export async function findUpdates(modrinth: Modrinth, row: ServerRow, mods: Mods): Promise<{ updates: ModUpdate[]; unknown: number }> {
  const on = (await mods.list()).filter((m) => m.on)
  const loaders = loadersOf(row.type, row.version)
  if (!on.length || !loaders.length) return { updates: [], unknown: 0 }
  const paths = on.map((m) => mods.pathOf(m.file))
  const here = await modrinth.identify(paths)
  const newest = await modrinth.newest([...here.values()].map((v) => sha1Of(v)), loaders, row.version)
  const updates: ModUpdate[] = []
  for (const [full, now] of here) {
    let next = newest.get(sha1Of(now)) ?? null
    // The newest can be a test build, while a finished one is newer than ours as well
    if (next && next.version_type !== 'release' && now.version_type === 'release') next = await modrinth.best(now.project_id, loaders, row.version)
    if (!next || next.id === now.id || Date.parse(next.date_published ?? '') <= Date.parse(now.date_published ?? '')) continue
    const mod = on.find((m) => mods.pathOf(m.file) === full)!
    updates.push({ file: mod.file, name: mod.name, from: now.version_number, to: next.version_number, version: next.id })
  }
  return { updates: updates.sort((a, b) => a.name.localeCompare(b.name)), unknown: on.length - here.size }
}
const sha1Of = (v: ModVersion) => (v.files.find((f) => f.primary) ?? v.files[0]!).hashes.sha1

/** Everything is downloaded before the first file is changed. Old files are kept in the folder for things set aside */
export async function applyUpdates(modrinth: Modrinth, row: ServerRow, mods: Mods, updates: ModUpdate[], { step }: Step) {
  const here = new Set((await mods.list()).map((m) => m.file))
  const gone = updates.find((u) => !here.has(u.file))
  if (gone) throw new UserError(`${gone.name} was changed in the meantime. Look for updates again.`, 409)
  const got: { file: string; name: string; old: string }[] = []
  try {
    for (const [i, u] of updates.entries()) {
      const v = await modrinth.version(u.version)
      got.push({ ...(await modrinth.fetch(v, await mods.folder(), (f) => step(`Downloading ${u.name}`, (i + f) / updates.length))), old: u.file })
    }
    step('Changing the files')
    const keep = path.join(row.folder, ASIDE, `mods ${new Date().toISOString().replace(/[:.]/g, '-')}`)
    await mkdir(keep, { recursive: true })
    for (const g of got) {
      await rename(mods.pathOf(g.old), path.join(keep, g.old))
      try {
        await mods.take(g.name, g.file)
      } catch (e) {
        await rename(path.join(keep, g.old), mods.pathOf(g.old))
        throw e
      }
    }
  } finally {
    await Promise.all(got.map((g) => rm(g.file, { force: true }).catch(() => {})))
  }
}
