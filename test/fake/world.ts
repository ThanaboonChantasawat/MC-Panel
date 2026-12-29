import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const tempDir = (name: string) => mkdtempSync(path.join(os.tmpdir(), `mc-panel-${name}-`))

const has = (cmd: string) => {
  try {
    execFileSync(cmd, ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
/** These tests need a JDK, and a Java package made with a shell script, so they run on Linux and macOS */
export const canRun = process.platform !== 'win32' && has('javac')

export interface FakeWeb {
  url: string
  /** Paths asked for, in order */
  hits: string[]
  damage: Set<string>
  close: () => void
}

/** Stands in for Mojang, Paper, Fabric and Adoptium */
export async function fakeWeb(): Promise<FakeWeb> {
  const dir = tempDir('web')
  execFileSync('javac', ['-d', dir, path.join(import.meta.dirname, 'FakeServer.java')])
  const jarFile = path.join(dir, 'server.jar')
  execFileSync('jar', ['cfe', jarFile, 'FakeServer', '-C', dir, 'FakeServer.class'])
  const jar = readFileSync(jarFile)

  mkdirSync(path.join(dir, 'pkg', 'jdk-21+1-jre', 'bin'), { recursive: true })
  const wrapper = path.join(dir, 'pkg', 'jdk-21+1-jre', 'bin', 'java')
  writeFileSync(wrapper, '#!/bin/sh\nexec java "$@"\n')
  chmodSync(wrapper, 0o755)
  execFileSync('tar', ['-czf', path.join(dir, 'java.tar.gz'), '-C', path.join(dir, 'pkg'), '.'])
  const java = readFileSync(path.join(dir, 'java.tar.gz'))

  const hash = (algo: string, b: Buffer) => createHash(algo).update(b).digest('hex')
  const hits: string[] = []
  const damage = new Set<string>()
  let url = ''
  const json: Record<string, () => unknown> = {
    '/mc/game/version_manifest_v2.json': () => ({
      versions: ['26.4.1', '26.2', '1.21.11', '1.21.1', '1.18.2', '1.18.1', '1.12.2']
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
    '/v3/assets/latest/21/hotspot': () => [{ binary: { package: { link: `${url}/java.tar.gz`, name: 'jre.tar.gz', checksum: hash('sha256', java) } } }],
  }
  const files: Record<string, Buffer> = {
    '/vanilla.jar': jar, '/paper.jar': jar, '/java.tar.gz': java,
    '/v2/versions/loader/1.21.1/0.19.5/2.0.1/server/jar': jar,
  }
  const server = http.createServer((req, res) => {
    const p = req.url!.split('?')[0]!
    hits.push(p)
    const v = /^\/v\/(.+)\.json$/.exec(p)?.[1]
    const data = v ? { downloads: { server: { url: `${url}/vanilla.jar`, sha1: hash('sha1', jar) } }, javaVersion: { majorVersion: 21 } } : json[p]?.()
    if (data) return void res.setHeader('Content-Type', 'application/json').end(JSON.stringify(data))
    const file = files[p]
    if (!file) return void res.writeHead(404).end()
    const out = damage.has(p) ? Buffer.concat([file.subarray(1), Buffer.from('x')]) : file
    res.setHeader('Content-Length', out.length).end(out)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, hits, damage, close: () => server.close() }
}
