import type { ServerType } from '../shared/types.ts'
import { getJson, getText, type FileSource } from './download.ts'
import { UserError } from './errors.ts'

/** Base addresses, replaceable so tests can run without the internet */
export interface Urls {
  mojang: string
  paper: string
  fabric: string
  /** Lists which Forge build to use for each Minecraft version */
  forge: string
  forgeMaven: string
  neoforge: string
  /** Arclight's releases on GitHub */
  arclight: string
  adoptium: string
  modrinth: string
  discord: string
  /** Turns a player's name into their ID */
  names: string
}
export const REAL_URLS: Urls = {
  mojang: 'https://piston-meta.mojang.com',
  paper: 'https://fill.papermc.io',
  fabric: 'https://meta.fabricmc.net',
  forge: 'https://files.minecraftforge.net',
  forgeMaven: 'https://maven.minecraftforge.net',
  neoforge: 'https://maven.neoforged.net/releases',
  arclight: 'https://api.github.com/repos/IzzelAliz/Arclight',
  adoptium: 'https://api.adoptium.net',
  modrinth: 'https://api.modrinth.com',
  discord: 'https://discord.com',
  names: 'https://api.mojang.com',
}

export interface Resolved extends FileSource {
  /** What Java is given to start: a .jar, or a file of start options made by an installer */
  jar: string
  java: number
  /** The loader build, for the types that have one */
  build?: string
  /** Set when the download is an installer that has to be run first */
  installer?: string
  /** Set when the first start installs the rest. It then stops by itself, because the EULA is not accepted yet */
  setsUp?: boolean
}

interface Manifest {
  versions: { id: string; type: string; url: string }[]
}
interface VersionFile {
  downloads: { server?: { url: string; sha1: string } }
  javaVersion?: { majorVersion: number }
}
interface PaperBuild {
  id: number
  channel: string
  downloads: Record<string, { url: string; checksums?: { sha256?: string } }>
}

/** Arclight is experimental, so only what was started for real is offered. Its Forge build for 1.21.1 does not start at all */
const ARCLIGHT = '1.21.1'

const RELEASE = /^\d+(\.\d+)+$/
/** Older servers have the Log4Shell hole and need special start options, so they are left out for now */
const OLDEST = '1.18.2'

export function compareVersions(a: string, b: string): number {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d) return d
  }
  return 0
}

/** 21.1.200 is for Minecraft 1.21.1. From 26.1 there are four numbers and the first three are the game's */
export function gameOfNeoForge(build: string): string | null {
  const n = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(-beta)?$/.exec(build)
  if (!n) return null
  const [, a, b, c, d] = n
  if (d !== undefined) return c === '0' ? `${a}.${b}` : `${a}.${b}.${c}`
  return Number(a) < 20 || Number(a) > 25 ? null : b === '0' ? `1.${a}` : `1.${a}.${b}`
}

/** Used only if Mojang's own file does not say */
export function guessJava(version: string): number {
  if (compareVersions(version, '26.1') >= 0) return 25
  return compareVersions(version, '1.20.5') >= 0 ? 21 : 17
}

export class Sources {
  readonly urls: Urls
  private cache = new Map<string, { at: number; value: Promise<unknown> }>()

  constructor(urls: Urls = REAL_URLS) {
    this.urls = urls
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key)
    if (hit && Date.now() - hit.at < 600_000) return hit.value as Promise<T>
    const value = load()
    this.cache.set(key, { at: Date.now(), value })
    value.catch(() => this.cache.delete(key))
    return value
  }

  private manifest() {
    return this.cached('mojang', () => getJson<Manifest>(`${this.urls.mojang}/mc/game/version_manifest_v2.json`))
  }

  private forgeBuilds() {
    return this.cached('forge', async () => {
      const { promos } = await getJson<{ promos: Record<string, string> }>(`${this.urls.forge}/net/minecraftforge/forge/promotions_slim.json`)
      return promos
    })
  }

  /** The newest finished NeoForge build for each Minecraft version. The first ones, for 1.20.1, are kept elsewhere and are left out */
  private neoBuilds() {
    return this.cached('neoforge', async () => {
      const xml = await getText(`${this.urls.neoforge}/net/neoforged/neoforge/maven-metadata.xml`)
      const best: Record<string, string> = {}
      for (const [, build] of xml.matchAll(/<version>(\d+(?:\.\d+){2,3})<\/version>/g)) {
        const game = gameOfNeoForge(build!)
        if (game && (!best[game] || compareVersions(build!, best[game]) > 0)) best[game] = build!
      }
      return best
    })
  }

  /** Released versions the panel can install, newest first */
  versions(type: ServerType): Promise<string[]> {
    if (type === 'arclight') return Promise.resolve([ARCLIGHT])
    return this.cached(`versions-${type}`, async () => {
      const released = new Set((await this.manifest()).versions.filter((v) => v.type === 'release').map((v) => v.id))
      let ids = [...released]
      if (type === 'paper') {
        const p = await getJson<{ versions: Record<string, string[]> }>(`${this.urls.paper}/v3/projects/paper`)
        ids = Object.values(p.versions).flat()
      }
      if (type === 'fabric') {
        const f = await getJson<{ version: string; stable: boolean }[]>(`${this.urls.fabric}/v2/versions/game`)
        ids = f.filter((v) => v.stable).map((v) => v.version)
      }
      if (type === 'forge') ids = Object.keys(await this.forgeBuilds()).map((k) => k.replace(/-(recommended|latest)$/, ''))
      if (type === 'neoforge') ids = Object.keys(await this.neoBuilds())
      return [...new Set(ids)]
        .filter((v) => RELEASE.test(v) && released.has(v) && compareVersions(v, OLDEST) >= 0)
        .sort((a, b) => compareVersions(b, a))
    })
  }

  private async mojangFile(version: string): Promise<VersionFile> {
    const entry = (await this.manifest()).versions.find((v) => v.id === version)
    if (!entry) throw new UserError(`Minecraft ${version} was not found.`)
    return getJson<VersionFile>(entry.url)
  }

  /** The Java a Minecraft version wants, and a check that the version exists */
  async javaFor(version: string): Promise<number> {
    if (compareVersions(version, OLDEST) < 0) throw new UserError(`Minecraft ${version} is too old for the panel. It supports ${OLDEST} and later.`)
    return (await this.mojangFile(version)).javaVersion?.majorVersion ?? guessJava(version)
  }

  /** asked: "neoforge" for the newest, or "neoforge-1.0.1" for exactly that one */
  private async arclight(version: string, asked?: string | null): Promise<Resolved> {
    if (version !== ARCLIGHT) throw new UserError(`Arclight is offered for Minecraft ${ARCLIGHT} only.`)
    const [, loader, exact] = /^(neoforge|fabric)(?:-([\d.]+))?$/.exec(asked ?? 'neoforge') ?? []
    if (!loader) throw new UserError('Arclight works with NeoForge or Fabric here.')
    const releases = await this.cached('arclight', () => getJson<{ prerelease: boolean; assets: { name: string; browser_download_url: string; digest?: string | null }[] }[]>(`${this.urls.arclight}/releases?per_page=100`))
    for (const { assets } of releases.filter((r) => !r.prerelease)) {
      for (const a of assets) {
        const m = /^arclight-(\w+)-([\d.]+)-([\d.]+)(?:-\w+)?\.jar$/.exec(a.name)
        if (m?.[1] !== loader || m[2] !== version || (exact && m[3] !== exact)) continue
        const sha256 = /^sha256:([0-9a-f]{64})$/.exec(a.digest ?? '')?.[1]
        return { url: a.browser_download_url, hash: sha256 ? { algo: 'sha256', value: sha256 } : undefined, jar: a.name, java: await this.javaFor(version), build: `${loader}-${m[3]}`, setsUp: true }
      }
    }
    throw new UserError('Arclight has no stable build for this on its release page.')
  }

  /** asked: the exact loader build, when a Server Pack was made with one */
  async resolve(type: ServerType, version: string, asked?: string | null): Promise<Resolved> {
    if (type === 'arclight') return this.arclight(version, asked)
    if (asked && !/^\d+(\.\d+)+(-beta(\.\d+)?)?$/.test(asked)) throw new UserError('That loader version cannot be used.')
    if (asked && RELEASE.test(version) && compareVersions(version, OLDEST) < 0) throw new UserError(`Minecraft ${version} is too old for the panel. It supports ${OLDEST} and later.`)
    if (!asked && !(await this.versions(type)).includes(version)) throw new UserError(`Minecraft ${version} is not available for this type.`)
    const file = await this.mojangFile(version)
    const java = file.javaVersion?.majorVersion ?? guessJava(version)

    if (type === 'vanilla') {
      const s = file.downloads.server
      if (!s) throw new UserError(`Mojang has no server file for Minecraft ${version}.`)
      return { url: s.url, hash: { algo: 'sha1', value: s.sha1 }, jar: 'server.jar', java }
    }

    if (type === 'paper') {
      const builds = await getJson<PaperBuild[]>(`${this.urls.paper}/v3/projects/paper/versions/${version}/builds`)
      const best = builds.filter((b) => b.channel === 'STABLE').sort((a, b) => b.id - a.id)[0]
      const dl = best?.downloads['server:default']
      if (!best || !dl) throw new UserError(`Paper has no stable build for ${version} yet. Pick an older version.`)
      const sha256 = dl.checksums?.sha256
      return { url: dl.url, hash: sha256 ? { algo: 'sha256', value: sha256 } : undefined, jar: `paper-${version}-${best.id}.jar`, java }
    }

    if (type === 'forge') {
      const builds = await this.forgeBuilds()
      const build = asked ?? builds[`${version}-recommended`] ?? builds[`${version}-latest`]
      if (!build) throw new UserError(`Forge is not ready for ${version} yet. Pick an older version.`)
      const id = `${version}-${build}`
      const folder = `net/minecraftforge/forge/${id}`
      const installer = `forge-${id}-installer.jar`
      const url = `${this.urls.forgeMaven}/${folder}/${installer}`
      const sha1 = await getText(`${url}.sha1`)
      const options = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt'
      return { url, hash: { algo: 'sha1', value: sha1 }, installer, jar: `libraries/${folder}/${options}`, java, build }
    }

    if (type === 'neoforge') {
      const build = asked ?? (await this.neoBuilds())[version]
      if (!build || gameOfNeoForge(build) !== version) throw new UserError(`NeoForge is not ready for ${version} yet. Pick an older version.`)
      const folder = `net/neoforged/neoforge/${build}`
      const installer = `neoforge-${build}-installer.jar`
      const url = `${this.urls.neoforge}/${folder}/${installer}`
      const sha256 = await getText(`${url}.sha256`)
      const options = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt'
      return { url, hash: { algo: 'sha256', value: sha256 }, installer, jar: `libraries/${folder}/${options}`, java, build }
    }

    const [loaders, installers] = await Promise.all([
      getJson<{ loader: { version: string; stable: boolean } }[]>(`${this.urls.fabric}/v2/versions/loader/${version}`),
      getJson<{ version: string; stable: boolean }[]>(`${this.urls.fabric}/v2/versions/installer`),
    ])
    const loader = asked ?? (loaders.find((l) => l.loader.stable) ?? loaders[0])?.loader.version
    const installer = (installers.find((i) => i.stable) ?? installers[0])?.version
    if (!loader || !installer) throw new UserError(`Fabric is not ready for ${version} yet. Pick an older version.`)
    // Fabric publishes no hash for this file, because it is built on request
    return { url: `${this.urls.fabric}/v2/versions/loader/${version}/${loader}/${installer}/server/jar`, jar: 'fabric-server-launch.jar', java, build: loader }
  }
}
