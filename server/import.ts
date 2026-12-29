import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { FolderList, FoundServer } from '../shared/types.ts'
import { UserError } from './errors.ts'
import { checkRoot } from './files.ts'
import { inspectPack, lookInFolder } from './packs.ts'
import { readZipTexts } from './zip.ts'

const looksLikeServer = (names: string[]) => names.includes('server.properties') || (names.includes('eula.txt') && names.some((n) => n.endsWith('.jar')))

/** Folders to walk through while looking for a server. An empty path lists the drives */
export async function listFolders(at: string): Promise<FolderList> {
  if (!at) {
    if (process.platform !== 'win32') return listFolders('/')
    const drives = [...'CDEFGHIJKLMNOPQRSTUVWXYZAB'].map((d) => `${d}:\\`).filter((d) => existsSync(d))
    return { folder: '', parent: null, folders: drives.map((d) => ({ name: d, path: d, server: false })) }
  }
  const folder = path.normalize(at)
  if (!path.isAbsolute(folder)) throw new UserError('Use a full path, such as D:\\minecraft.')
  const items = await readdir(folder, { withFileTypes: true }).catch(() => {
    throw new UserError('This folder cannot be opened.', 404)
  })
  const folders = await Promise.all(
    items
      .filter((e) => e.isDirectory() && !/^[.$]/.test(e.name) && e.name !== 'System Volume Information')
      .slice(0, 500)
      .map(async (e) => {
        const full = path.join(folder, e.name)
        return { name: e.name, path: full, server: looksLikeServer(await readdir(full).catch(() => [])) }
      }),
  )
  const up = path.dirname(folder)
  return { folder, parent: up === folder ? '' : up, folders: folders.sort((a, b) => Number(b.server) - Number(a.server) || a.name.localeCompare(b.name)) }
}

/** Finds out what an existing server folder runs, and which file starts it */
export async function inspectServer(at: string): Promise<FoundServer & { jar: string }> {
  const folder = checkRoot(at)
  const names = await readdir(folder).catch(() => {
    throw new UserError('This folder cannot be opened.', 404)
  })
  if (!looksLikeServer(names)) throw new UserError('This is not a server folder. Pick the one that holds server.properties.')
  const eula = /^\s*eula\s*=\s*true/im.test(await readFile(path.join(folder, 'eula.txt'), 'utf8').catch(() => ''))
  const base = { folder, name: path.basename(folder), eula, mods: (await readdir(path.join(folder, 'mods')).catch(() => [])).filter((f) => f.endsWith('.jar')).length }
  const options = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt'

  // Its folder also holds a whole mod loader, so this has to be looked for first
  const arc = names.map((n) => /^arclight-(neoforge|forge|fabric)-(\d+(?:\.\d+)+)-([\d.]+).*\.jar$/i.exec(n)).find((m) => m)
  if (arc) return { ...base, type: 'arclight', version: arc[2]!, build: `${arc[1]!.toLowerCase()}-${arc[3]}`, jar: arc[0] }
  if (names.some((n) => /^arclight.*\.(jar|conf)$/i.test(n))) throw new UserError('This is an Arclight server, but its start file has another name. Give the .jar the name it had on Arclight’s release page, such as arclight-neoforge-1.21.1-1.0.1.jar.')

  const pack = await inspectPack(await lookInFolder(folder)).catch(() => null)
  if (pack?.type === 'forge' || pack?.type === 'neoforge') {
    const lib = pack.type === 'forge' ? `libraries/net/minecraftforge/forge/${pack.version}-${pack.build}` : `libraries/net/neoforged/neoforge/${pack.build}`
    const jar = `${lib}/${options}`
    if (!existsSync(path.join(folder, jar))) throw new UserError('This folder has mods but the loader is not installed in it. Zip it and drop it on the New server page as a Server Pack instead.')
    return { ...base, type: pack.type, version: pack.version!, build: pack.build, jar }
  }

  const jars = names.filter((n) => /\.jar$/i.test(n) && !/installer/i.test(n))
  const order = (n: string) => (/fabric-server/i.test(n) ? 0 : /paper|purpur|folia/i.test(n) ? 1 : 2)
  for (const jar of jars.sort((a, b) => order(a) - order(b))) {
    const texts = await readZipTexts(path.join(folder, jar), ['META-INF/MANIFEST.MF', 'version.json', 'install.properties']).catch(() => new Map<string, string>())
    const main = /^Main-Class:\s*(\S+)/m.exec(texts.get('META-INF/MANIFEST.MF') ?? '')?.[1] ?? ''
    const id = /"id"\s*:\s*"([^"]+)"/.exec(texts.get('version.json') ?? '')?.[1]?.split(/[ /]/)[0]
    if (/fabricmc/.test(main)) {
      const props = texts.get('install.properties') ?? ''
      const vanilla = await readZipTexts(path.join(folder, 'server.jar'), ['version.json']).catch(() => new Map<string, string>())
      const version = /^game-version=(.+)$/m.exec(props)?.[1]?.trim() ?? /"id"\s*:\s*"([^"]+)"/.exec(vanilla.get('version.json') ?? '')?.[1] ?? /-mc\.([\d.]+)-loader/.exec(jar)?.[1]
      if (version) return { ...base, type: 'fabric', version, build: /^fabric-loader-version=(.+)$/m.exec(props)?.[1]?.trim() ?? null, jar }
    }
    if (/paperclip/i.test(main) && id) return { ...base, type: 'paper', version: id, build: null, jar }
    if (/^net\.minecraft\./.test(main) && id && !jars.some((j) => /fabric/i.test(j))) return { ...base, type: 'vanilla', version: id, build: null, jar }
  }
  throw new UserError('The panel could not tell what this server runs. It knows Vanilla, Paper, Fabric, Forge, NeoForge and Arclight.')
}
