import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { download, getJson } from './download.ts'
import { UserError } from './errors.ts'
import type { Urls } from './sources.ts'

const run = promisify(execFile)
const WINDOWS = process.platform === 'win32'
const EXE = WINDOWS ? 'java.exe' : 'java'

interface Asset {
  binary: { package: { link: string; checksum: string; name: string } }
}

/** Keeps its own copy of each Java version, away from any Java already on the computer */
export class JavaStore {
  private dir: string
  private urls: Urls
  private busy = new Map<number, Promise<string>>()

  constructor(dataDir: string, urls: Urls) {
    this.dir = path.join(dataDir, 'java')
    this.urls = urls
  }

  find(major: number): string | null {
    const home = path.join(this.dir, String(major))
    if (!existsSync(home)) return null
    const places = [home, ...readdirSync(home).map((d) => path.join(home, d)), ...readdirSync(home).map((d) => path.join(home, d, 'Contents', 'Home'))]
    return places.map((p) => path.join(p, 'bin', EXE)).find((p) => existsSync(p)) ?? null
  }

  /** Returns the path to java, downloading it first if needed. Two servers asking at once share one download */
  async ensure(major: number, onProgress: (fraction: number) => void = () => {}): Promise<string> {
    const have = this.find(major)
    if (have) return have
    const going = this.busy.get(major)
    if (going) return going
    const job = this.install(major, onProgress).finally(() => this.busy.delete(major))
    this.busy.set(major, job)
    return job
  }

  private async asset(major: number) {
    const os = WINDOWS ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux'
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x64'
    for (const image of ['jre', 'jdk']) {
      const found = await getJson<Asset[]>(
        `${this.urls.adoptium}/v3/assets/latest/${major}/hotspot?architecture=${arch}&image_type=${image}&os=${os}&vendor=eclipse`,
      )
      if (found[0]) return found[0].binary.package
    }
    throw new UserError(`No Java ${major} was found for this computer.`, 502)
  }

  private async install(major: number, onProgress: (fraction: number) => void): Promise<string> {
    const pkg = await this.asset(major)
    const file = path.join(this.dir, `java-${major}${pkg.name.endsWith('.zip') ? '.zip' : '.tar.gz'}`)
    const temp = path.join(this.dir, `${major}.unpacking`)
    try {
      await download({ url: pkg.link, hash: { algo: 'sha256', value: pkg.checksum } }, file, onProgress)
      await rm(temp, { recursive: true, force: true })
      await mkdir(temp, { recursive: true })
      // Windows 10 and later ship a tar that also opens .zip. Name it in full so another tar on the PATH is not used
      const tar = WINDOWS ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
      await run(tar, ['-xf', file, '-C', temp])
      await rm(path.join(this.dir, String(major)), { recursive: true, force: true })
      await rename(temp, path.join(this.dir, String(major)))
    } catch (e) {
      if (e instanceof UserError) throw e
      throw new UserError(`Java ${major} could not be unpacked: ${(e as Error).message}`)
    } finally {
      await rm(file, { force: true })
      await rm(temp, { recursive: true, force: true })
    }
    const java = this.find(major)
    if (!java) throw new UserError(`Java ${major} was downloaded but java could not be found in it.`)
    return java
  }
}
