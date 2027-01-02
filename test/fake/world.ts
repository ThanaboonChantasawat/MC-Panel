import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

// Everything goes in one folder that is removed when the tests end
const TEMP = mkdtempSync(path.join(os.tmpdir(), 'mc-panel-test-'))
process.on('exit', () => {
  try {
    rmSync(TEMP, { recursive: true, force: true, maxRetries: 5 })
  } catch {}
})
export const tempDir = (name: string) => mkdtempSync(path.join(TEMP, `${name}-`))

const WINDOWS = process.platform === 'win32'

/** The JDK's bin folder. On Windows only a few of its programs are on the PATH, so Java is asked where it lives */
function findJdk(): string | null {
  try {
    const out = spawnSync('java', ['-XshowSettings:properties', '-version'], { encoding: 'utf8' }).stderr
    const home = process.env.JAVA_HOME ?? /java\.home = (.+)/.exec(out)?.[1]?.trim()
    const bin = home && path.join(home, 'bin')
    return bin && existsSync(path.join(bin, WINDOWS ? 'jlink.exe' : 'jlink')) ? bin : null
  } catch {
    return null
  }
}
const JDK = findJdk()
export const canRun = JDK !== null
const jdk = (tool: string, args: string[]) => execFileSync(path.join(JDK!, tool), args, { stdio: 'pipe' })

export interface FakeWeb {
  url: string
  /** Paths asked for, in order */
  hits: string[]
  /** What was sent to Discord */
  posts: { url: string; body: any }[]
  damage: Set<string>
  close: () => void
}

/** Stands in for Mojang, Paper, Fabric, Forge and Adoptium */
/** Makes a .jar holding the given text files */
export function fakeJar(files: Record<string, string | Buffer>, encoding: BufferEncoding = 'utf8'): Buffer {
  const dir = tempDir('jar')
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    writeFileSync(path.join(dir, name), text, encoding)
  }
  const out = path.join(tempDir('jar'), 'out.jar')
  jdk('jar', [...('META-INF/MANIFEST.MF' in files ? ['cfm', out, path.join(dir, 'META-INF/MANIFEST.MF')] : ['cf', out]), '-C', dir, '.'])
  return readFileSync(out)
}

/** A level.dat with a name, a version and a mod list, written the way Forge does */
export function fakeLevel(version: string, mods: string[]): Buffer {
  const text = (s: string) => {
    const b = Buffer.from(s)
    return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b])
  }
  const tag = (type: number, name: string, body: Buffer) => Buffer.concat([Buffer.from([type]), text(name), body])
  const map = (...tags: Buffer[]) => Buffer.concat([...tags, Buffer.from([0])])
  const count = Buffer.alloc(4)
  count.writeInt32BE(mods.length)
  const list = Buffer.concat([Buffer.from([10]), count, ...mods.map((m) => map(tag(8, 'ModId', text(m))))])
  return gzipSync(tag(10, '', map(
    tag(10, 'Data', map(tag(8, 'LevelName', text('Hill โลก')), tag(10, 'Version', map(tag(3, 'Id', Buffer.from([0, 0, 13, 65])), tag(8, 'Name', text(version)))))),
    tag(10, 'fml', map(tag(9, 'LoadingModList', list))),
  )))
}

/** A player file holding one kind of item, in the form used since 1.20.5 */
export function fakePlayer(item: string, count: number): Buffer {
  const text = (s: string) => Buffer.concat([Buffer.from([0, Buffer.byteLength(s)]), Buffer.from(s)])
  const tag = (type: number, name: string, body: Buffer) => Buffer.concat([Buffer.from([type]), text(name), body])
  const one = Buffer.concat([tag(8, 'id', text(item)), tag(3, 'count', Buffer.from([0, 0, 0, count])), tag(1, 'Slot', Buffer.from([0])), Buffer.from([0])])
  return gzipSync(tag(10, '', Buffer.concat([tag(9, 'Inventory', Buffer.concat([Buffer.from([10, 0, 0, 0, 1]), one])), tag(3, 'XpLevel', Buffer.from([0, 0, 0, 7])), Buffer.from([0])])))
}

export async function fakeWeb(): Promise<FakeWeb> {
  const dir = tempDir('web')
  const here = import.meta.dirname
  jdk('javac', ['-d', dir, path.join(here, 'FakeServer.java'), path.join(here, 'FakeInstaller.java')])
  const pack = (name: string, main: string) => {
    const file = path.join(dir, name)
    jdk('jar', ['cfe', file, main, '-C', dir, 'FakeServer.class', '-C', dir, 'FakeInstaller.class'])
    return readFileSync(file)
  }
  const jar = pack('server.jar', 'FakeServer')
  const installer = pack('installer.jar', 'FakeInstaller')

  // A small real Java, packed the way Adoptium does it, so unpacking is tested too
  const pkg = path.join(dir, 'pkg')
  jdk('jlink', ['--add-modules', 'java.base', '--strip-debug', '--no-header-files', '--no-man-pages', '--output', path.join(pkg, 'jdk-21+1-jre')])
  const javaName = WINDOWS ? 'jre.zip' : 'jre.tar.gz'
  const tar = WINDOWS ? path.join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar'
  execFileSync(tar, ['-a', '-cf', path.join(dir, javaName), '-C', pkg, '.'])
  const java = readFileSync(path.join(dir, javaName))

  const hash = (algo: string, b: Buffer) => createHash(algo).update(b).digest('hex')
  const hits: string[] = []
  const posts: FakeWeb['posts'] = []
  const damage = new Set<string>()
  let url = ''
  const json: Record<string, (url: string) => unknown> = {
    '/mc/game/version_manifest_v2.json': () => ({
      versions: ['26.4.1', '26.2', '1.21.11', '1.21.1', '1.20.1', '1.18.2', '1.18.1', '1.12.2']
        .map((id) => ({ id, type: 'release', url: `${url}/v/${id}.json` }))
        .concat([{ id: '26.5-snapshot-1', type: 'snapshot', url: '' }]),
    }),
    '/v3/projects/paper': () => ({ versions: { '26.2': ['26.2', '26.2-rc-1'], '1.21': ['1.21.11', '1.21.1'], '1.12': ['1.12.2'] } }),
    '/v3/projects/paper/versions/26.2/builds': () => [{ id: 9, channel: 'ALPHA', downloads: {} }],
    '/v3/projects/paper/versions/1.21.1/builds': () => [
      { id: 134, channel: 'BETA', downloads: { 'server:default': { url: `${url}/wrong.jar`, checksums: { sha256: 'no' } } } },
      { id: 133, channel: 'STABLE', downloads: { 'server:default': { url: `${url}/paper.jar`, checksums: { sha256: hash('sha256', jar) } } } },
      { id: 99, channel: 'STABLE', downloads: { 'server:default': { url: `${url}/old.jar`, checksums: { sha256: 'no' } } } },
    ],
    '/v2/versions/game': () => [{ version: '26.5-snapshot-1', stable: false }, { version: '26.4.1', stable: true }, { version: '1.21.1', stable: true }],
    '/v2/versions/loader/1.21.1': () => [{ loader: { version: '0.20.0-beta', stable: false } }, { loader: { version: '0.19.5', stable: true } }],
    '/v2/versions/installer': () => [{ version: '2.0.1', stable: true }, { version: '2.0.0', stable: false }],
    '/net/minecraftforge/forge/promotions_slim.json': () => ({
      promos: { '1.12.2-latest': '14.23.5.2860', '1.18.2-recommended': '40.3.0', '1.21.1-latest': '52.1.9', '1.21.1-recommended': '52.1.0', '1.21.11-latest': '61.2.6' },
    }),
    '/v3/assets/latest/21/hotspot': () => [{ binary: { package: { link: `${url}/java-package`, name: javaName, checksum: hash('sha256', java) } } }],
  }
  json['/arclight/releases'] = () => [
    { prerelease: true, assets: [{ name: 'arclight-neoforge-1.21.1-2.0.0.jar', browser_download_url: `${url}/wrong.jar` }] },
    { prerelease: false, assets: ['forge', 'fabric', 'neoforge'].map((l) => ({ name: `arclight-${l}-1.21.1-1.0.1-8ec9529.jar`, browser_download_url: `${url}/vanilla.jar`, digest: `sha256:${hash('sha256', jar)}` })) },
  ]
  const forge = (id: string) => `/net/minecraftforge/forge/${id}/forge-${id}-installer.jar`
  const files: Record<string, Buffer> = {
    '/vanilla.jar': jar, '/paper.jar': jar, '/java-package': java,
    '/v2/versions/loader/1.21.1/0.19.5/2.0.1/server/jar': jar,
  }
  for (const v of ['21.1.200', '21.1.95']) {
    const f = `/net/neoforged/neoforge/${v}/neoforge-${v}-installer.jar`
    files[f] = installer
    files[`${f}.sha256`] = Buffer.from(hash('sha256', installer))
  }
  files['/net/neoforged/neoforge/maven-metadata.xml'] = Buffer.from(['20.2.3-beta', '21.1.9', '21.1.200', '21.1.95', '26.2.0.4', '26.2.0.11-beta'].map((v) => `<version>${v}</version>`).join('\n'))
  for (const id of ['1.20.1-47.2.0', '1.21.1-52.1.0', '1.18.2-40.3.0', '1.21.11-61.2.6']) {
    files[forge(id)] = installer
    files[`${forge(id)}.sha1`] = Buffer.from(hash('sha1', installer))
  }
  // A tiny Modrinth. The starter mods here are Chunky, and spark which has no build
  const dep = (project_id: string, dependency_type = 'required') => ({ project_id, version_id: null, dependency_type })
  const projects: Record<string, { client: string; server?: string; toml?: string; more?: Record<string, string>; deps?: object[]; none?: boolean; broken?: boolean }> = {
    chunky: { client: 'optional' }, 'ferrite-core': { client: 'optional', broken: true }, spark: { client: 'optional', none: true },
    waystones: { client: 'required', deps: [dep('balm')] }, balm: { client: 'required' }, needsspark: { client: 'required', deps: [dep('balm'), dep('spark')] },
    hates: { client: 'required', deps: [dep('balm', 'incompatible')] }, serveronly: { client: 'unsupported' },
    // Made for players: a lib that only the minimap needs, one that a normal mod needs, one with blocks, and one that also does something on a server
    minimap: { client: 'required', server: 'unsupported', toml: '[[dependencies.minimap]]\nmodId="maplib"\nmandatory=true\nside="BOTH"\n' },
    maplib: { client: 'required', server: 'unsupported' },
    shader: { client: 'required', server: 'unsupported' },
    lamps: { client: 'required', server: 'unsupported', more: { 'assets/lamps/blockstates/lamp.json': '{}' } },
    recipes: { client: 'required', server: 'optional' },
    needsshader: { client: 'required', toml: '[[dependencies.needsshader]]\nmodId="shader"\nmandatory=true\nside="BOTH"\n[[dependencies.needsshader]]\nmodId="minimap"\nmandatory=false\nside="BOTH"\n' },
  }
  const modJars = Object.fromEntries(Object.keys(projects).map((id) => [id, fakeJar({ 'META-INF/mods.toml': `[[mods]]\nmodId="${id.replace('-', '')}"\nversion="1.0"\ndisplayName="${id}"\n${projects[id]!.toml ?? ''}`, ...projects[id]!.more })]))
  const project = (id: string) => ({ id, project_id: id, slug: id, title: id[0]!.toUpperCase() + id.slice(1), description: `About ${id}`, downloads: 1234, client_side: projects[id]!.client, server_side: projects[id]!.server ?? 'required' })
  const version = (id: string) => ({
    id: `v-${id}`, project_id: id, name: id, version_number: '1.0', version_type: 'release', date_published: '2026-01-01T00:00:00Z', game_versions: ['1.21.1'], loaders: ['forge'], dependencies: projects[id]!.deps ?? [],
    files: [{ url: `${url}/files/${id}.jar`, filename: `${id}-1.0.jar`, primary: true, size: 1, hashes: { sha1: hash('sha1', modJars[id]!), sha512: hash('sha512', modJars[id]!) } }],
  })
  for (const id of Object.keys(projects)) {
    json[`/v2/project/${id}`] = () => project(id)
    json[`/v2/project/${id}/version`] = () => (projects[id]!.none ? [] : [{ ...version(id), id: 'beta', version_type: 'beta' }, version(id)])
    files[`/files/${id}.jar`] = modJars[id]!
    if (projects[id]!.broken) damage.add(`/files/${id}.jar`)
  }
  // Balm has a newer build
  const newer = fakeJar({ 'META-INF/mods.toml': '[[mods]]\nmodId="balm"\nversion="2.0"\ndisplayName="balm"\n' })
  const balm2 = () => ({ ...version('balm'), id: 'v-balm2', version_number: '2.0', date_published: '2026-02-01T00:00:00Z', files: [{ url: `${url}/files/balm2.jar`, filename: 'balm-2.0.jar', primary: true, size: 1, hashes: { sha1: hash('sha1', newer), sha512: hash('sha512', newer) } }] })
  files['/files/balm2.jar'] = newer
  json['/v2/version/v-balm2'] = balm2
  json['/users/profiles/minecraft/Notch_2'] = () => ({ id: '11111111222233334444555555555555', name: 'Notch_2' })
  json['/v2/search'] = (asked) => {
    const ids = ['waystones', 'balm', 'minimap'].filter((id) => !decodeURIComponent(asked).includes('server_side!=unsupported') || project(id).server_side !== 'unsupported')
    return { hits: ids.map(project), total_hits: ids.length }
  }
  const server = http.createServer(async (req, res) => {
    const [p, query] = req.url!.split('?') as [string, string | undefined]
    hits.push(p)
    if (p.startsWith('/api/webhooks/')) {
      let sent = ''
      for await (const c of req) sent += c
      if (p.includes('404000')) return void res.writeHead(404).end()
      posts.push({ url: p, body: JSON.parse(sent) })
      return void res.writeHead(204).end()
    }
    if (p === '/v2/projects') return void res.end(JSON.stringify((JSON.parse(new URLSearchParams(query).get('ids')!) as string[]).map(project)))
    if (p === '/v2/version_files' || p === '/v2/version_files/update') {
      let sent = ''
      for await (const c of req) sent += c
      const asked = (JSON.parse(sent) as { hashes: string[] }).hashes
      const update = p.endsWith('update')
      return void res.end(JSON.stringify(Object.fromEntries([...Object.keys(projects).map(version), balm2()].filter((v) => asked.includes(v.files[0]!.hashes.sha1)).map((v) => [v.files[0]!.hashes.sha1, update && v.project_id === 'balm' ? balm2() : v]))))
    }
    const v = /^\/v\/(.+)\.json$/.exec(p)?.[1]
    const data = v ? { downloads: { server: { url: `${url}/vanilla.jar`, sha1: hash('sha1', jar) } }, javaVersion: { majorVersion: 21 } } : json[p]?.(req.url!)
    if (data) return void res.setHeader('Content-Type', 'application/json').end(JSON.stringify(data))
    const file = files[p]
    if (!file) return void res.writeHead(404).end()
    const out = damage.has(p) ? Buffer.concat([file.subarray(1), Buffer.from('x')]) : file
    res.setHeader('Content-Length', out.length).end(out)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, hits, posts, damage, close: () => server.close() }
}
