import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, test } from 'node:test'
import type { Backups, ConfigFile, ConfigFound, ConfigItem, CopyInfo, Crash, DatapackInfo, FriendMod, Land, LogLine, LooseDatapack, ModInfo, ModUpdate, PackUpload, SpaceInfo, Template, ToolsInfo, Trial, Unneeded, PlayerDetails, PlayerPoint, Players, Report, ServerInfo, StarterMod, Suggestion, TrashInfo, WorldUpload } from '../shared/types.ts'
import { ownerOf } from '../server/configs.ts'
import { buildApp } from '../server/app.ts'
import { Db, type ServerRow } from '../server/db.ts'
import { inspectPack, packTarget } from '../server/packs.ts'
import { inspectServer } from '../server/import.ts'
import { startupFile } from '../server/startup.ts'
import { missingMods, namedMods } from '../server/crash.ts'
import { readReport } from '../server/spark.ts'
import { listZip, safeTarget } from '../server/zip.ts'
import { UserError } from '../server/errors.ts'
import { applyChanges, scan, type Format } from '../server/formats.ts'
import { encodeProperty, folderName } from '../server/files.ts'
import { Mods } from '../server/mods.ts'
import { explainMods, messageOfLine, Runner } from '../server/runner.ts'
import { compareVersions, gameOfNeoForge, guessJava } from '../server/sources.ts'
import { canRun, fakeJar, fakeLevel, fakePlayer, fakeWeb, tempDir, type FakeWeb } from './fake/world.ts'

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
  const urls = web && { mojang: web.url, paper: web.url, fabric: web.url, forge: web.url, forgeMaven: web.url, neoforge: web.url, arclight: `${web.url}/arclight`, adoptium: web.url, modrinth: web.url, discord: web.url, names: web.url }
  const panel = await buildApp({ dataDir, urls, runner: { stuckAfterMs, reviveMs: 100 }, startupDir: path.join(dataDir, 'startup') })
  await panel.app.listen({ port: 0, host: '127.0.0.1' })
  const port = (panel.app.server.address() as net.AddressInfo).port
  return { panel, client: new Client(`http://127.0.0.1:${port}`), port }
}

describe('small parts', () => {
  test('messages are read the same way from every kind of server, and chat cannot pass for one', () => {
    for (const l of ['[12:00:00] [Server thread/INFO]: Saved the game', '[22:56:05 INFO]: Saved the game', '[22:54:20] [Server thread/INFO] [minecraft/MinecraftServer]: Saved the game', '[23:33:51] [Server thread/INFO] [minecraft/MinecraftServer]: System chat: Saved the game']) {
      assert.equal(messageOfLine(l), 'Saved the game')
    }
    assert.equal(messageOfLine('[12:00:00] [Server thread/INFO]: <Eve> ]: Saved the game'), '<Eve> ]: Saved the game')
    assert.equal(messageOfLine('[12:00:00] [Server thread/INFO]: [Eve] ]: Saved the game'), '[Eve] ]: Saved the game')
    assert.equal(messageOfLine('at java.base'), null)
  })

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

describe('mods', { skip: !canRun && 'needs a JDK' }, () => {
  const forgeMod = (id: string, name: string, version: string) =>
    fakeJar({ 'META-INF/mods.toml': `modLoader="javafml" #mandatory\n[[mods]] #mandatory\nmodId="${id}" #id\nversion='${version}'\ndisplayName = "${name}"\n[[dependencies.${id}]]\n  modId="forge"\n` })
  let running = false
  const setUp = (type: 'forge' | 'neoforge' | 'fabric' | 'paper' = 'forge') => {
    const folder = tempDir('mods')
    const mods = new Mods(type, '1.21.1', folder, () => {
      if (running) throw new Error('is on')
    })
    return { mods, dir: path.join(folder, mods.place.folder), put: (name: string, b: Buffer, limit?: number) => mods.add(name, Readable.from([b]), limit) }
  }

  test('a mod is added, named from its own file, and turned off and on', async () => {
    const { mods, dir, put } = setUp()
    assert.deepEqual(await mods.list(), [])
    await put('jei-1.20.1+[forge] ไทย.jar', forgeMod('jei', "Just Enough Items' ", '15.2'))
    const [m] = await mods.list()
    assert.deepEqual([m!.name, m!.version, m!.on, m!.madeFor], ["Just Enough Items' ", '15.2', true, null])
    await mods.set(m!.file, false)
    assert.deepEqual(readdirSync(dir), ['jei-1.20.1+[forge] ไทย.jar.disabled'])
    assert.equal((await mods.list())[0]!.on, false)
    await mods.set('jei-1.20.1+[forge] ไทย.jar.disabled', true)
    assert.deepEqual(readdirSync(dir), ['jei-1.20.1+[forge] ไทย.jar'])
  })

  test('a version left to the manifest is filled in', async () => {
    const { mods, put } = setUp()
    await put('a.jar', fakeJar({ 'META-INF/MANIFEST.MF': 'Implementation-Version: 6.0.1\n', 'META-INF/mods.toml': '[[mods]]\nmodId="a"\nversion="${file.jarVersion}"\n' }))
    assert.equal((await mods.list())[0]!.version, '6.0.1')
  })

  test('only one version of a mod stays on', async () => {
    const { mods, put } = setUp()
    await put('jei-1.jar', forgeMod('jei', 'JEI', '1'))
    assert.deepEqual((await put('jei-2.jar', forgeMod('jei', 'JEI', '2'))).turnedOff, ['JEI 1'])
    assert.deepEqual((await mods.set('jei-1.jar.disabled', true)).turnedOff, ['JEI 2'])
    assert.deepEqual((await mods.list()).filter((m) => m.on).map((m) => m.version), ['1'])
    await assert.rejects(put('JEI-2.jar', forgeMod('jei', 'JEI', '2')), /already here, but turned off/)
  })

  test('files made for something else are refused with the reason, and nothing is left behind', async () => {
    const { dir, put } = setUp()
    await assert.rejects(put('l.jar', fakeJar({ 'fabric.mod.json': '{"id":"lithium","name":"Lithium","version":"1"}' })), /Lithium is made for Fabric, not Forge/)
    await assert.rejects(put('n.jar', fakeJar({ 'META-INF/neoforge.mods.toml': '[[mods]]\nmodId="n"\n' })), /made for NeoForge/)
    await assert.rejects(put('bad.jar', Buffer.from('not a zip')), /damaged/)
    await assert.rejects(put('big.jar', Buffer.alloc(2 * 1024 ** 2), 1024 ** 2), /larger than 1 MB/)
    const cut = Readable.from((async function* () { yield Buffer.from('PK'); throw Object.assign(new Error('gone'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }) })())
    await assert.rejects(setUp().mods.add('cut.jar', cut), /cut off/)
    assert.deepEqual(readdirSync(dir), [])
    // Works on both, and a library that says nothing about itself
    await put('both.jar', fakeJar({ 'fabric.mod.json': '{"id":"b"}', 'META-INF/mods.toml': '[[mods]]\nmodId="b"\n' }))
    assert.equal((await put('lib.jar', fakeJar({ 'a.txt': '' }))).unknown, true)
  })

  test('names that could reach other folders are refused', async () => {
    const { mods, put } = setUp()
    const jar = fakeJar({ 'a.txt': '' })
    for (const name of ['../a.jar', 'a/b.jar', 'a\\b.jar', 'C:a.jar', 'con.jar', '.jar', 'a.exe', 'a.jar\n', 'pack.zip']) await assert.rejects(put(name, jar), UserError, name)
    await assert.rejects(mods.set('../../server.properties', false), /no longer there/)
    await assert.rejects(mods.remove('../../server.properties'), /no longer there/)
  })

  test('a mod is deleted, after saying what needs it', async () => {
    const { mods, dir, put } = setUp()
    await put('lib.jar', forgeMod('lib', 'Lib', '1'))
    await put('big.jar', fakeJar({ 'META-INF/mods.toml': '[[mods]]\nmodId="big"\ndisplayName="Big"\n[[dependencies.big]]\nmodId="lib"\nmandatory=true\n', 'assets/big/blockstates/rock.json': '{}' }))
    assert.deepEqual(await mods.leaving('lib.jar'), { neededBy: ['Big'], blocks: false })
    assert.deepEqual(await mods.leaving('big.jar'), { neededBy: [], blocks: true })
    running = true
    await assert.rejects(mods.remove('big.jar'), /is on/)
    running = false
    await mods.remove('big.jar')
    await mods.set('lib.jar', false)
    await mods.remove('lib.jar.disabled')
    assert.deepEqual(readdirSync(dir), [])
    await assert.rejects(mods.remove('lib.jar'), /no longer there/)
  })

  test('a file copied in by hand for another loader is pointed out', async () => {
    const { mods, dir, put } = setUp('fabric')
    await put('ok.jar', fakeJar({ 'fabric.mod.json': '{"id":"ok","environment":"client","description":"two\nlines"}' }))
    writeFileSync(path.join(dir, 'wrong.jar'), forgeMod('w', 'Wrong', '1'))
    writeFileSync(path.join(dir, 'broken.jar'), 'x')
    const list = await mods.list()
    assert.deepEqual(list.map((m) => [m.name, m.madeFor, m.clientOnly]), [['broken', null, false], ['ok', null, true], ['Wrong', 'Forge', false]])
  })

  test('nothing changes while the server is on', async () => {
    const { mods, dir, put } = setUp('paper')
    await put('p.jar', fakeJar({ 'plugin.yml': "name: LuckPerms\nversion: '5.5'\n" }))
    assert.deepEqual((await mods.list()).map((m) => [m.name, m.version]), [['LuckPerms', '5.5']])
    running = true
    await assert.rejects(mods.set('p.jar', false), /is on/)
    await assert.rejects(put('q.jar', fakeJar({ 'a.txt': '' })), /is on/)
    running = false
    assert.deepEqual(readdirSync(dir), ['p.jar'])
  })

  test('missing mods are named in plain words', () => {
    const r = new Runner()
    r.say('\tMod §ewaystones§r requires §6balm§r §o7.3.28 or above§r', 'out')
    r.say('\tFailure message: Mod waystones requires balm 7.3.28 or above', 'out')
    assert.match((r as any).explain(), /need another mod: waystones needs balm \(7\.3\.28 or above\)\. Add/)
    // Copied from Forge 1.21.1 and 1.20.1
    const other = explainMods('\tMod §ebalm§r requires §6minecraft§r §o1.20 or above, and below 1.21§r\n§7Currently, §6minecraft§r§7 is §o1.21.1,\n\tMod §ecreate§r requires §6minecraft§r §o1.20.1§r\n§7Currently, §6minecraft§r§7 is §o1.21.1')
    assert.equal(other, 'Made for another Minecraft version: balm, create. Get the version for Minecraft 1.21.1, or turn it off under Mods.')
    assert.match(explainMods('\tMod File waystones-forge-1.21.1-21.1.48.jar needs language provider javafml:51 or above to load')!, /another Minecraft version: waystones-forge-1\.21\.1-21\.1\.48\.jar\./)
    // Same shape, with a mod or loader that is there but too old
    assert.match(explainMods('Mod a requires b 2 or above\nCurrently, b is 1.0')!, /a needs b \(2 or above\), but 1\.0 is here\. Add or update/)
    assert.match(explainMods('Mod a requires forge 47.5 or above\nCurrently, forge is 47.4.32')!, /a needs Forge 47\.5 or above\. This server has 47\.4\.32/)
    assert.equal(explainMods('all fine'), null)
    const c = new Runner()
    c.say('[x/ERROR]: Failed to create mod instance. ModID: oculus, class net.irisshaders.iris.Iris', 'out')
    assert.match((c as any).explain(), /could not be loaded: oculus/)
    c.say('java.lang.RuntimeException: Attempted to load class a/Screen for invalid dist DEDICATED_SERVER', 'out')
    assert.match((c as any).explain(), /own game, not on a server: oculus/)
  })
})

test('a settings file is matched to its mod by the longest ID', () => {
  const mods = [{ name: 'Waystones', ids: ['waystones'] }, { name: "Xaero's Minimap", ids: ['xaerominimap'] }, { name: 'Create', ids: ['create'] }, { name: 'Create Deco', ids: ['create_deco'] }]
  const of = (f: string) => ownerOf(f, mods)
  assert.equal(of('config/waystones-common.toml'), 'Waystones')
  assert.equal(of('config/xaero/minimap/client.json'), "Xaero's Minimap")
  assert.equal(of('config/create-deco.toml'), 'Create Deco')
  assert.equal(of('world/serverconfig/create-server.toml'), 'Create')
  assert.equal(of('config/creategoggles.toml'), null)
  assert.equal(of('server.properties'), null)
})

test('crash logs name the mod and what is missing', () => {
  assert.deepEqual(missingMods("\t - Mod 'Create' (create) 0.5.1 requires version 1.0 or later of mod 'Porting Lib' (porting_lib), which is missing!\n\t - Mod 'Sodium Extra' (sodium-extra) 0.5 requires any version of fabric-api, which is missing!"), [{ id: 'porting_lib', by: 'Create' }, { id: 'fabric-api', by: 'Sodium Extra' }])
  assert.deepEqual(missingMods('Mod waystones requires balm 7.0 or above\n§7Currently, balm is not installed\nMod waystones requires forge 47 or above'), [{ id: 'balm', by: 'waystones' }])
  assert.deepEqual(namedMods('java.lang.X\n at net.minecraft.class_1.handler$zbk000$goodmod$tick(class_1.java)\nFailed to create mod instance. ModID: badmod, class x'), ['badmod', 'goodmod'])
})

test('the startup file finds a folder with Thai letters, a space and a percent sign', { skip: process.platform !== 'win32' }, () => {
  const root = path.join(tempDir('start'), 'เกม 100% a')
  mkdirSync(root)
  // Stands in for the real one, and shows from where it was started
  writeFileSync(path.join(root, 'start.bat'), '@echo off\r\necho quiet %MC_PANEL_QUIET% >here.txt\r\n')
  const file = path.join(root, '..', 'run.cmd')
  writeFileSync(file, startupFile(root).replace('start "mc-panel" /min cmd /c', 'cmd /c'))
  execFileSync('cmd.exe', ['/d', '/c', file])
  assert.equal(readFileSync(path.join(root, 'here.txt'), 'utf8').trim(), 'quiet 1')
})

test('a spark report tells which mod does the work', () => {
  const field = (n: number, body: Buffer | string) => Buffer.concat([Buffer.from([n * 8 + 2, (Buffer.byteLength(body) & 127) | 128, Buffer.byteLength(body) >> 7]), Buffer.from(body)])
  const time = (ms: number) => { const b = Buffer.alloc(8); b.writeDoubleLE(ms); return field(8, b) }
  const node = (c: string, m: string, ms: number, kids: number[]) => field(3, Buffer.concat([field(3, c), field(4, m), time(ms), field(9, Buffer.from(kids))]))
  // Waiting 60, a mod 40 of which 30 is vanilla code it called
  const main = field(2, Buffer.concat([field(1, 'Server thread'), node('jdk.internal.misc.Unsafe', 'park', 60, []), node('net.minecraft.World', 'x', 30, []), node('a.Mod', 'tick', 40, [1]), field(5, Buffer.from([0, 2]))]))
  assert.deepEqual(readReport(Buffer.concat([main, field(3, Buffer.concat([field(1, 'a.Mod'), field(2, 'amod')])), field(3, Buffer.concat([field(1, 'net.minecraft.World'), field(2, 'minecraft')]))])), { memory: null, busy: 40, mods: [{ id: 'amod', percent: 100 }] })
  assert.throws(() => readReport(Buffer.from('nonsense')))
})

test('a database from the first version is upgraded without losing servers', () => {
  const dir = tempDir('old')
  const old = new DatabaseSync(path.join(dir, 'panel.db'))
  old.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, version TEXT NOT NULL, java INTEGER NOT NULL, jar TEXT NOT NULL, minRam INTEGER NOT NULL,
      maxRam INTEGER NOT NULL, port INTEGER NOT NULL, folder TEXT NOT NULL UNIQUE, state TEXT NOT NULL, problem TEXT, lastPlayed TEXT, created INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO servers (id, name, type, version, java, jar, minRam, maxRam, port, folder, state) VALUES ('a', 'Old', 'forge', '1.20.1', 17, 'x', 2, 4, 25565, 'D:/x', 'ready')`)
  old.close()
  for (let i = 0; i < 2; i++) {
    const db = new Db(dir)
    assert.deepEqual(db.servers().map((s) => [s.name, s.build]), [['Old', null]])
    assert.deepEqual(db.backups('a'), [])
    db.close()
  }
})

test('zip entries that would leave the folder are refused', () => {
  for (const n of ['../a', 'a/../../b', '/a', 'C:/a', 'a\\b', 'a/con', 'a/nul.txt', 'x. ', '']) assert.throws(() => safeTarget(tempDir('zip'), n), UserError, n)
  assert.ok(safeTarget('x', 'world/ไทย (1).dat').endsWith('ไทย (1).dat'))
})

describe('settings files', () => {
  const value = (format: Format, text: string, key: string) => scan(format, text).find((e) => e.id === JSON.stringify(key.split('/')))
  const change = (format: Format, text: string, key: string, v: string | number | boolean) => applyChanges(format, text, [{ id: JSON.stringify(key.split('/')), value: v }])

  test('server.properties keeps its order, comments and unknown keys', () => {
    const text = '#Minecraft server properties\r\nmotd=\\u0E44\\u0E17\\u0E22 a\r\nview-distance=10\r\nquery.port=25565\r\nstrange key=x\r\nempty=\r\nlevel-type=minecraft\\:normal\r\nrcon.password=hunter2\r\n'
    assert.equal(value('properties', text, 'motd')!.value, 'ไทย a')
    assert.equal(value('properties', text, 'level-type')!.value, 'minecraft:normal')
    assert.deepEqual([value('properties', text, 'rcon.password')!.value, value('properties', text, 'rcon.password')!.secret], ['', true])
    assert.equal(change('properties', text, 'view-distance', 7), text.replace('=10', '=7'))
    assert.equal(change('properties', text, 'empty', 'a\\b'), text.replace('empty=', 'empty=a\\\\b'))
    assert.throws(() => change('properties', text, 'view-distance', 99), /View distance cannot be higher than 32/)
    assert.throws(() => change('properties', text, 'view-distance', NaN), /must be a number/)
  })

  const toml = ['#General', '[server]', '\t#How fast it goes', '\t#Range: 0.0 ~ 1.0', '\tspeed = 0.5 # keep', '\t#Allowed Values: LOW, HIGH', '\tmode = "LOW"', '\tlist = ["a = 1",', '\t  "b"]', '\ton = true', '\t"odd key" = 5', 'text = """', 'fake = 1', '"""', '[[many]]', 'x = 1', ''].join('\n')
  test('mod settings get their help, limits and choices from the comments', () => {
    const speed = value('toml', toml, 'server/speed')!
    assert.deepEqual([speed.value, speed.min, speed.max, speed.help], [0.5, 0, 1, 'How fast it goes'])
    assert.deepEqual(value('toml', toml, 'server/mode')!.options, ['LOW', 'HIGH'])
    assert.deepEqual(scan('toml', toml).map((e) => e.key), ['speed', 'mode', 'on', 'odd key'], 'only simple values that are really there')
    assert.equal(change('toml', toml, 'server/speed', 1), toml.replace('0.5 # keep', '1.0 # keep'))
    assert.equal(change('toml', toml, 'server/mode', 'HIGH'), toml.replace('"LOW"', '"HIGH"'))
    assert.throws(() => change('toml', toml, 'server/mode', 'MID'), /must be one of: LOW, HIGH/)
    assert.throws(() => scan('toml', 'a = = 1'), UserError)
  })

  test('JSON with comments and loose commas is read and changed in place', () => {
    const text = '\uFEFF{\n  // Greeting\n  "hi": "a\\"b",\n  nested: { \'x\': 1.5, "list": [1, {"y": 2}], /* off */ on: false, },\n  "none": null\n}\n'
    assert.deepEqual(scan('json', text).map((e) => [e.section, e.key, e.value, e.help]), [['', 'hi', 'a"b', 'Greeting'], ['nested', 'x', 1.5, null], ['nested', 'on', false, 'off']])
    assert.equal(change('json', text, 'nested/on', true), text.replace('false', 'true'))
    assert.equal(change('json', text, 'hi', 'ไทย\n'), text.replace('"a\\"b"', '"ไทย\\n"'))
    for (const bad of ['{', '{"a":}', '{"a":1 "b":2}', '{} x', '{"a": tru}']) assert.throws(() => scan('json', bad), UserError, bad)
  })

  test('YAML keeps its layout, and a text that looks like something else gets quotes', () => {
    const text = "# Top\na: hello # keep\nb:\n  # Many\n  c: 'it''s'\n  d: 5\n  e: |\n    long\n  f: [1, 2]\non: yes please\n"
    assert.equal(value('yaml', text, 'b/c')!.value, "it's")
    assert.equal(value('yaml', text, 'b/d')!.help, null)
    assert.equal(change('yaml', text, 'a', 'true'), text.replace('hello', '"true"'))
    assert.equal(change('yaml', text, 'a', 'x: y'), text.replace('hello', '"x: y"'))
    assert.equal(change('yaml', text, 'b/c', "don't"), text.replace("'it''s'", "'don''t'"))
    assert.throws(() => scan('yaml', 'a: [1'), UserError)
  })
})

describe('Server Packs', () => {
  const look = (files: Record<string, string>) => ({
    names: Object.keys(files),
    read: async (wanted: string[]) => new Map(Object.entries(files).filter(([k]) => wanted.includes(k))),
  })
  const found = async (files: Record<string, string>) => {
    const { type, version, build, root, mods } = await inspectPack(look(files))
    return [root, type, version, build, mods]
  }

  test('NeoForge numbers say which Minecraft they are for', () => {
    assert.deepEqual(['21.1.200', '21.0.10', '20.4.253', '26.2.0.95', '26.1.2.130', '26.4.1.7-beta', '47.1.106', 'x'].map(gameOfNeoForge), ['1.21.1', '1.21', '1.20.4', '26.2', '26.1.2', '26.4.1', null, null])
  })

  test('the type, version and exact build are found the ways packs write them', async () => {
    const mods = { 'mods/a.jar': '', 'mods/b.jar': '' }
    assert.deepEqual(await found({ ...mods, 'variables.txt': 'MINECRAFT_VERSION=1.20.1\nMODLOADER=Forge\nMODLOADER_VERSION=47.2.0\nJAVA=java' }), ['', 'forge', '1.20.1', '47.2.0', 2])
    assert.deepEqual(await found({ ...mods, 'variables.txt': 'MINECRAFT_VERSION=1.21.1\nMODLOADER=NeoForge\nMODLOADER_VERSION=21.1.95' }), ['', 'neoforge', '1.21.1', '21.1.95', 2])
    assert.deepEqual(await found({ 'My Pack/mods/a.jar': '', 'My Pack/forge-1.20.1-47.4.0-installer.jar': '' }), ['My Pack/', 'forge', '1.20.1', '47.4.0', 1])
    assert.deepEqual(await found({ ...mods, 'libraries/net/neoforged/neoforge/21.1.200/win_args.txt': '' }), ['', 'neoforge', '1.21.1', '21.1.200', 2])
    assert.deepEqual(await found({ ...mods, 'startserver.bat': '@echo off\r\nset NEOFORGE_VERSION=21.1.172\r\nset INSTALLER="%~dp0neoforge-%NEOFORGE_VERSION%-installer.jar"' }), ['', 'neoforge', '1.21.1', '21.1.172', 2])
    assert.deepEqual(await found({ ...mods, 'run.sh': 'java @user_jvm_args.txt @libraries/net/minecraftforge/forge/1.20.1-47.3.0/unix_args.txt "$@"' }), ['', 'forge', '1.20.1', '47.3.0', 2])
    assert.deepEqual(await found({ ...mods, 'server-setup-config.yaml': 'install:\n  mcVersion: 1.20.1\n  loaderVersion: 47.2.0\n  installerUrl: "https://files.minecraftforge.net/maven/"' }), ['', 'forge', '1.20.1', '47.2.0', 2])
    assert.deepEqual(await found({ ...mods, 'manifest.json': '{"minecraft":{"version":"1.20.1","modLoaders":[{"id":"fabric-0.15.0","primary":true}]}}' }), ['', 'fabric', '1.20.1', '0.15.0', 2])
    assert.deepEqual(await found({ ...mods, 'readme.txt': 'hello' }), ['', null, null, null, 2])
  })

  test('other zips are turned down with what to do instead', async () => {
    await assert.rejects(found({ 'manifest.json': '{}', 'overrides/mods/a.jar': '' }), /pack for players.*Server Pack/)
    await assert.rejects(found({ 'World/level.dat': '', 'World/region/r.0.0.mca': '' }), /This is a world/)
    await assert.rejects(found({ 'photo.png': '' }), /does not look like/)
  })

  test('only the pack’s own files are taken, never its scripts, its EULA or its loader', () => {
    const take = (n: string) => packTarget('Pack/', n)
    for (const n of ['Pack/run.bat', 'Pack/start.sh', 'Pack/eula.txt', 'Pack/libraries/a.jar', 'Pack/forge.jar', 'Pack/config/evil.exe', 'other/mods/a.jar', 'Pack/']) assert.equal(take(n), null, n)
    for (const n of ['mods/a.jar', 'config/a.toml', 'server.properties', 'world/level.dat', 'kubejs/server_scripts/a.js']) assert.equal(take(`Pack/${n}`), n)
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
  const read = (f: string) => readFileSync(f, 'utf8')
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
    assert.deepEqual(await get('vanilla'), ['26.4.1', '26.2', '1.21.11', '1.21.1', '1.20.1', '1.18.2'])
    assert.deepEqual(await get('neoforge'), ['26.2', '1.21.1'])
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
    const put = (name: string, headers = {}) =>
      fetch(`${p.client.base}/api/servers/${s.id}/mods/${encodeURIComponent(name)}`, {
        method: 'PUT', body: new Uint8Array(jar), headers: { 'Content-Type': 'application/octet-stream', cookie: p.client.cookie, ...headers },
      })
    const jar = fakeJar({ 'META-INF/mods.toml': '[[mods]]\nmodId="a"\n', big: 'x'.repeat(200_000) + Math.random() })
    assert.equal((await put('a b+.jar')).status, 200)
    assert.equal((await put('a b+.jar')).status, 409)
    assert.equal((await put('../x.jar')).status, 400)
    assert.equal((await put('c.jar', { cookie: '' })).status, 401)
    assert.equal((await put('c.jar', { origin: 'https://evil.example' })).status, 403)
    assert.deepEqual(((await p.client.call('GET', `/api/servers/${s.id}/mods`)).body as ModInfo[]).map((m) => m.file), ['a b+.jar'])
    await small(s.id)
    await act(s.id, 'start')
    await p.client.waitFor(s.id, 'running')
    assert.equal((await put('late.jar')).status, 409)
    assert.equal((await p.client.call('PATCH', `/api/servers/${s.id}/mods/${encodeURIComponent('a b+.jar')}`, { on: false })).status, 409)
    await say(s.id, 'memory')
    await until('the memory limit', () => lines(s.id).some((l) => l.includes('Max 1G')))
    await act(s.id, 'stop')
    assert.equal((await p.client.waitFor(s.id, 'stopped')).problem, null)
  })

  test('a Server Pack becomes a server with the exact loader it was made for', async () => {
    const pack = fakeJar({
      'Pack/mods/a.jar': 'a', 'Pack/config/a.toml': 'x = 1', 'Pack/eula.txt': 'eula=false', 'Pack/run.bat': 'echo bad',
      'Pack/server.properties': '# mine\nserver-port=25565\nmotd=Pack night\ndifficulty=hard\n', 'Pack/variables.txt': 'MINECRAFT_VERSION=1.21.1\nMODLOADER=NeoForge\nMODLOADER_VERSION=21.1.95\n',
    })
    const send = async (name: string, b: Buffer) =>
      fetch(`${p.client.base}/api/uploads/${encodeURIComponent(name)}`, { method: 'PUT', body: new Uint8Array(b), headers: { 'Content-Type': 'application/octet-stream', cookie: p.client.cookie } })
    assert.equal((await send('broken.zip', Buffer.from('nope'))).status, 400)
    const up = (await (await send('Cool_Pack Server Pack 1.2.zip', pack)).json()) as PackUpload
    assert.deepEqual([up.name, up.type, up.version, up.build, up.mods], ['Cool Pack 1.2', 'neoforge', '1.21.1', '21.1.95', 1])
    const s = await make({ name: up.name, type: up.type, version: up.version, build: up.build, upload: up.id })
    assert.equal((await p.client.waitFor(s.id, 'stopped')).problem, null)
    assert.ok(existsSync(path.join(s.folder, 'libraries/net/neoforged/neoforge/21.1.95')))
    assert.ok(existsSync(path.join(s.folder, 'libraries/tried')), 'the installer was run again after broken downloads')
    assert.equal(read(path.join(s.folder, 'mods', 'a.jar')), 'a')
    assert.equal(read(path.join(s.folder, 'eula.txt')), 'eula=true\n')
    assert.ok(!existsSync(path.join(s.folder, 'run.bat')))
    const props = read(path.join(s.folder, 'server.properties'))
    assert.match(props, new RegExp(`# mine\\nserver-port=${s.port}\\nmotd=Pack night\\ndifficulty=hard`))
    assert.deepEqual(readdirSync(path.join(dataDir, 'uploads')), [], 'the sent file is cleaned up')
    await small(s.id)
    await act(s.id, 'start')
    await p.client.waitFor(s.id, 'running')
    await act(s.id, 'stop')
    await p.client.waitFor(s.id, 'stopped')
  })

  test('datapacks that a Server Pack keeps outside the world are put in the world', async () => {
    const pack = (root = '', kind = 'data/a/function/x.mcfunction') => fakeJar({ [`${root}pack.mcmeta`]: JSON.stringify({ pack: { pack_format: 48, description: 'Hi' } }), [root + kind]: 'say hi' })
    const body = fakeJar({
      'Pack/mods/a.jar': 'a', 'Pack/server.properties': 'level-name=Home\n', 'Pack/variables.txt': 'MINECRAFT_VERSION=1.21.1\nMODLOADER=NeoForge\nMODLOADER_VERSION=21.1.95\n',
      'Pack/datapacks/A.zip': pack(), 'Pack/datapacks/Deep.zip': pack('Deep-1/'), 'Pack/datapacks/more/Open/pack.mcmeta': '{"pack":{"pack_format":48,"description":"Open"}}', 'Pack/datapacks/more/Open/data/a/function/y.mcfunction': 'say y',
      'Pack/datapacks/Look.zip': pack('', 'assets/a/b.png'), 'Pack/world/datapacks/Other.zip': pack(), 'Pack/config/openloader/data/Mine.zip': pack(), 'datapacks/Beside.zip': pack(),
    })
    const res = await fetch(`${p.client.base}/api/uploads/Data.zip`, { method: 'PUT', body: new Uint8Array(body), headers: { 'Content-Type': 'application/octet-stream', cookie: p.client.cookie } })
    const up = (await res.json()) as PackUpload
    const s = await make({ name: up.name, type: up.type, version: up.version, build: up.build, upload: up.id })
    assert.equal((await p.client.waitFor(s.id, 'stopped')).problem, null)
    const names = async () => ((await p.client.call('GET', `/api/servers/${s.id}/datapacks`)).body as DatapackInfo[]).map((x) => x.file).sort()
    const loose = async () => (await p.client.call('GET', `/api/servers/${s.id}/loose-datapacks`)).body as LooseDatapack[]
    assert.deepEqual(await names(), ['A.zip', 'Beside.zip', 'Deep', 'Open', 'Other.zip'])
    assert.ok(existsSync(path.join(s.folder, 'Home', 'datapacks', 'Deep', 'pack.mcmeta')))
    assert.ok(existsSync(path.join(s.folder, 'config', 'openloader', 'data', 'Mine.zip')), 'a mod loads this one itself')
    assert.deepEqual((await loose()).map((l) => [l.file, l.from, /resource pack/.test(l.problem ?? '')]), [['Look.zip', 'datapacks', true]])

    // A server that was made before the panel knew this
    writeFileSync(path.join(s.folder, 'datapacks', 'Late.zip'), pack())
    mkdirSync(path.join(s.folder, 'old', 'datapacks'), { recursive: true })
    writeFileSync(path.join(s.folder, 'old', 'level.dat'), '')
    writeFileSync(path.join(s.folder, 'old', 'datapacks', 'Theirs.zip'), pack())
    assert.deepEqual((await loose()).map((l) => l.file), ['Late.zip', 'Look.zip'], 'another world keeps its own')
    const r = await p.client.call('POST', `/api/servers/${s.id}/loose-datapacks`)
    assert.deepEqual([r.status, r.body.added], [200, ['Late.zip']])
    assert.ok((await names()).includes('Late.zip'))
    assert.deepEqual((await loose()).map((l) => l.file), ['Look.zip'])
  })

  test('a .rar Server Pack works too, also when it is named .zip', async () => {
    const send = async (name: string, file: string) => {
      const r = await fetch(`${p.client.base}/api/uploads/${encodeURIComponent(name)}`, { method: 'PUT', body: new Uint8Array(readFileSync(path.join(import.meta.dirname, 'fake', file))), headers: { 'Content-Type': 'application/octet-stream', cookie: p.client.cookie } })
      return (await r.json()) as PackUpload & { message: string }
    }
    assert.match((await send('a.rar', 'locked.rar')).message, /has a password/)
    assert.match((await send('a.7z', 'pack.rar')).message, /\.zip or \.rar/)
    assert.deepEqual(readdirSync(path.join(dataDir, 'uploads')), [])
    const other = await send('b.zip', 'pack.rar')
    assert.equal(other.build, '21.1.95')
    const up = await send('Night Pack.rar', 'pack.rar')
    assert.deepEqual([up.name, up.type, up.version, up.build, up.mods, up.root], ['Night Pack', 'neoforge', '1.21.1', '21.1.95', 1, 'Pack/'])
    const s = await make({ name: up.name, type: up.type, version: up.version, build: up.build, upload: up.id })
    assert.equal((await p.client.waitFor(s.id, 'stopped')).problem, null)
    assert.equal(read(path.join(s.folder, 'mods', 'a.jar')), 'a')
    assert.equal(read(path.join(s.folder, 'config', 'a.toml')), 'x = 1')
    assert.equal(read(path.join(s.folder, 'โลก', 'ก.txt')), 'hi')
    assert.ok(!existsSync(path.join(s.folder, 'run.bat')))
    rmSync(path.join(dataDir, 'uploads', `${other.id}.zip`))
    assert.deepEqual(readdirSync(path.join(dataDir, 'uploads')), [], 'nothing is left behind')
  })

  test('mods a server does not need are found and turned off together', async () => {
    const s = await make({ name: 'Tidy', type: 'forge', version: '1.21.1' })
    await p.client.waitFor(s.id, 'stopped')
    for (const project of ['needsshader', 'shader', 'minimap', 'maplib', 'lamps', 'recipes', 'balm']) assert.equal((await p.client.call('POST', `/api/servers/${s.id}/modrinth`, { project, what: 'mod' })).status, 200, project)
    const dir = path.join(s.folder, 'mods')
    const says = (id: string, more: string) => writeFileSync(path.join(dir, `${id}.jar`), fakeJar({ 'META-INF/mods.toml': `${more.startsWith('client') ? `${more}\n` : ''}[[mods]]\nmodId="${id}"\ndisplayName="${id}"\n${more.startsWith('[') ? more : ''}` }))
    says('own', 'clientSideOnly=true')
    says('hint', '[[dependencies.hint]]\nmodId="minecraft"\nmandatory=true\nside="CLIENT"\n')
    says('plain', '')
    const at = `/api/servers/${s.id}/unneeded`
    const look = async () => (await p.client.call('GET', at)).body as Unneeded
    const r = await look()
    assert.deepEqual(r.mods.map((m) => [m.name, m.kind, m.ticked]), [
      ['lamps 1.0', 'client', false], ['maplib 1.0', 'client', true], ['minimap 1.0', 'client', true], ['own', 'client', true], ['hint', 'maybe', false], ['recipes 1.0', 'maybe', false],
    ])
    assert.match(r.mods[0]!.why, /add blocks/)
    assert.deepEqual([r.kept, r.unknown, r.offline], [[{ name: 'shader 1.0', by: 'needsshader' }], ['plain'], false])

    const no = await p.client.call('POST', at, { files: ['maplib-1.0.jar'], on: false })
    assert.deepEqual([no.status, no.body.message], [409, 'Nothing was changed, because minimap needs maplib. Keep both or turn both off.'])
    assert.equal((await p.client.call('POST', at, { files: ['own.jar', '../../evil.jar'], on: false })).status, 404)
    assert.ok(existsSync(path.join(dir, 'own.jar')), 'a change that fails halfway is undone')
    const files = r.mods.filter((m) => m.ticked).map((m) => m.file)
    const gone = await p.client.call('POST', at, { files, on: false })
    assert.deepEqual(gone.body.files, files.map((f) => `${f}.disabled`))
    assert.ok(existsSync(path.join(dir, 'minimap-1.0.jar.disabled')) && existsSync(path.join(dir, 'balm-1.0.jar')))
    assert.deepEqual((await look()).mods.map((m) => m.name), ['lamps 1.0', 'hint', 'recipes 1.0'])
    await p.client.call('POST', at, { files: gone.body.files, on: true })
    assert.deepEqual((await look()).mods, r.mods)
  })

  test('an existing server is added without touching its files, and can be taken off the list again', async () => {
    const from = await make({ name: 'Mine', type: 'neoforge', version: '1.21.1' })
    await p.client.waitFor(from.id, 'stopped')
    const old = path.join(tempDir('old server'), 'Old one')
    cpSync(from.folder, old, { recursive: true })
    writeFileSync(path.join(old, 'server.properties'), 'server-port=25999\n')
    const files = () => (readdirSync(old, { recursive: true }) as string[]).sort()
    const before = files()
    const look = await p.client.call('GET', `/api/folders?at=${encodeURIComponent(path.dirname(old))}`)
    assert.deepEqual(look.body.folders.map((f: { name: string; server: boolean }) => [f.name, f.server]), [['Old one', true]])
    const found = await p.client.call('GET', `/api/found?at=${encodeURIComponent(old)}`)
    assert.deepEqual([found.body.type, found.body.version, found.body.build, found.body.eula], ['neoforge', '1.21.1', '21.1.200', true])
    const add = () => p.client.call('POST', '/api/import', { folder: old, name: '', eula: false })
    const s = (await add()).body as ServerInfo
    assert.deepEqual([s.name, s.port, s.imported, s.status], ['Old one', 25999, true, 'stopped'])
    assert.match((await add()).body.message, /already in the panel/)
    await p.client.call('POST', `/api/servers/${s.id}/backups`, { name: 'Kept' })
    assert.equal((await p.client.call('POST', `/api/servers/${s.id}/detach`)).status, 200)
    assert.equal(await p.client.server(s.id), undefined)
    assert.deepEqual(files(), before)
    const again = (await add()).body as ServerInfo
    assert.equal(again.id, s.id)
    assert.equal((await backups(s.id)).list[0]!.name, 'Kept')
    assert.equal((await p.client.call('POST', `/api/servers/${from.id}/detach`)).status, 409)
    for (const bad of ['C:\\', tempDir('empty'), 'relative']) assert.ok((await p.client.call('GET', `/api/found?at=${encodeURIComponent(bad)}`)).status >= 400)
  })

  test('Arclight sets itself up, and keeps mods and plugins apart', async () => {
    assert.deepEqual((await p.client.call('GET', '/api/versions/arclight')).body, ['1.21.1'])
    assert.equal((await p.client.call('POST', '/api/servers', { name: 'x', type: 'arclight', version: '1.21.1', eula: true, build: 'forge' })).status, 400)
    const s = await make({ name: 'Both', type: 'arclight', version: '1.21.1', build: 'fabric', seed: '7' })
    const made = await p.client.waitFor(s.id, 'stopped')
    assert.equal(made.loader, 'fabric')
    const text = (f: string) => readFileSync(path.join(made.folder, f), 'utf8')
    assert.match(text('server.properties'), new RegExp(`server-port=${made.port}[^]*level-seed=7`))
    assert.equal(text('eula.txt'), 'eula=true\n')
    assert.ok(existsSync(path.join(made.folder, 'arclight-fabric-1.21.1-1.0.1-8ec9529.jar')))
    const add = (name: string, jar: Buffer, plugins: boolean) => fetch(`${p.client.base}/api/servers/${s.id}/mods/${name}${plugins ? '?in=plugins' : ''}`, { method: 'PUT', body: new Uint8Array(jar), headers: { 'Content-Type': 'application/octet-stream', cookie: p.client.cookie } })
    const plugin = fakeJar({ 'plugin.yml': 'name: Homes\nversion: 1.0\nmain: x.Homes\n' })
    const mod = fakeJar({ 'fabric.mod.json': '{"schemaVersion":1,"id":"lamps","version":"1.0","name":"Lamps"}' })
    assert.equal((await add('homes.jar', plugin, false)).status, 400)
    assert.equal((await add('lamps.jar', mod, true)).status, 400)
    assert.equal((await add('homes.jar', plugin, true)).status, 200)
    assert.equal((await add('lamps.jar', mod, false)).status, 200)
    assert.ok(existsSync(path.join(made.folder, 'plugins', 'homes.jar')) && existsSync(path.join(made.folder, 'mods', 'lamps.jar')))
    const found = await inspectServer(made.folder)
    assert.deepEqual([found.type, found.version, found.build], ['arclight', '1.21.1', 'fabric-1.0.1'])
    await p.client.call('POST', `/api/servers/${s.id}/start`)
    await p.client.waitFor(s.id, 'running')
    await p.client.call('POST', `/api/servers/${s.id}/stop`)
    await p.client.waitFor(s.id, 'stopped')
  })

  test('mods come from Modrinth with what they need, and friends get a zip', async () => {
    const list = (await p.client.call('GET', '/api/starter/forge/1.21.1')).body as StarterMod[]
    assert.deepEqual(list.map((s) => [s.slug, s.available, s.ticked]), [['ferrite-core', true, true], ['spark', false, false], ['chunky', true, true], ['modernfix', false, false]])
    const s = await make({ name: 'Friends', type: 'forge', version: '1.21.1', starter: ['chunky', 'spark', 'ferrite-core'] })
    await p.client.waitFor(s.id, 'stopped')
    const mods = async () => ((await p.client.call('GET', `/api/servers/${s.id}/mods`)).body as ModInfo[]).map((m) => `${m.name}${m.on ? '' : ' off'}`)
    for (let i = 0; i < 100 && (await p.client.server(s.id))!.job; i++) await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(await mods(), ['chunky'], 'one has no build and one arrived damaged, but the server was made')
    const good = async () => ((await p.client.call('GET', `/api/servers/${s.id}/suggested`)).body as StarterMod[]).map((m) => m.slug)
    assert.deepEqual(await good(), ['ferrite-core'])
    // Known by its ID, whatever it calls itself, and also while it is off
    const odd = path.join((await p.client.server(s.id))!.folder, 'mods', 'odd.jar.disabled')
    writeFileSync(odd, fakeJar({ 'META-INF/mods.toml': '[[mods]]\nmodId="ferritecore"\ndisplayName="Memory Thing"\n' }))
    assert.deepEqual(await good(), [])
    rmSync(odd)
    const said = p.panel.manager.runner(s.id).lines.map((l) => l.text).join('\n')
    assert.match(said, /spark was left out\. Spark has no build for Forge 1\.21\.1/)
    assert.match(said, /ferrite-core was left out\. The downloaded file was damaged/)

    // The first start fails because of the starter set, so it is turned off
    writeFileSync(path.join(s.folder, 'hates-chunky'), '')
    await act(s.id, 'start')
    await p.client.waitFor(s.id, 'running')
    assert.deepEqual(await mods(), ['chunky off'])
    await act(s.id, 'stop')
    await p.client.waitFor(s.id, 'stopped')

    const add = (project: string) => p.client.call('POST', `/api/servers/${s.id}/modrinth`, { project, what: 'mod' })
    assert.match((await add('needsspark')).body.message, /also needs Spark, which has no build.*Nothing was added/)
    assert.deepEqual(await mods(), ['chunky off'])
    assert.equal((await add('waystones')).body.text, 'Added Waystones, Balm.')
    assert.match((await add('balm')).body.message, /Balm is already here/)
    assert.match((await add('hates')).body.message, /Hates and Balm do not work together/)
    assert.equal((await add('serveronly')).status, 200)
    assert.ok(!readdirSync(path.join(s.folder, 'mods')).some((f) => f.endsWith('.part')))
    const found = await p.client.call('GET', `/api/servers/${s.id}/modrinth?q=way&usable=1`)
    assert.deepEqual(found.body.hits.map((h: { name: string; installed: boolean }) => [h.name, h.installed]), [['Waystones', true], ['Balm', true]])
    // The one that is only for the players' own game shows up when it is asked for
    assert.deepEqual((await p.client.call('GET', `/api/servers/${s.id}/modrinth?q=way`)).body.hits.map((h: { name: string; onServer: boolean }) => [h.name, h.onServer]), [['Waystones', true], ['Balm', true], ['Minimap', false]])

    const friends = (await p.client.call('GET', `/api/servers/${s.id}/friends`)).body as FriendMod[]
    assert.deepEqual(friends.map((f) => [f.name, f.include]), [['balm 1.0', true], ['serveronly 1.0', false], ['waystones 1.0', true]])
    const zip = await fetch(`${p.client.base}/api/servers/${s.id}/friends.zip?leave=serveronly-1.0.jar`, { headers: { cookie: p.client.cookie } })
    const file = path.join(tempDir('zip'), 'f.zip')
    writeFileSync(file, Buffer.from(await zip.arrayBuffer()))
    assert.deepEqual((await listZip(file)).map((f) => f.name).sort(), ['READ ME.txt', 'mods/balm-1.0.jar', 'mods/waystones-1.0.jar'])

    // Updates are tried in a copy first
    const at = `/api/servers/${s.id}`
    const { updates, unknown } = (await p.client.call('POST', `${at}/updates`, { what: 'look' })).body as { updates: ModUpdate[]; unknown: number }
    assert.deepEqual([updates.map((u) => [u.name, u.from, u.to]), unknown], [[['balm', '1.0', '2.0']], 0])
    assert.equal((await p.client.call('POST', `${at}/updates`, { what: 'apply' })).status, 409)
    assert.equal((await p.client.call('POST', `${at}/updates`, { what: 'try' })).status, 200)
    const trial = async () => (await p.client.call('GET', `${at}/updates`)).body.trial as Trial
    const t = await until('the trial', async () => ((await trial()).state === 'working' ? null : trial()))
    assert.deepEqual([t.state, t.text], ['good', 'The copy started and stopped as it should.'])
    const copied = await p.client.server(t.copy!)
    assert.equal(copied.name, 'Friends (trying updates)')
    assert.notEqual(copied.port, (await p.client.server(s.id)).port)
    assert.ok(existsSync(path.join(copied.folder, 'mods', 'balm-2.0.jar')))
    assert.ok(existsSync(path.join(s.folder, 'mods', 'balm-1.0.jar')), 'the real server is as it was')
    assert.equal((await p.client.call('POST', `${at}/updates`, { what: 'apply' })).status, 200)
    assert.ok(existsSync(path.join(s.folder, 'mods', 'balm-2.0.jar')) && !existsSync(path.join(s.folder, 'mods', 'balm-1.0.jar')))
    assert.ok((await backups(s.id)).list.some((b) => b.name === 'Before updating mods'))
    assert.equal((await trial()).applied, true)

    // Best settings, and back
    const tools = async () => (await p.client.call('GET', `${at}/tools`)).body as ToolsInfo
    const rows = (await tools()).presets.find((x) => x.id === 'friends')!.rows
    assert.deepEqual(rows.find((r) => r.key === 'inviteOnly'), { key: 'inviteOnly', name: 'Only invited players', why: 'Keeps strangers out when the server is on the internet', from: 'Off', to: 'On', value: 'true', same: false })
    const before = readFileSync(path.join(s.folder, 'server.properties'), 'utf8')
    assert.equal((await p.client.call('POST', `${at}/tools`, { what: 'apply', preset: 'friends', keys: ['inviteOnly', 'simulation', 'memory'] })).status, 200)
    assert.match(readFileSync(path.join(s.folder, 'server.properties'), 'utf8'), /^white-list=true$/m)
    assert.doesNotMatch(readFileSync(path.join(s.folder, 'server.properties'), 'utf8'), /^view-distance/m)
    assert.equal((await tools()).undo!.name, 'Friends online')
    assert.equal((await p.client.call('POST', `${at}/tools`, { what: 'undo' })).status, 200)
    assert.match(readFileSync(path.join(s.folder, 'server.properties'), 'utf8'), /^white-list=$/m)
    assert.ok(readFileSync(path.join(s.folder, 'server.properties'), 'utf8').startsWith(before.trimEnd()))
    assert.equal((await tools()).undo, null)

    // A template has no world, and can be used again and again
    await p.client.call('POST', `${at}/copy`, { name: 'Magic', world: false, as: 'template' })
    const templates = async () => (await p.client.call('GET', '/api/templates')).body as Template[]
    const [tpl] = await until('the template', async () => ((await templates()).length ? templates() : null))
    assert.ok(!((await p.client.call('GET', '/api/servers')).body as ServerInfo[]).some((x) => x.id === tpl!.id))
    const { id: fromTpl } = (await p.client.call('POST', `/api/servers/${tpl!.id}/copy`, { name: 'Magic 1', world: false })).body
    const magic = await p.client.waitFor(fromTpl, 'stopped')
    assert.ok(existsSync(path.join(magic.folder, 'mods', 'balm-2.0.jar')) && !existsSync(path.join(magic.folder, 'world')))
    await p.client.call('DELETE', `/api/templates/${tpl!.id}`)
    assert.equal((await templates()).length, 0)
    assert.ok(((await p.client.call('GET', '/api/trash')).body as TrashInfo[]).some((x) => x.name === 'Magic'))
    const space = (await p.client.call('GET', `${at}/space`)).body as SpaceInfo
    assert.ok(space.rows.every((r) => r.size > 0), JSON.stringify(space.rows))
  })

  test('a world is fitted to the server, and the old one is kept', async () => {
    const s = await make({ name: 'Worlds', type: 'forge', version: '1.21.1' })
    await p.client.waitFor(s.id, 'stopped')
    mkdirSync(path.join(s.folder, 'world'))
    writeFileSync(path.join(s.folder, 'world', 'old.txt'), 'old')
    const send = async (level: Buffer, extra: Record<string, string> = {}) => {
      const zip = fakeJar({ 'Saves/My World/level.dat': level.toString('latin1'), 'Saves/My World/region/r.0.0.mca': 'land', 'Saves/My World/session.lock': 'x', ...extra }, 'latin1')
      const res = await fetch(`${p.client.base}/api/servers/${s.id}/world/w.zip`, { method: 'PUT', body: new Uint8Array(zip), headers: { 'Content-Type': 'application/octet-stream', cookie: p.client.cookie } })
      return { status: res.status, body: (await res.json()) as WorldUpload & { message: string } }
    }
    assert.match((await send(fakeLevel('26.2', []))).body.message, /last played in Minecraft 26\.2.*Make a server with 26\.2/)
    const up = await send(fakeLevel('1.20.1', ['create', 'jei']), { 'Saves/My World_nether/DIM-1/region/r.0.0.mca': 'nether' })
    assert.deepEqual([up.body.name, up.body.version, up.body.older, up.body.missing, up.body.replaces], ['Hill โลก', '1.20.1', true, ['create', 'jei'], true])
    assert.equal((await p.client.call('POST', `/api/servers/${s.id}/world`, { upload: up.body.id })).status, 200)
    assert.equal(read(path.join(s.folder, 'world', 'region', 'r.0.0.mca')), 'land')
    assert.equal(read(path.join(s.folder, 'world', 'DIM-1', 'region', 'r.0.0.mca')), 'nether')
    assert.ok(!existsSync(path.join(s.folder, 'world', 'old.txt')) && !existsSync(path.join(s.folder, 'world', 'session.lock')))
    const [aside] = (await backups(s.id)).list
    assert.equal(aside!.kind, 'aside')
    await p.client.call('PUT', `/api/servers/${s.id}/backups/${aside!.id}/restore`, { what: 'world' })
    assert.equal(read(path.join(s.folder, 'world', 'old.txt')), 'old')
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
    assert.equal((await p.client.call('PATCH', `/api/servers/${paper.id}`, { revive: false })).status, 200)
    await say(paper.id, 'crash')
    assert.match((await p.client.waitFor(paper.id, 'stopped')).problem!, /closed by itself \(code 3\)/)
    writeFileSync(path.join(paper.folder, 'fail-start'), '')
    await act(paper.id, 'start')
    await until('the reason', async () => /ran out of memory/.test((await p.client.server(paper.id)).problem ?? ''))
    rmSync(path.join(paper.folder, 'fail-start'))
    const { crash } = (await p.client.call('GET', `/api/servers/${paper.id}/crash`)).body as { crash: Crash }
    assert.deepEqual([crash.during, crash.memory, crash.suspects, crash.missing], ['starting', 3, [], []])
    // The next problem must not be blamed on the one above
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    await say(paper.id, 'crash')
    assert.match((await p.client.waitFor(paper.id, 'stopped')).problem!, /closed by itself \(code 3\)/)
  })

  test('a text for an AI chat holds the errors and nothing private', async () => {
    const url = `/api/servers/${paper.id}/report`
    assert.equal((await fetch(`${p.client.base}${url}`)).status, 401)
    mkdirSync(path.join(paper.folder, 'logs'), { recursive: true })
    const at = '[12:00:00] [Server thread/'
    const log = path.join(paper.folder, 'logs', 'latest.log')
    writeFileSync(log, [
      `${at}INFO]: Starting minecraft server version 1.21.1`, `${at}ERROR]: Could not load thing 1`, 'java.lang.IllegalStateException: bad', ...Array.from({ length: 40 }, (_, i) => `\tat some.mod.Thing.run${i}(Thing.java:${i})`), 'Caused by: java.io.IOException: the real reason',
      ...Array.from({ length: 50 }, (_, i) => `${at}ERROR]: Broken recipe ${i}`), `${at}WARN]: Can't keep up`,
      `${at}INFO]: Mira[/203.0.113.9:50123] logged in with entity id 5`, `${at}INFO]: Mira[/[2001:db8:0:1::5]:50123] logged in`, `${at}INFO]: <Mira> my secret plan`, `${at}INFO]: [Not Secure] <Mira> another plan`,
      `${at}INFO]: Loading C:\\Users\\Somchai\\x with jei 15.20.0.106 (jei), version 2.3.4.5`, `${at}INFO]: Banned 198.51.100.7: bye`, `${at}INFO]: rcon.password=hunter2`,
    ].join('\r\n'))
    const { text, errors } = (await p.client.call('GET', url)).body as Report
    assert.equal(errors, 2)
    for (const want of ['Minecraft 1.21.1, paper', 'the real reason', '(said 50 times)', "Can't keep up", 'closed by itself (code 3)', 'Mira[/[IP hidden]:50123] logged in', 'jei 15.20.0.106', 'version 2.3.4.5', 'Banned [IP hidden]', '12:00:00', 'C:\\Users\\me\\x']) assert.ok(text.includes(want), want)
    for (const no of ['203.0.113', '198.51', '2001:db8', 'secret plan', 'another plan', 'Somchai', 'hunter2', 'run30(']) assert.ok(!text.includes(no), no)
    writeFileSync(log, Array.from({ length: 3000 }, (_, i) => `${at}ERROR]: ${String.fromCharCode(97 + (i % 26), 97 + (Math.floor(i / 26) % 26), 97 + Math.floor(i / 676))} ${'x'.repeat(300)}`).join('\n'))
    assert.ok(((await p.client.call('GET', url)).body as Report).text.length < 40_000)
    rmSync(log)
  })

  test('a server starts again after a crash, but not for ever', async () => {
    await p.client.call('PATCH', `/api/servers/${paper.id}`, { revive: true })
    assert.equal((await p.client.call('DELETE', `/api/servers/${paper.id}/crashed`)).status, 200)
    p.panel.manager['entries'].get(paper.id)!.crashes = []
    const heard: string[] = []
    p.panel.manager.on('crashed', (c) => heard.push(`${c.name} ${c.again} ${c.often}`))
    await act(paper.id, 'start')
    for (let i = 0; i < 3; i++) {
      await p.client.waitFor(paper.id, 'running')
      // An orderly end, but not one that was asked for
      await say(paper.id, i ? 'crash' : 'crash politely')
      await until('the crash', async () => heard.length === i + 1)
    }
    const on = await p.client.waitFor(paper.id, 'running')
    assert.ok(on.crashed)
    const { past } = (await p.client.call('GET', `/api/servers/${paper.id}/crashed`)).body
    assert.match(past.crash.problem, /closed by itself \(code 3\)/)
    await say(paper.id, 'crash')
    await until('it to stay off', async () => heard.length === 4)
    await new Promise((r) => setTimeout(r, 400))
    assert.equal((await p.client.server(paper.id)).status, 'stopped')
    assert.deepEqual(heard, [...Array(3).fill(`${on.name} true false`), `${on.name} false true`])
  })

  test('Discord gets a message, and its address stays a secret', async () => {
    const secret = 'a'.repeat(68)
    for (const bad of ['http://discord.com/api/webhooks/123456789/' + secret, 'https://discord.com.evil.net/api/webhooks/123456789/' + secret, 'https://evil.net/']) {
      assert.equal((await p.client.call('PUT', '/api/alerts', { address: bad })).status, 400)
    }
    const on = await p.client.call('PUT', '/api/alerts', { address: `https://discord.com/api/webhooks/123456789/${secret}` })
    assert.deepEqual(on.body, { on: true, last: null, problem: null })
    const sent = await p.client.call('POST', '/api/alerts')
    assert.ok(sent.body.last)
    assert.ok(!JSON.stringify(sent.body).includes(secret))
    assert.deepEqual([web.posts[0]!.url, web.posts[0]!.body.allowed_mentions], [`/api/webhooks/123456789/${secret}`, { parse: [] }])
    // Once when it gets low, and again only after it was fine
    for (const free of [50, 9, 8, 12, 9, 20, 9]) p.panel.manager.alerts.space(free)
    p.panel.manager.emit('crashed', { name: 'Home', problem: 'It broke.', again: true, often: false })
    await until('the messages', async () => web.posts.length === 4)
    assert.match(web.posts[1]!.body.content, /9\.0 GB left/)
    assert.equal(web.posts[3]!.body.content, '**Home** crashed. It broke.\nIt is being started again.')
    await p.client.call('PUT', '/api/alerts', { address: `https://discord.com/api/webhooks/404000/${secret}` })
    assert.match((await p.client.call('POST', '/api/alerts')).body.problem, /no longer knows/)
    assert.equal((await p.client.call('PUT', '/api/alerts', { address: '' })).body.on, false)
  })

  test('the panel can open with Windows', async () => {
    const file = path.join(dataDir, 'startup', 'mc-panel.cmd')
    assert.deepEqual((await p.client.call('GET', '/api/startup')).body, { can: true, on: false, file: null })
    assert.deepEqual((await p.client.call('PUT', '/api/startup', { on: true })).body, { can: true, on: true, file })
    assert.ok(readFileSync(file, 'utf8').includes('start.bat'))
    assert.equal((await p.client.call('PUT', '/api/startup', { on: false })).body.on, false)
    assert.ok(!existsSync(file))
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

  const backups = async (id: string) => (await p.client.call('GET', `/api/servers/${id}/backups`)).body as Backups
  const world = (s: ServerInfo, ...f: string[]) => path.join(s.folder, 'world', ...f)

  test('a backup of a running server is taken after a full save, and saving is turned on again', async () => {
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    await say(paper.id, 'build house')
    await until('the build', () => existsSync(world(paper, 'region', 'r.0.0.mca')))
    // A player cannot fake the answer the panel waits for
    await say(paper.id, 'say Saved the game')
    const res = await p.client.call('POST', `/api/servers/${paper.id}/backups`, { name: 'House' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const { list } = await backups(paper.id)
    assert.deepEqual(list.map((b) => [b.name, b.kind, b.what, b.there]), [['House', 'user', 'all', true]])
    const row = p.panel.manager.backups.find(paper.id, list[0]!.id)
    const inside = (await listZip(row.path)).map((i) => i.name)
    for (const f of ['world/level.dat', 'world/region/r.0.0.mca', 'world/flushed', 'server.properties']) assert.ok(inside.includes(f), f)
    assert.ok(!inside.some((f) => /session\.lock|\.jar$/.test(f)))
    await say(paper.id, 'saving')
    await until('saving to be on', () => lines(paper.id).some((l) => l.endsWith('saving is true')))
    assert.equal((await p.client.call('PUT', `/api/servers/${paper.id}/backups/${row.id}/restore`, { what: 'all' })).status, 409, 'not while it is on')
  })

  test('a server that does not confirm the save gives no backup, and stopping gives up a backup', async () => {
    writeFileSync(path.join(paper.folder, 'never-saves'), '')
    const making = p.client.call('POST', `/api/servers/${paper.id}/backups`, { name: '' })
    await until('the backup to begin', async () => (await p.client.server(paper.id)).job)
    assert.equal((await p.client.call('POST', `/api/servers/${paper.id}/backups`, { name: '' })).status, 409, 'one at a time')
    await act(paper.id, 'stop')
    assert.equal((await making).status, 409)
    assert.equal((await p.client.waitFor(paper.id, 'stopped')).problem, null)
    assert.ok(lines(paper.id).lastIndexOf('save-on') > lines(paper.id).lastIndexOf('save-off'), 'saving is turned on again before the stop')
    rmSync(path.join(paper.folder, 'never-saves'))
    assert.equal((await backups(paper.id)).list.length, 1)
    assert.ok(!readdirSync(path.join(dataDir, 'backups', paper.id)).some((f) => f.endsWith('.part')))
  })

  test('a restore puts everything back and keeps what was there, which can be put back too', async () => {
    const [b] = (await backups(paper.id)).list
    const restore = (id: string, what: string) => p.client.call('PUT', `/api/servers/${paper.id}/backups/${id}/restore`, { what })
    writeFileSync(world(paper, 'region', 'r.0.0.mca'), 'ruin')
    writeFileSync(world(paper, 'new.dat'), 'new')
    mkdirSync(path.join(paper.folder, 'plugins'), { recursive: true })
    writeFileSync(path.join(paper.folder, 'plugins', 'x.jar'), 'x')
    assert.equal((await restore(b!.id, 'world')).status, 200)
    assert.equal(read(world(paper, 'region', 'r.0.0.mca')), 'house')
    assert.ok(!existsSync(world(paper, 'new.dat')))
    assert.ok(existsSync(path.join(paper.folder, 'plugins', 'x.jar')), 'the world only')
    assert.equal((await restore(b!.id, 'all')).status, 200)
    assert.ok(!existsSync(path.join(paper.folder, 'plugins')), 'everything')

    const aside = (await backups(paper.id)).list.filter((x) => x.kind === 'aside')
    assert.deepEqual(aside.map((x) => x.what), ['all', 'world'])
    assert.equal((await restore(aside[1]!.id, 'world')).status, 200)
    assert.equal(read(world(paper, 'region', 'r.0.0.mca')), 'ruin')
    assert.ok(existsSync(world(paper, 'new.dat')))
    assert.equal((await restore(aside[0]!.id, 'all')).status, 200)
    assert.ok(existsSync(path.join(paper.folder, 'plugins', 'x.jar')))
  })

  test('a damaged backup changes nothing, and a restore that fails halfway is undone', async () => {
    const b = (await backups(paper.id)).list.find((x) => x.kind === 'user')!
    const row = p.panel.manager.backups.find(paper.id, b.id)
    const good = readFileSync(row.path)
    const before = readdirSync(paper.folder).sort()
    writeFileSync(row.path, Buffer.concat([good.subarray(0, good.length - 30), Buffer.alloc(30)]))
    const res = await p.client.call('PUT', `/api/servers/${paper.id}/backups/${b.id}/restore`, { what: 'all' })
    assert.match(res.body.message, /damaged/)
    writeFileSync(row.path, good)
    assert.deepEqual(readdirSync(paper.folder).sort(), before)
    assert.equal(read(world(paper, 'region', 'r.0.0.mca')), 'house')
    if (process.platform === 'win32') {
      // Windows will not move a folder while a program is working inside it
      const busy = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: path.join(paper.folder, 'plugins'), stdio: 'ignore' })
      await new Promise((r) => setTimeout(r, 300))
      const half = await p.client.call('PUT', `/api/servers/${paper.id}/backups/${b.id}/restore`, { what: 'all' })
      assert.equal(half.status, 409, JSON.stringify(half.body))
      assert.ok(existsSync(world(paper, 'level.dat')))
      assert.ok(existsSync(path.join(paper.folder, 'plugins', 'x.jar')))
      busy.kill()
      await new Promise((r) => busy.once('close', r))
    }
  })

  test('changing plugins makes one backup first, and only after the server was played', async () => {
    const put = (name: string) =>
      fetch(`${p.client.base}/api/servers/${paper.id}/mods/${name}`, {
        method: 'PUT', body: new Uint8Array(fakeJar({ 'plugin.yml': `name: ${name}\n` })), headers: { 'Content-Type': 'application/octet-stream', cookie: p.client.cookie },
      })
    const count = async () => (await backups(paper.id)).list.filter((b) => b.kind === 'change').length
    assert.deepEqual((await Promise.all([put('a.jar'), put('b.jar'), put('c.jar')])).map((r) => r.status), [200, 200, 200])
    const once = await count()
    assert.ok(once <= 1)
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    await act(paper.id, 'stop')
    await p.client.waitFor(paper.id, 'stopped')
    await Promise.all([put('d.jar'), put('e.jar')])
    await put('f.jar')
    assert.equal(await count(), once + 1)
  })

  test('only automatic backups are cleaned up', async () => {
    const m = p.panel.manager
    const kinds = async () => (await backups(paper.id)).list.map((b) => b.kind)
    const before = (await kinds()).filter((k) => k !== 'scheduled').length
    const row = (await p.client.server(paper.id)) as unknown as ServerRow
    for (let i = 0; i < 3; i++) {
      await m.backups.make({ ...row, build: null } as ServerRow, m.runner(paper.id), 'scheduled', 'Automatic', 'world', { signal: new AbortController().signal, step() {} })
    }
    await m.backups.prune(paper.id, 2)
    assert.equal((await kinds()).filter((k) => k === 'scheduled').length, 2)
    assert.equal((await kinds()).filter((k) => k !== 'scheduled').length, before)
  })

  test('settings are saved, wait while the server is on, and can be undone', async () => {
    const url = (f: string) => `/api/servers/${paper.id}/config?file=${encodeURIComponent(f)}`
    const id = (k: string) => JSON.stringify([k])
    const get = async (f = 'server.properties') => (await p.client.call('GET', url(f))).body as ConfigFile
    const put = async (b: object, f = 'server.properties') => p.client.call('PUT', url(f), b)
    const props = () => read(path.join(paper.folder, 'server.properties'))
    mkdirSync(path.join(paper.folder, 'config', 'deep'), { recursive: true })
    writeFileSync(path.join(paper.folder, 'config', 'deep', 'a.json'), '{"chunkSpeed": 3, "apiToken": "s3cret"}')
    const files = ((await p.client.call('GET', `/api/servers/${paper.id}/configs`)).body as ConfigItem[]).map((f) => f.file)
    assert.ok(files.includes('config/deep/a.json') && files.includes('server.properties') && !files.some((f) => /eula|ops\.json/.test(f)))
    const find = async (q: string) => ((await p.client.call('GET', `/api/servers/${paper.id}/configs/search?q=${encodeURIComponent(q)}`)).body as ConfigFound[]).map((f) => [f.file, f.mod, f.named, f.hits.map((h) => h.value)])
    assert.deepEqual(await find('chunk speed'), [['config/deep/a.json', null, false, ['3']]])
    // The file of the plugin that was meant comes before one that only mentions it
    mkdirSync(path.join(paper.folder, 'plugins', 'homes'), { recursive: true })
    writeFileSync(path.join(paper.folder, 'plugins', 'homes.jar'), fakeJar({ 'plugin.yml': 'name: Homes\n' }))
    writeFileSync(path.join(paper.folder, 'plugins', 'homes', 'config.yml'), 'cooldown: 7\nhint: homes are safe\n')
    writeFileSync(path.join(paper.folder, 'config', 'deep', 'b.json'), '{"note": "homes", "cooldown": 1}')
    assert.deepEqual(await find('homes'), [['plugins/homes/config.yml', 'Homes', true, []], ['config/deep/b.json', null, false, ['homes']]])
    assert.deepEqual(await find('homes cooldown'), [['plugins/homes/config.yml', 'Homes', false, ['7']]])
    assert.ok(!JSON.stringify([(await p.client.call('GET', `/api/servers/${paper.id}/configs/search?q=token`)).body, await get('config/deep/a.json')]).includes('s3cret'))
    for (const f of ['../x.txt', 'eula.txt', 'C:/Windows/win.ini', 'config/deep/../../eula.txt']) assert.equal((await p.client.call('GET', url(f))).status, 404, f)

    const first = await get()
    assert.equal((await put({ hash: first.hash, changes: [{ id: id('motd'), value: 'One' }] })).status, 200)
    assert.match(props(), /motd=One/)
    assert.equal((await put({ hash: first.hash, changes: [{ id: id('motd'), value: 'Two' }] })).status, 409, 'someone else changed it')
    assert.equal((await put({ hash: (await get('config/deep/a.json')).hash, text: '{oops' }, 'config/deep/a.json')).status, 400)

    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    assert.deepEqual((await put({ hash: (await get()).hash, changes: [{ id: id('motd'), value: 'Three' }] })).body, { waits: true })
    const waiting = await get()
    assert.deepEqual([waiting.held, waiting.entries!.find((e) => e.key === 'motd')!.value], [true, 'Three'])
    assert.match(props(), /motd=One/, 'not while it is on')
    // The server writes the file again before it stops
    writeFileSync(path.join(paper.folder, 'server.properties'), `${props()}added-by-game=1\n`)
    await act(paper.id, 'restart')
    await p.client.waitFor(paper.id, 'starting')
    await p.client.waitFor(paper.id, 'running')
    assert.match(props(), /motd=Three[^]*added-by-game=1/)
    await act(paper.id, 'stop')
    await p.client.waitFor(paper.id, 'stopped')
    await p.client.call('POST', url('server.properties').replace('/config?', '/config/undo?'))
    assert.match(props(), /motd=One/)
  })

  test('the console suggests commands of this server, and knows who is on', async () => {
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    const say = (command: string) => p.client.call('POST', `/api/servers/${paper.id}/command`, { command })
    const online = async (names: string) => {
      for (let i = 0; i < 100; i++) {
        const got = (await p.client.server(paper.id))!.online.map((o) => o.name).join()
        if (got === names) return
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.fail(`never saw ${names} online`)
    }
    const from = p.panel.manager.runner(paper.id).lines.length
    await say('join Steve')
    await say('join .Alex')
    await online('Steve,.Alex')
    const of = async (text: string) => ((await p.client.call('GET', `/api/servers/${paper.id}/suggest?text=${encodeURIComponent(text)}`)).body as Suggestion[]).map((s) => s.text || s.hint)
    assert.deepEqual(await of('w'), ['whitelist'])
    assert.deepEqual(await of('/'), ['execute', 'gamemode', 'spark', 'whitelist'])
    assert.deepEqual(await of('whitelist '), ['on', 'off', 'add'])
    assert.deepEqual(await of('whitelist o'), ['on', 'off'])
    assert.deepEqual(await of('whitelist add s'), ['Steve'])
    assert.deepEqual(await of('gamemode c'), ['creative'])
    assert.deepEqual(await of('gamemode creative st'), ['Steve'])
    assert.deepEqual(await of('execute if block '), ['<pos>'])
    assert.deepEqual(await of('execute if block 1 ~ '), ['<x y z>'])
    assert.deepEqual(await of('execute if block 1 ~ -3 stone '), ['run', 'if'])
    assert.deepEqual(await of('execute if block 1 ~ -3 stone run wh'), ['whitelist'])
    assert.deepEqual(await of('nothing here'), [])
    assert.ok(!p.panel.manager.runner(paper.id).lines.slice(from).some((l) => /whitelist \(on|panel-end|uuids|Unknown/.test(l.text)), 'the questions stay out of the console')
    await say('leave Steve')
    await online('.Alex')
    await act(paper.id, 'stop')
    await p.client.waitFor(paper.id, 'stopped')
    await online('')
  })

  test('players are listed, invited and banned, and get their lost items back', async () => {
    const at = `/api/servers/${paper.id}/players`
    const get = async () => (await p.client.call('GET', at)).body as Players
    const someone = async (uuid: string) => (await get()).players.find((x) => x.uuid === uuid)
    assert.equal((await p.client.server(paper.id)).status, 'stopped')

    // While it is off, the lists are files
    assert.equal((await p.client.call('POST', at, { name: 'bad name; stop' })).status, 400)
    assert.equal((await p.client.call('POST', at, { name: 'Nobody_1' })).status, 404)
    assert.equal((await p.client.call('POST', at, { name: 'Notch_2' })).status, 200)
    const notch = '11111111-2222-3333-4444-555555555555'
    assert.equal((await someone(notch))!.invited, true)
    assert.equal((await p.client.call('POST', `${at}/${notch}`, { what: 'ban', more: 'Was\nrude' })).status, 200)
    assert.equal((await someone(notch))!.banned, 'Was rude')
    await p.client.call('POST', `${at}/${notch}`, { what: 'unban' })
    await p.client.call('POST', `${at}/${notch}`, { what: 'uninvite' })
    assert.equal(await someone(notch), undefined)
    assert.equal((await p.client.call('POST', `${at}/${notch}`, { what: 'op' })).status, 404)
    await p.client.call('PUT', at, { inviteOnly: true })
    assert.equal((await get()).inviteOnly, true)

    // Lost items
    const mira = '00000000-0000-0000-0000-000000000000'
    const file = path.join(paper.folder, 'world', 'playerdata', `${mira}.dat`)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, fakePlayer('minecraft:diamond', 9))
    await p.client.call('POST', `/api/servers/${paper.id}/backups`, { name: 'Rich' })
    writeFileSync(file, fakePlayer('minecraft:dirt', 1))
    const points = async () => (await p.client.call('GET', `${at}/${mira}/points`)).body as PlayerPoint[]
    const rich = (await points())[0]!
    assert.deepEqual([rich.items[0]!.name, rich.items[0]!.count, rich.level], ['Diamond', 9, 7])

    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    await p.client.call('POST', `/api/servers/${paper.id}/command`, { command: 'join Mira' })
    await until('Mira', async () => (await someone(mira))?.online)
    const d = (await p.client.call('GET', `${at}/${mira}`)).body as PlayerDetails
    assert.deepEqual(d.pos, [2, 64, -20])
    assert.deepEqual(d.items.map((i) => [i.name, i.count, i.from, i.called]), [['Stone', 3, null, null], ['Wrench', 1, 'Create', "It's mine"]])
    assert.equal((await p.client.call('POST', `${at}/${mira}/points`, { backup: rich.backup })).status, 409)
    assert.match((await p.client.call('POST', at, { name: 'Friend_9' })).body.text, /Added Friend_9/)
    assert.match((await p.client.call('POST', `${at}/${mira}`, { what: 'kick' })).body.message, /No player was found/)
    assert.equal((await p.client.call('POST', `${at}/${mira}`, { what: 'mode', more: 'creative @a' })).status, 400)
    assert.deepEqual((await p.client.call('GET', `/api/servers/${paper.id}/health`)).body.health, { tps: 12.5, ms: 80 })

    // The server may stay on, as long as she is not
    await p.client.call('POST', `/api/servers/${paper.id}/command`, { command: 'leave Mira' })
    await until('Mira to go', async () => !(await someone(mira))?.online)
    assert.equal((await p.client.call('POST', `${at}/${mira}/points`, { backup: rich.backup })).status, 200)
    assert.equal(((await p.client.call('GET', `${at}/${mira}`)).body as PlayerDetails).items[0]!.name, 'Diamond')
    assert.equal(readdirSync(path.join(paper.folder, '_aside', 'players')).length, 1)
    await act(paper.id, 'stop')
    await p.client.waitFor(paper.id, 'stopped')
    await p.client.call('PUT', at, { inviteOnly: false })
  })

  test('land is made ahead, waits for players, and shows on the map', async () => {
    const at = `/api/servers/${paper.id}/land`
    const look = async () => (await p.client.call('GET', at)).body as Land
    const say = (command: string) => p.client.call('POST', `/api/servers/${paper.id}/command`, { command })
    const state = (want: string) => until(want, async () => (await look()).job?.state === want)
    const area = { dim: 'minecraft:overworld', x: 0, z: 0, radius: 300, radiusZ: 200, shape: 'ellipse', order: 'spiral', calm: true, off: true }
    const regions = path.join(paper.folder, 'world', 'region')
    mkdirSync(regions, { recursive: true })
    const file = Buffer.alloc(8192)
    file.writeUInt32BE((2 << 8) | 1, 33 * 4)
    writeFileSync(path.join(regions, 'r.-1.2.mca'), file)
    writeFileSync(path.join(regions, 'notes.txt'), 'x')
    const map = await look()
    assert.deepEqual(map.regions.map((r) => [r.x, r.z]), [[-1, 2]])
    const bits = Buffer.from(map.regions[0]!.saved, 'base64')
    assert.deepEqual([bits[4], bits.reduce((n, b) => n + (b ? 1 : 0), 0)], [2, 1])
    await until('a picture', async () => (await look()).regions[0]!.picture)
    const res = await fetch(`${p.client.base}${at}/picture?dim=minecraft:overworld&x=-1&z=2`, { headers: { cookie: p.client.cookie } })
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('latin1', 1, 4), 'PNG')
    assert.notEqual((await p.client.call('GET', `${at}/picture?dim=${encodeURIComponent('../..')}&x=-1&z=2`)).status, 200)

    assert.equal((await p.client.call('POST', at, { what: 'start', area })).status, 409)
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    assert.equal((await p.client.call('POST', at, { what: 'start', area: { ...area, dim: 'x; stop' } })).status, 400)
    assert.equal((await p.client.call('POST', at, { what: 'start', area: { ...area, shape: 'square\nstop' } })).status, 400)
    assert.equal((await p.client.call('POST', at, { what: 'start', area })).status, 200)
    assert.equal(read(path.join(paper.folder, 'chunky-said')), 'chunky shape ellipse, chunky radius 300 200, chunky pattern spiral')
    await until('progress', async () => (await look()).job?.percent === 14)
    await say('join Mira')
    await state('calm')
    await say('leave Mira')
    await state('run')
    // A player cannot fake it in chat
    await say('say [Chunky] Task finished for minecraft:overworld.')
    await p.client.call('POST', at, { what: 'pause' })
    assert.equal((await look()).job!.state, 'pause')
    await p.client.call('POST', at, { what: 'resume' })
    await say('chunky-done')
    await p.client.waitFor(paper.id, 'stopped')
    assert.equal((await look()).job!.state, 'done')
  })

  test('the newest backup is also copied somewhere else, and checked there', async () => {
    const other = tempDir('other drive')
    const info = async () => (await p.client.call('GET', '/api/copies')).body as CopyInfo
    const settled = async () => {
      await p.panel.manager.copies.run()
      return info()
    }
    assert.match((await p.client.call('PUT', '/api/copies', { folder: path.join(other, 'a', '\0') })).body.message, /cannot|full path|not/i)
    assert.equal((await p.client.call('PUT', '/api/copies', { folder: other })).status, 200)
    assert.equal((await p.client.call('POST', `/api/servers/${paper.id}/backups`, { name: 'Twice' })).status, 200)
    const done = await settled()
    assert.equal(done.problem, null)
    assert.equal(done.last!.server, paper.name)
    const first = (await backups(paper.id)).list[0]!
    assert.ok(first.copied)
    const copies = () => (readdirSync(other, { recursive: true }) as string[]).filter((f) => f.endsWith('.zip'))
    const mine = copies().filter((f) => f.includes(paper.id.slice(0, 8)) && f.endsWith(path.basename(p.panel.manager.backups.find(paper.id, first.id).path)))
    assert.equal(mine.length, 1)
    assert.deepEqual(readFileSync(path.join(other, mine[0]!)), readFileSync(p.panel.manager.backups.find(paper.id, first.id).path))
    assert.ok(!(readdirSync(other, { recursive: true }) as string[]).some((f) => f.endsWith('.part')))

    // The other drive goes away
    rmSync(other, { recursive: true })
    writeFileSync(other, 'not a folder any more')
    await p.client.call('POST', `/api/servers/${paper.id}/backups`, { name: 'Alone' })
    assert.match((await settled()).problem!, /could not be reached/)
    rmSync(other)
    mkdirSync(other)
    await p.panel.manager.copies.run(true)
    assert.equal((await info()).problem, null)
    assert.ok((await backups(paper.id)).list[0]!.copied)
    await p.client.call('PUT', '/api/copies', { folder: '' })
    assert.equal((await info()).folder, null)
  })

  test('datapacks are added, ordered and turned off, also while the server is on', async () => {
    const url = `/api/servers/${paper.id}/datapacks`
    const pack = (files: Record<string, string>, meta: object = { pack_format: 48, description: [{ text: 'Hi ' }, 'there'] }, root = '') =>
      fakeJar(Object.fromEntries([[`${root}pack.mcmeta`, JSON.stringify({ pack: meta })], ...Object.entries(files).map(([k, v]) => [root + k, v])]))
    const add = async (name: string, body: Buffer) => {
      const res = await fetch(`${p.client.base}${url}/${encodeURIComponent(name)}`, { method: 'PUT', body: new Uint8Array(body), headers: { 'Content-Type': 'application/octet-stream', cookie: p.client.cookie } })
      return (await res.json()) as { text?: string; message?: string }
    }
    const live = { 'data/a/function/x.mcfunction': 'say hi' }
    const packs = async () => ((await p.client.call('GET', url)).body as DatapackInfo[])
    const names = async () => (await packs()).map((x) => `${x.name}${x.on ? '' : ' off'}${x.waits ? ' waits' : ''}`)
    const enabled = async () => {
      const n = p.panel.manager.runner(paper.id).lines.length
      await p.client.call('POST', `/api/servers/${paper.id}/command`, { command: 'datapack list enabled' })
      await new Promise((r) => setTimeout(r, 300))
      return [...p.panel.manager.runner(paper.id).lines.slice(n).map((l) => l.text).join().matchAll(/file\/(.+?) \(world/g)].map((m) => m[1])
    }
    assert.match((await add('A.zip', pack(live))).text!, /next time/)
    assert.match((await add('Deep.zip', pack(live, undefined, 'Deep-1.0/'))).text!, /next time/)
    assert.ok(existsSync(path.join(paper.folder, 'world', 'datapacks', 'Deep', 'pack.mcmeta')))
    assert.equal((await packs()).find((x) => x.name === 'A')!.description, 'Hi there')
    assert.match((await add('mod.zip', fakeJar({ 'fabric.mod.json': '{}' }))).message!, /mod or plugin/)
    assert.match((await add('look.zip', fakeJar({ 'pack.mcmeta': '{}', 'assets/x/a.png': '' }))).message!, /resource pack/)
    assert.match((await add('A.zip', pack(live))).message!, /already here/)
    assert.deepEqual(await names(), ['Deep', 'A'])

    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    await new Promise((r) => setTimeout(r, 500))
    assert.deepEqual(await enabled(), ['A.zip', 'Deep'], 'the top one is loaded last')
    await p.client.call('POST', url, { order: ['A.zip', 'Deep'] })
    assert.deepEqual(await enabled(), ['Deep', 'A.zip'])
    assert.equal((await add('B.zip', pack(live))).text, 'It is on.')
    assert.match((await add('Half.zip', pack({ 'data/half/recipe/x.json': '{' }))).text!, /one part of it did not load/)
    assert.match((await add('Refused.zip', pack(live))).message!, /refused Refused\.zip/)
    assert.match((await add('Ench.zip', pack({ 'data/a/enchantment/x.json': '{}' }))).text!, /after a restart/)
    assert.match((await add('Land.zip', pack({ 'data/a/worldgen/biome/x.json': '{}' }))).message!, /Stop the server first/)
    assert.equal((await p.client.call('PATCH', `${url}/A.zip`, { on: false })).body.text, 'Turned off.')
    assert.deepEqual(await names(), ['Ench waits', 'Half', 'B', 'Deep', 'Refused off', 'A off'])
    await act(paper.id, 'stop')
    await p.client.waitFor(paper.id, 'stopped')
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    assert.ok(existsSync(path.join(paper.folder, 'world', 'datapacks-off', 'A.zip')), 'moved once the game let go of it')
    assert.deepEqual(await names(), ['Ench', 'Half', 'B', 'Deep', 'Refused off', 'A off'])
    await act(paper.id, 'stop')
    await p.client.waitFor(paper.id, 'stopped')
    assert.equal((await p.client.call('PATCH', `${url}/${encodeURIComponent('../x')}`, { on: false })).status, 404)

    // Deleting: a folder, one that was turned off, and one whose file is still in the folder of the ones that are on
    const del = (file: string) => p.client.call('DELETE', `${url}/${encodeURIComponent(file)}`)
    assert.equal((await del('../x')).status, 404)
    assert.equal((await del('../../server.properties')).status, 404)
    await act(paper.id, 'start')
    await p.client.waitFor(paper.id, 'running')
    await new Promise((r) => setTimeout(r, 500))
    assert.match((await del('Deep')).body.message, /Stop the server first/)
    await p.client.call('PATCH', `${url}/B.zip`, { on: false })
    await act(paper.id, 'stop')
    await p.client.waitFor(paper.id, 'stopped')
    assert.ok(existsSync(path.join(paper.folder, 'world', 'datapacks', 'B.zip')))
    for (const file of ['Deep', 'A.zip', 'B.zip']) assert.equal((await del(file)).status, 200, file)
    for (const file of ['Deep', 'A.zip', 'B.zip']) for (const dir of ['datapacks', 'datapacks-off']) assert.ok(!existsSync(path.join(paper.folder, 'world', dir, file)), `${dir}/${file}`)
    assert.deepEqual(await names(), ['Ench', 'Half', 'Refused off'])
    assert.ok(!readdirSync(path.join(paper.folder, '_aside')).some((f) => f.startsWith('.new-')))
  })

  test('a new world is made in the same server, and the old one can come back', async () => {
    const s = await make({ name: 'Again', seed: '12345' })
    await p.client.waitFor(s.id, 'stopped')
    await act(s.id, 'start')
    await p.client.waitFor(s.id, 'running')
    const url = `/api/servers/${s.id}/new-world`
    assert.equal((await p.client.call('POST', url, { seed: '', datapacks: true })).status, 409, 'not while it is on')
    // A seed that waits for the next start, and land that is still being made
    const props = `/api/servers/${s.id}/config?file=server.properties`
    const { hash } = (await p.client.call('GET', props)).body as ConfigFile
    assert.deepEqual((await p.client.call('PUT', props, { hash, changes: [{ id: JSON.stringify(['level-seed']), value: '999' }] })).body, { waits: true })
    const job = async () => ((await p.client.call('GET', `/api/servers/${s.id}/land`)).body as Land).job
    assert.equal((await p.client.call('POST', `/api/servers/${s.id}/land`, { what: 'start', area: { dim: 'minecraft:overworld', x: 0, z: 0, radius: 300, radiusZ: 300, shape: 'square', order: 'region', calm: false, off: false } })).status, 200)
    await act(s.id, 'stop')
    await p.client.waitFor(s.id, 'stopped')
    const at = (...parts: string[]) => path.join(s.folder, ...parts)
    for (const [file, text] of [['world/old.txt', 'old'], ['world_nether/old.txt', 'nether'], ['world/serverconfig/a.toml', 'x = 1'], ['world/datapacks/P/pack.mcmeta', '{}'], ['world/datapacks-off/Q/pack.mcmeta', '{}']] as const) {
      mkdirSync(path.dirname(at(file)), { recursive: true })
      writeFileSync(at(file), text)
    }
    mkdirSync(path.join(dataDir, 'land', s.id), { recursive: true })
    const asides = async () => (await backups(s.id)).list.filter((b) => b.kind === 'aside')
    const before = (await asides()).length
    assert.ok(await job())

    assert.equal((await p.client.call('POST', url, { seed: '', datapacks: true })).status, 200)
    assert.match(read(at('server.properties')), /^level-seed=\r?$/m, 'the old seed would make the same world again')
    assert.ok(!existsSync(at('world', 'old.txt')) && !existsSync(at('world', 'level.dat')) && !existsSync(at('world_nether')))
    for (const f of ['serverconfig/a.toml', 'datapacks/P/pack.mcmeta', 'datapacks-off/Q/pack.mcmeta']) assert.ok(existsSync(at('world', f)), f)
    assert.ok(!existsSync(path.join(dataDir, 'land', s.id)), 'pictures of the old land are gone')
    assert.equal(await job(), null, 'Chunky must not go on where it was in the old world')
    const [old] = await asides()
    assert.deepEqual([(await asides()).length, old!.name], [before + 1, 'Before the new world'])
    await act(s.id, 'start')
    await p.client.waitFor(s.id, 'running')
    await act(s.id, 'stop')
    await p.client.waitFor(s.id, 'stopped')
    assert.ok(existsSync(at('world', 'level.dat')))
    assert.match(read(at('server.properties')), /^level-seed=\r?$/m, 'the seed that waited is not used after all')

    assert.equal((await p.client.call('POST', url, { seed: ' 777 ', datapacks: false })).status, 200)
    assert.match(read(at('server.properties')), /^level-seed=777\r?$/m)
    assert.ok(existsSync(at('world', 'serverconfig', 'a.toml')) && !existsSync(at('world', 'datapacks')) && !existsSync(at('world', 'datapacks-off')))

    assert.equal((await p.client.call('PUT', `/api/servers/${s.id}/backups/${old!.id}/restore`, { what: 'world' })).status, 200)
    assert.deepEqual([read(at('world', 'old.txt')), read(at('world_nether', 'old.txt'))], ['old', 'nether'])
    assert.ok(existsSync(at('world', 'datapacks', 'P', 'pack.mcmeta')), 'packs were copied, not taken')
  })

  test('the picture in the server list can be changed and removed', async () => {
    const url = `/api/servers/${paper.id}/icon`
    const file = path.join(paper.folder, 'server-icon.png')
    const png = (width: number, more = 0) => {
      const b = Buffer.alloc(40 + more)
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b)
      b.writeUInt32BE(width, 16)
      b.writeUInt32BE(64, 20)
      return b
    }
    const put = async (b: Buffer, cookie = p.client.cookie) => (await fetch(`${p.client.base}${url}`, { method: 'PUT', body: new Uint8Array(b), headers: { 'Content-Type': 'application/octet-stream', cookie } })).status
    assert.equal((await p.client.call('GET', url)).body.image, null)
    assert.equal(await put(png(64), ''), 401)
    assert.deepEqual([await put(png(128)), await put(Buffer.from('<svg/>')), await put(png(64, 200_000))], [400, 400, 413])
    assert.ok(!existsSync(file))
    assert.equal(await put(png(64)), 200)
    assert.ok(readFileSync(file).equals(png(64)))
    assert.equal((await p.client.call('GET', url)).body.image, `data:image/png;base64,${png(64).toString('base64')}`)
    assert.equal((await p.client.call('DELETE', url)).body.image, null)
    assert.ok(!existsSync(file))
    assert.ok(!readdirSync(paper.folder).some((f) => f.endsWith('.part')))
  })

  test('a server goes to Trash and comes back, even if its folder name and port are taken', async () => {
    const s = await make({ name: 'Bin', type: 'vanilla' })
    await p.client.waitFor(s.id, 'stopped')
    mkdirSync(path.join(s.folder, 'world'))
    writeFileSync(path.join(s.folder, 'world', 'level.dat'), 'mine')
    await p.client.call('POST', `/api/servers/${s.id}/backups`, { name: 'Keep' })
    assert.equal((await p.client.call('DELETE', `/api/servers/${s.id}`)).status, 200)
    assert.ok(!existsSync(s.folder))
    assert.equal((await p.client.call('GET', `/api/servers/${s.id}/mods`)).status, 404)
    const other = await make({ name: 'Bin', type: 'vanilla' })
    await p.client.waitFor(other.id, 'stopped')
    assert.equal(other.port, s.port)
    const [t] = ((await p.client.call('GET', '/api/trash')).body as TrashInfo[]).filter((x) => x.id === s.id)
    assert.ok(t!.size > 0)
    const back = (await p.client.call('PUT', `/api/trash/${s.id}`)).body as ServerInfo
    assert.notEqual(back.folder, other.folder)
    assert.notEqual(back.port, other.port)
    assert.match(read(path.join(back.folder, 'server.properties')), new RegExp(`server-port=${back.port}`))
    assert.equal(read(path.join(back.folder, 'world', 'level.dat')), 'mine')
    assert.equal((await backups(s.id)).list[0]!.there, true)

    assert.equal((await p.client.call('DELETE', `/api/trash/${s.id}`)).status, 404, 'only what is in Trash')
    await p.client.call('DELETE', `/api/servers/${s.id}`)
    assert.equal((await p.client.call('DELETE', `/api/trash/${s.id}`)).status, 200)
    assert.ok(!existsSync(path.join(dataDir, 'backups', s.id)))
    assert.ok(existsSync(other.folder))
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
    // The one that stays follows who is online
    await until('the listener to be removed', () => p.panel.manager.runner(paper.id).listenerCount('line') === 2)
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
