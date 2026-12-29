import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { LogLine, ServerInfo } from '../shared/types.ts'
import { buildApp } from '../server/app.ts'
import { encodeProperty, folderName } from '../server/files.ts'
import { compareVersions, guessJava } from '../server/sources.ts'
import { canRun, fakeWeb, tempDir, type FakeWeb } from './fake/world.ts'

type Panel = Awaited<ReturnType<typeof buildApp>>
const PASSWORD = 'correct horse'

async function until<T>(what: string, check: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await check()
    if (v) return v as NonNullable<T>
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Waited too long for: ${what}`)
}

class Client {
  base: string
  cookie = ''
  constructor(base: string) {
    this.base = base
  }
  async call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(this.base + url, {
      method,
      headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(this.cookie && { cookie: this.cookie }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const set = res.headers.get('set-cookie')
    if (set) this.cookie = set.split(';')[0]!
    return { status: res.status, body: (await res.json()) as any, set }
  }
  server = async (id: string) => ((await this.call('GET', '/api/servers')).body as ServerInfo[]).find((s) => s.id === id)!
  waitFor = (id: string, status: string) => until(`${status}`, async () => ((await this.server(id)).status === status ? this.server(id) : null))
}

async function open(dataDir: string, web?: FakeWeb, stuckAfterMs?: number) {
  const urls = web && { mojang: web.url, paper: web.url, fabric: web.url, forge: web.url, forgeMaven: web.url, adoptium: web.url }
  const panel = await buildApp({ dataDir, urls, runner: { stuckAfterMs } })
  await panel.app.listen({ port: 0, host: '127.0.0.1' })
  const port = (panel.app.server.address() as net.AddressInfo).port
  return { panel, client: new Client(`http://127.0.0.1:${port}`), port }
}

describe('small parts', () => {
  test('folder names are safe for Windows and Java', () => {
    assert.equal(folderName('Modpack night'), 'Modpack night')
    assert.equal(folderName('เซิร์ฟเพื่อน'), 'server')
    assert.equal(folderName('เซิร์ฟ 1'), '1')
    assert.equal(folderName('../../Windows'), 'Windows')
    assert.equal(folderName('a<b>:c?"|*.'), 'a b c')
    assert.equal(folderName('CON'), 'server CON')
    assert.equal(folderName('...'), 'server')
  })
  test('settings values cannot add extra lines', () => {
    assert.equal(encodeProperty('hi\nop-permission-level=4'), 'hi op-permission-level=4')
    assert.equal(encodeProperty('ก\\'), '\\u0e01\\\\')
  })
  test('versions sort as numbers', () => {
    assert.deepEqual(['1.21.1', '26.4.1', '1.21.11', '26.2'].sort(compareVersions), ['1.21.1', '1.21.11', '26.2', '26.4.1'])
    assert.deepEqual(['1.18.2', '1.20.4', '1.20.5', '1.21.11', '26.1'].map(guessJava), [17, 17, 21, 21, 25])
  })
})

describe('login', () => {
  let p: Awaited<ReturnType<typeof open>>
  const folder = path.join(tempDir('root'), 'servers')
  before(async () => {
    p = await open(tempDir('login'))
  })
  after(() => p.panel.close())

  test('everything is closed before setup', async () => {
    assert.equal((await p.client.call('GET', '/api/servers')).status, 401)
    assert.equal((await p.client.call('GET', '/api/events')).status, 401)
    assert.deepEqual((await p.client.call('GET', '/api/session')).body.canSetUp, true)
  })
  test('setup is refused when the page was not opened through localhost', async () => {
    const res = await p.panel.app.inject({
      method: 'POST', url: '/api/setup', remoteAddress: '192.168.1.9', headers: { host: '192.168.1.50:3000' }, payload: { password: PASSWORD, folder },
    })
    assert.equal(res.statusCode, 403)
    const rebound = await p.panel.app.inject({ method: 'POST', url: '/api/setup', remoteAddress: '127.0.0.1', headers: { host: 'evil.example' }, payload: { password: PASSWORD, folder } })
    assert.equal(rebound.statusCode, 403)
  })
  test('short passwords and whole drives are refused', async () => {
    assert.equal((await p.client.call('POST', '/api/setup', { password: 'short', folder })).status, 400)
    assert.equal((await p.client.call('POST', '/api/setup', { password: PASSWORD, folder: '/' })).status, 400)
    assert.equal((await p.client.call('POST', '/api/setup', { password: PASSWORD, folder: 'relative' })).status, 400)
  })
  test('setup works once and logs in', async () => {
    const res = await p.client.call('POST', '/api/setup', { password: PASSWORD, folder })
    assert.equal(res.status, 200)
    assert.match(res.set!, /HttpOnly/i)
    assert.match(res.set!, /SameSite=Strict/i)
    assert.equal((await p.client.call('GET', '/api/servers')).status, 200)
    assert.ok(existsSync(folder))
    assert.equal((await p.client.call('POST', '/api/setup', { password: 'another one', folder })).status, 409)
  })
  test('the password is not stored in the clear', () => {
    for (const f of readdirSync((p.panel.manager as any).java.dir.replace(/java$/, '')).filter((f) => f.startsWith('panel.db'))) {
      assert.ok(!readFileSync(path.join((p.panel.manager as any).java.dir, '..', f)).includes(PASSWORD))
    }
  })
  test('another site cannot press buttons', async () => {
    assert.equal((await p.client.call('POST', '/api/logout', undefined, { origin: 'https://evil.example' })).status, 403)
    assert.equal((await p.client.call('GET', '/api/servers')).status, 200)
  })
  test('logging out ends the session, and logging in works again', async () => {
    const old = p.client.cookie
    await p.client.call('POST', '/api/logout')
    assert.equal((await p.client.call('GET', '/api/servers', undefined, { cookie: old })).status, 401)
    p.client.cookie = ''
    assert.equal((await p.client.call('POST', '/api/login', { password: PASSWORD })).status, 200)
  })
  test('guessing is slowed down, even when tries arrive together', async () => {
    const all = await Promise.all(Array.from({ length: 12 }, () => new Client(p.client.base).call('POST', '/api/login', { password: 'nope' })))
    assert.equal(all.filter((r) => r.status === 401).length, 5)
    assert.equal(all.filter((r) => r.status === 429).length, 7)
  })
})

describe('servers', { skip: !canRun && 'needs a JDK' }, () => {
  let web: FakeWeb
  let p: Awaited<ReturnType<typeof open>>
  const dataDir = tempDir('data')
  const folder = path.join(tempDir('root'), 'เซิร์ฟ มายคราฟ')
  const make = async (over: object = {}) => {
    const res = await p.client.call('POST', '/api/servers', { name: 'Test', type: 'paper', version: '1.21.1', eula: true, ...over })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body as ServerInfo
  }
  const act = (id: string, action: string) => p.client.call('POST', `/api/servers/${id}/${action}`)
  const say = (id: string, command: string) => p.client.call('POST', `/api/servers/${id}/command`, { command })
  const lines = (id: string) => p.panel.manager.runner(id).lines.map((l) => l.text)
  const small = (id: string) => p.client.call('PATCH', `/api/servers/${id}`, { minRam: 1, maxRam: 1 })

  before(async () => {
    web = await fakeWeb()
    p = await open(dataDir, web, 400)
    await p.client.call('POST', '/api/setup', { password: PASSWORD, folder })
  })
  after(async () => {
    await p.panel.close()
    web.close()
  })

  test('only released and safe versions are offered, newest first', async () => {
    const get = async (t: string) => (await p.client.call('GET', `/api/versions/${t}`)).body
    assert.deepEqual(await get('vanilla'), ['26.4.1', '26.2', '1.21.11', '1.21.1', '1.18.2'])
    assert.deepEqual(await get('paper'), ['26.2', '1.21.11', '1.21.1'])
    assert.deepEqual(await get('fabric'), ['26.4.1', '1.21.1'])
    assert.deepEqual(await get('forge'), ['1.21.11', '1.21.1', '1.18.2'])
    assert.equal((await p.client.call('GET', '/api/versions/other')).status, 404)
  })

  test('the EULA must be accepted', async () => {
    const res = await p.client.call('POST', '/api/servers', { name: 'No', type: 'paper', version: '1.21.1', eula: false })
    assert.equal(res.status, 400)
    assert.match(res.body.message, /EULA/)
  })

  test('a version without a stable build is refused with a reason', async () => {
    const res = await p.client.call('POST', '/api/servers', { name: 'New', type: 'paper', version: '26.2', eula: true })
    assert.match(res.body.message, /no stable build/)
  })

  let paper: ServerInfo
  test('a Paper server installs, starts, takes commands and stops cleanly', async () => {
    paper = await make({ name: 'เซิร์ฟเพื่อน', seed: '12345' })
    assert.equal(paper.status, 'installing')
    paper = await p.client.waitFor(paper.id, 'stopped')
    assert.equal(paper.problem, null)
    assert.ok(existsSync(path.join(paper.folder, 'paper-1.21.1-133.jar')))
    assert.equal(readFileSync(path.join(paper.folder, 'eula.txt'), 'utf8'), 'eula=true\n')

    await small(paper.id)
    assert.equal((await act(paper.id, 'start')).status, 200)
    assert.equal((await act(paper.id, 'start')).status, 409, 'a second start is refused')
    await p.client.waitFor(paper.id, 'running')

    await say(paper.id, 'motd')
    await until('the Thai name', () => lines(paper.id).some((l) => l.includes('เซิร์ฟเพื่อน')))
    await say(paper.id, '/say สวัสดี')
    await until('a Thai chat line', () => lines(paper.id).some((l) => l.endsWith('[Server] สวัสดี')))
    await say(paper.id, 'seed')
    await until('the seed', () => lines(paper.id).some((l) => l.includes('Seed: [12345]')))
    await say(paper.id, 'color')
    await until('text without color codes', () => lines(paper.id).some((l) => l.endsWith('INFO]: green text')))
    await say(paper.id, 'memory')
    await until('the memory limit', () => lines(paper.id).some((l) => l.includes('Max 1G')))
    assert.equal((await say(paper.id, 'list\nstop')).status, 400)

    await act(paper.id, 'stop')
    const done = await p.client.waitFor(paper.id, 'stopped')
    assert.equal(done.problem, null)
    assert.ok(done.lastPlayed)
    assert.ok(existsSync(path.join(paper.folder, 'saved')), 'the world was saved')
  })

  test('Vanilla and Fabric install, and each server has its own port and folder', async () => {
    const [a, b] = await Promise.all([make({ name: 'Same', type: 'vanilla' }), make({ name: 'Same', type: 'fabric' })])
    await Promise.all([p.client.waitFor(a.id, 'stopped'), p.client.waitFor(b.id, 'stopped')])
    assert.equal(new Set([paper.port, a.port, b.port]).size, 3)
    assert.notEqual(a.folder, b.folder)
    for (const s of [a, b]) {
      await small(s.id)
      await act(s.id, 'start')
      await p.client.waitFor(s.id, 'running')
      await act(s.id, 'stop')
      await p.client.waitFor(s.id, 'stopped')
    }
    assert.equal(web.hits.filter((h) => h === '/java-package').length, 1, 'Java is downloaded once and shared')
  })

  test('Forge is installed by its installer, and the memory set in the panel wins', async () => {
    const s = await make({ name: 'Forge', type: 'forge' })
    const ready = await p.client.waitFor(s.id, 'stopped')
    assert.equal(ready.problem, null)
    assert.ok(web.hits.some((h) => h.includes('1.21.1-52.1.0')), 'the recommended build is used')
    assert.ok(!readdirSync(s.folder).some((f) => f.endsWith('-installer.jar')), 'the installer is cleaned up')
    await small(s.id)
    await act(s.id, 'start')
    await p.client.waitFor(s.id, 'running')
    await say(s.id, 'memory')
    await until('the memory limit', () => lines(s.id).some((l) => l.includes('Max 1G')))
    await act(s.id, 'stop')
    assert.equal((await p.client.waitFor(s.id, 'stopped')).problem, null)
  })

  test('a failed Forge install says why', async () => {
    const s = await make({ name: 'Broken Forge', type: 'forge', version: '1.18.2' })
    assert.match((await p.client.waitFor(s.id, 'failed')).problem!, /code 1\).*UnknownHostException/)
    assert.equal((await p.client.call('DELETE', `/api/servers/${s.id}`)).status, 200)
  })

  test('closing the panel ends a running installer', async () => {
    const dir = tempDir('closing')
    const other = await open(dir, web)
    await other.client.call('POST', '/api/setup', { password: PASSWORD, folder: path.join(tempDir('root'), 'servers') })
    const s = (await other.client.call('POST', '/api/servers', { name: 'Slow', type: 'forge', version: '1.21.11', eula: true })).body as ServerInfo
    await until('the installer', () => existsSync(path.join(s.folder, 'installing')))
    await other.panel.close()
    const again = await open(dir, web)
    assert.match(again.panel.manager.get(s.id).problem!, /closed before this finished/)
    await again.panel.close()
    // Windows refuses to delete a file that a program still has open
    await until('the installer to be gone', () => {
      try {
        rmSync(path.join(s.folder, 'installing'))
        return true
      } catch {
        return false
      }
    }, 5000)
  })

  test('typing stop counts as a normal stop', async () => {
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    await say(paper.id, 'stop')
    assert.equal((await p.client.waitFor(paper.id, 'stopped')).problem, null)
  })

  test('restart stops and starts again', async () => {
    assert.equal((await act(paper.id, 'restart')).status, 409)
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    await act(paper.id, 'restart')
    await p.client.waitFor(paper.id, 'starting')
    await p.client.waitFor(paper.id, 'running')
  })

  test('a crash is noticed and explained', async () => {
    await say(paper.id, 'crash')
    assert.match((await p.client.waitFor(paper.id, 'stopped')).problem!, /closed by itself \(code 3\)/)
    writeFileSync(path.join(paper.folder, 'fail-start'), '')
    await act(paper.id, 'start')
    await until('the reason', async () => /ran out of memory/.test((await p.client.server(paper.id)).problem ?? ''))
    ;(await import('node:fs')).rmSync(path.join(paper.folder, 'fail-start'))
  })

  test('a server that ignores stop can be force stopped', async () => {
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    await say(paper.id, 'deaf')
    await act(paper.id, 'stop')
    await until('the force stop offer', async () => (await p.client.server(paper.id)).stuck)
    await act(paper.id, 'kill')
    assert.equal((await p.client.waitFor(paper.id, 'stopped')).problem, null)
  })

  test('a port that is in use is reported before starting', async () => {
    const other = net.createServer()
    await new Promise<void>((r) => other.listen(paper.port, r))
    const res = await act(paper.id, 'start')
    assert.equal(res.status, 409)
    assert.match(res.body.message, /in use/)
    assert.equal((await p.client.server(paper.id)).status, 'stopped')
    await new Promise((r) => other.close(r))
  })

  test('memory limits are checked', async () => {
    const patch = (b: object) => p.client.call('PATCH', `/api/servers/${paper.id}`, b)
    assert.equal((await patch({ minRam: 3, maxRam: 2 })).status, 400)
    assert.equal((await patch({ maxRam: 1000 })).status, 400)
    assert.equal((await patch({ folder: '/etc' })).body.folder, paper.folder, 'unknown fields are ignored')
  })

  test('a damaged download is thrown away and can be tried again', async () => {
    web.damage.add('/vanilla.jar')
    const s = await make({ name: 'Damaged', type: 'vanilla' })
    assert.match((await p.client.waitFor(s.id, 'failed')).problem!, /damaged/)
    assert.deepEqual(readdirSync(s.folder), [])
    assert.equal((await act(s.id, 'start')).status, 409)
    web.damage.clear()
    await act(s.id, 'retry')
    await p.client.waitFor(s.id, 'stopped')
    assert.equal((await p.client.call('DELETE', `/api/servers/${s.id}`)).status, 409, 'a working server cannot be removed this way')
  })

  test('a failed server can be removed, and its files are kept aside', async () => {
    web.damage.add('/vanilla.jar')
    const s = await make({ name: 'Gone', type: 'vanilla' })
    await p.client.waitFor(s.id, 'failed')
    web.damage.clear()
    assert.equal((await p.client.call('DELETE', `/api/servers/${s.id}`)).status, 200)
    assert.ok(!existsSync(s.folder))
    assert.equal(readdirSync(path.join(folder, '_trash')).filter((f) => f.startsWith('Gone')).length, 1)
  })

  test('the console is sent live', async () => {
    const stop = new AbortController()
    const res = await fetch(`${p.client.base}/api/servers/${paper.id}/console`, { headers: { cookie: p.client.cookie }, signal: stop.signal })
    let got = ''
    void (async () => {
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
      for (let r = await reader.read(); !r.done; r = await reader.read()) got += r.value
    })().catch(() => {})
    await until('the history', () => got.includes('event: history'))
    p.panel.manager.runner(paper.id).say('hello from the test')
    await until('the new line', () => /event: line\ndata: .*hello from the test/.test(got))
    const line = JSON.parse(got.split('event: line\ndata: ')[1]!.split('\n')[0]!) as LogLine
    assert.equal(line.kind, 'panel')
    stop.abort()
    await until('the listener to be removed', () => p.panel.manager.runner(paper.id).listenerCount('line') === 0)
  })

  test('closing the panel saves running servers, and they are still there next time', async () => {
    const saved = path.join(paper.folder, 'saved')
    ;(await import('node:fs')).rmSync(saved, { force: true })
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    const count = (await p.client.call('GET', '/api/servers')).body.length
    const cookie = p.client.cookie
    await p.panel.close()
    assert.ok(existsSync(saved), 'the world was saved')
    p = await open(dataDir, web, 400)
    p.client.cookie = cookie
    assert.equal((await p.client.call('GET', '/api/servers')).body.length, count, 'still logged in, with every server')
  })
})
