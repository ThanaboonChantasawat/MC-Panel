import { UserError } from './errors.ts'
import { asList, asMap, asText, readNbt } from './nbt.ts'
import { listZip, readZipFiles } from './zip.ts'

export interface LevelFacts {
  name: string | null
  /** The Minecraft version it was last opened with */
  version: string | null
  /** Mods it was last opened with. Only Forge and NeoForge write this down */
  mods: string[]
}

export function readLevel(file: Buffer): LevelFacts {
  const root = readNbt(file)
  const data = asMap(root.Data)
  const fml = asMap(root.fml ?? data.fml ?? root.FML)
  const mods = asList(fml.LoadingModList ?? fml.ModList).map((m) => asText(asMap(m).ModId)).filter((m): m is string => !!m)
  return { name: asText(data.LevelName), version: asText(asMap(data.Version).Name), mods: mods.filter((m) => !['minecraft', 'forge', 'neoforge', 'mcp', 'FML'].includes(m)) }
}

const OWN = /(^|\/)level\.dat$/
/** Finds the world inside a zip, however deep it was packed */
export async function inspectWorld(file: string): Promise<LevelFacts & { root: string; parts: boolean }> {
  const names = await listZip(file).then(
    (l) => l.map((i) => i.name),
    (e) => {
      throw e instanceof UserError ? e : new UserError('This file is damaged or is not a real .zip. Pack the world folder again.')
    },
  )
  // Paper gives the Nether and the End a level.dat of their own
  const found = names.filter((n) => OWN.test(n) && !/_(nether|the_end)\/level\.dat$/.test(n)).sort((a, b) => a.split('/').length - b.split('/').length)
  if (!found.length) throw new UserError('There is no world in this zip. Pack the folder that holds level.dat, which is inside the game’s saves folder.')
  const depth = found[0]!.split('/').length
  if (found.filter((n) => n.split('/').length === depth).length > 1) throw new UserError('This zip holds more than one world. Pack only the folder of the one you want.')
  const root = found[0]!.slice(0, -'level.dat'.length)
  const level = (await readZipFiles(file, (n) => n === found[0], 32 * 1024 ** 2)).get(found[0]!)
  try {
    const parts = !!root && names.some((n) => n.startsWith(`${root.slice(0, -1)}_nether/`) || n.startsWith(`${root.slice(0, -1)}_the_end/`))
    return { ...readLevel(level!), root, parts }
  } catch {
    throw new UserError('The level.dat of this world is damaged, so it cannot be used.')
  }
}

/**
 * Says where a file of an incoming world goes. Paper before 26.1 has three folders, everything else keeps the Nether and
 * the End inside the world, and Paper splits a one-folder world by itself on the first start
 */
export function worldTarget(root: string, level: string, paper: boolean, name: string): string | null {
  if (/(^|\/)session\.lock$/.test(name)) return null
  if (name.startsWith(root)) return name.length > root.length ? `${level}/${name.slice(root.length)}` : null
  const base = root.slice(0, -1)
  for (const [part, dim] of [['_nether', 'DIM-1'], ['_the_end', 'DIM1']] as const) {
    const from = `${base}${part}/`
    if (!base || !name.startsWith(from)) continue
    const rest = name.slice(from.length)
    if (!rest) return null
    if (paper) return `${level}${part}/${rest}`
    return rest.startsWith(`${dim}/`) ? `${level}/${rest}` : null
  }
  return null
}
