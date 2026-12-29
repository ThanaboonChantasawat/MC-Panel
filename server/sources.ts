import type { ServerType } from '../shared/types.ts'
import { getJson, type FileSource } from './download.ts'
import { UserError } from './errors.ts'

/** Base addresses, replaceable so tests can run without the internet */
export interface Urls {
  mojang: string
  paper: string
  fabric: string
  adoptium: string
}
export const REAL_URLS: Urls = {
  mojang: 'https://piston-meta.mojang.com',
  paper: 'https://fill.papermc.io',
  fabric: 'https://meta.fabricmc.net',
  adoptium: 'https://api.adoptium.net',
}

export interface Resolved extends FileSource {
  jar: string
  java: number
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

  /** Released versions the panel can install, newest first */
  versions(type: ServerType): Promise<string[]> {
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

  async resolve(type: ServerType, version: string): Promise<Resolved> {
    if (!(await this.versions(type)).includes(version)) throw new UserError(`Minecraft ${version} is not available for this type.`)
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

    const [loaders, installers] = await Promise.all([
      getJson<{ loader: { version: string; stable: boolean } }[]>(`${this.urls.fabric}/v2/versions/loader/${version}`),
      getJson<{ version: string; stable: boolean }[]>(`${this.urls.fabric}/v2/versions/installer`),
    ])
    const loader = (loaders.find((l) => l.loader.stable) ?? loaders[0])?.loader.version
    const installer = (installers.find((i) => i.stable) ?? installers[0])?.version
    if (!loader || !installer) throw new UserError(`Fabric is not ready for ${version} yet. Pick an older version.`)
    // Fabric publishes no hash for this file, because it is built on request
    return { url: `${this.urls.fabric}/v2/versions/loader/${version}/${loader}/${installer}/server/jar`, jar: 'fabric-server-launch.jar', java }
  }
}
