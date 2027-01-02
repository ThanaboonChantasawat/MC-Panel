import cookie from '@fastify/cookie'
import statics from '@fastify/static'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { createReadStream, existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { ORDERS, SHAPES } from '../shared/area.ts'
import { MAX_MOD_BYTES, MAX_PACK_BYTES, SERVER_TYPES, type FoundServer, type LandJob, type LogLine, type NewServer, type ServerInfo, type ServerType, type Session } from '../shared/types.ts'
import { Auth, COOKIE, isLocal, SESSION_DAYS } from './auth.ts'
import { Db } from './db.ts'
import { UserError } from './errors.ts'
import { Startup } from './startup.ts'
import { inspectServer, listFolders } from './import.ts'
import { MAX_RADIUS, MIN_RADIUS } from './land.ts'
import { Manager } from './manager.ts'
import type { RunnerOptions } from './runner.ts'
import type { Urls } from './sources.ts'

export interface AppOptions {
  dataDir: string
  webDir?: string
  urls?: Urls
  runner?: RunnerOptions
  /** Where Windows looks for things to open at sign-in. Tests use another folder */
  startupDir?: string | null
}

const text = (minLength: number, maxLength: number) => ({ type: 'string', minLength, maxLength })
const body = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  body: { type: 'object', properties, required, additionalProperties: false },
})
function fileBody(req: FastifyRequest): Readable {
  if (req.headers['content-type'] !== 'application/octet-stream') throw new UserError('Send the file itself.', 415)
  return req.body as Readable
}
const OPEN = new Set(['/api/session', '/api/setup', '/api/login'])

export async function buildApp(options: AppOptions) {
  const db = new Db(options.dataDir)
  const auth = new Auth(db)
  const startup = new Startup(path.resolve(import.meta.dirname, '..'), options.startupDir ?? null)
  const manager = new Manager(db, options.dataDir, options.urls, options.runner)
  // Close open live streams at once when the panel stops, instead of waiting for browsers to leave
  const app = Fastify({ logger: false, forceCloseConnections: true, bodyLimit: 64 * 1024 })
  await app.register(cookie)
  // Files are written to disk as they arrive, never held in memory
  app.addContentTypeParser('application/octet-stream', (_req, stream, done) => done(null, stream))

  app.setErrorHandler((error: Error & { validation?: unknown; statusCode?: number }, _req, reply) => {
    if (error instanceof UserError) return reply.code(error.status).send({ message: error.message })
    if (error.validation) return reply.code(400).send({ message: 'Some of what was sent is missing or not valid.' })
    if (error.statusCode && error.statusCode < 500) return reply.code(error.statusCode).send({ message: error.message })
    console.error(error)
    return reply.code(500).send({ message: 'Something went wrong in the panel. Its window shows the details.' })
  })

  app.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    })
    const route = req.url.split('?')[0]!
    if (!route.startsWith('/api/')) return
    // A page on another site must not be able to press buttons here
    const origin = req.headers.origin
    if (req.method !== 'GET' && origin && URL.parse(origin)?.host !== req.headers.host) throw new UserError('Request blocked.', 403)
    if (!OPEN.has(route) && !auth.check(req.cookies[COOKIE])) throw new UserError('Please log in.', 401)
  })

  const remember = (reply: FastifyReply, token: string) =>
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', maxAge: SESSION_DAYS * 86_400 })

  // Login

  app.get('/api/session', async (req): Promise<Session> => {
    const canSetUp = !auth.isSetUp && isLocal(req)
    return { setUp: auth.isSetUp, loggedIn: auth.check(req.cookies[COOKIE]), canSetUp, defaultFolder: canSetUp ? manager.defaultRoot : null }
  })

  app.post<{ Body: { password: string; folder: string } }>('/api/setup', { schema: body({ password: text(8, 200), folder: text(1, 200) }) }, async (req, reply) => {
    if (auth.isSetUp) throw new UserError('The panel is already set up.', 409)
    if (!isLocal(req)) throw new UserError('Do the first setup on the computer the panel runs on.', 403)
    await manager.setRoot(req.body.folder)
    await auth.setPassword(req.body.password)
    remember(reply, auth.newSession())
    return { ok: true }
  })

  app.post<{ Body: { password: string } }>('/api/login', { schema: body({ password: text(1, 200) }) }, async (req, reply) => {
    if (!auth.isSetUp) throw new UserError('Set up the panel first.', 409)
    remember(reply, await auth.login(req.body.password, req.ip))
    return { ok: true }
  })

  app.post('/api/logout', async (req, reply) => {
    auth.logout(req.cookies[COOKIE])
    reply.clearCookie(COOKIE, { path: '/' })
    return { ok: true }
  })

  // Servers

  app.get('/api/machine', async () => manager.machine())
  app.get('/api/alerts', async () => manager.alerts.info())
  app.put<{ Body: { address: string } }>('/api/alerts', { schema: body({ address: text(0, 300) }) }, async (req) => {
    manager.alerts.set(req.body.address)
    return manager.alerts.info()
  })
  app.post('/api/alerts', async () => {
    await manager.alerts.send('This is a test from mc-panel. Crashes, failed backups and a full drive are reported here.')
    return manager.alerts.info()
  })
  app.get('/api/startup', async () => startup.info())
  app.put<{ Body: { on: boolean } }>('/api/startup', { schema: body({ on: { type: 'boolean' } }) }, async (req) => {
    await startup.set(req.body.on)
    return startup.info()
  })

  app.get('/api/copies', async () => manager.copies.info())
  app.put<{ Body: { folder: string } }>('/api/copies', { schema: body({ folder: text(0, 400) }) }, async (req) => {
    await manager.copies.setFolder(req.body.folder)
    void manager.copies.run(true)
    return manager.copies.info()
  })
  app.post('/api/copies', async () => {
    void manager.copies.run(true)
    return manager.copies.info()
  })
  app.get('/api/servers', async () => manager.list())

  app.get<{ Params: { type: ServerType } }>('/api/versions/:type', async (req) => {
    if (!SERVER_TYPES.includes(req.params.type)) throw new UserError('Unknown server type.', 404)
    return manager.sources.versions(req.params.type)
  })

  app.post<{ Body: NewServer }>(
    '/api/servers',
    {
      schema: body(
        { name: text(1, 60), type: { enum: SERVER_TYPES }, version: text(1, 20), seed: text(0, 100), eula: { type: 'boolean' }, upload: text(1, 40), build: text(1, 30), starter: { type: 'array', maxItems: 40, items: text(1, 80) } },
        ['name', 'type', 'version', 'eula'],
      ),
    },
    async (req) => manager.create(req.body),
  )

  app.put<{ Params: { name: string } }>('/api/uploads/:name', { bodyLimit: MAX_PACK_BYTES }, async (req) => {
    try {
      return await manager.uploads.addPack(req.params.name, fileBody(req))
    } catch (e) {
      req.raw.resume()
      throw e
    }
  })

  type ById = { Params: { id: string } }
  const gb = { type: 'integer', minimum: 1, maximum: 1024 }
  app.patch<ById & { Body: { name?: string; minRam?: number; maxRam?: number } }>(
    '/api/servers/:id',
    { schema: body({ name: text(1, 60), minRam: gb, maxRam: gb, revive: { type: 'boolean' } }, []) },
    async (req) => manager.update(req.params.id, req.body),
  )
  app.delete<ById>('/api/servers/:id', async (req) => {
    await manager.trash(req.params.id)
    return { ok: true }
  })

  const actions: Record<string, (id: string) => unknown> = {
    start: (id) => manager.start(id),
    safe: (id) => manager.safeStart(id),
    stop: (id) => manager.stop(id),
    kill: (id) => manager.runner(id).kill(),
    retry: (id) => manager.retry(id),
    // Answer at once: saving a big world can take minutes, and progress is shown live
    restart: (id) => {
      manager.get(id)
      if (!manager.runner(id).alive) throw new UserError('The server is off. Press Play instead.', 409)
      manager.restart(id).catch((e) => manager.runner(id).say(e instanceof UserError ? e.message : String(e)))
    },
  }
  app.post<{ Params: { id: string; action: string } }>('/api/servers/:id/:action', async (req) => {
    const run = Object.hasOwn(actions, req.params.action) ? actions[req.params.action] : undefined
    if (!run) throw new UserError('Unknown action.', 404)
    await run(req.params.id)
    return { ok: true }
  })

  app.post<ById & { Body: { command: string } }>('/api/servers/:id/command', { schema: body({ command: text(1, 500) }) }, async (req) => {
    const command = req.body.command.trim().replace(/^\//, '')
    if (!command || /[\r\n\0]/.test(command)) throw new UserError('Type one command at a time.')
    const runner = manager.runner(req.params.id)
    // Typing stop should behave like the button, or it would look like a crash
    if (command.toLowerCase() === 'stop') await manager.stop(req.params.id)
    else runner.send(command)
    return { ok: true }
  })

  // Mods and plugins

  app.get<{ Querystring: { at?: string } }>('/api/folders', async (req) => listFolders(req.query.at ?? ''))
  app.get<{ Querystring: { at?: string } }>('/api/found', async (req): Promise<FoundServer> => {
    const { jar: _, ...found } = await inspectServer(req.query.at ?? '')
    return found
  })
  app.post<{ Body: { folder: string; name: string; eula: boolean } }>(
    '/api/import',
    { schema: body({ folder: text(1, 400), name: text(0, 60), eula: { type: 'boolean' } }) },
    async (req) => manager.importServer(req.body),
  )
  app.post<ById>('/api/servers/:id/detach', async (req) => {
    manager.detach(req.params.id)
    return { ok: true }
  })
  app.put<ById & { Params: { name: string } }>('/api/servers/:id/world/:name', { bodyLimit: MAX_PACK_BYTES }, async (req) => {
    try {
      return await manager.lookAtWorld(req.params.id, req.params.name, fileBody(req))
    } catch (e) {
      req.raw.resume()
      throw e
    }
  })
  app.post<ById & { Body: { upload: string } }>('/api/servers/:id/world', { schema: body({ upload: text(1, 40) }) }, async (req) => {
    await manager.useWorld(req.params.id, req.body.upload)
    return { ok: true }
  })
  app.post<ById & { Body: { seed: string; datapacks: boolean } }>('/api/servers/:id/new-world', { schema: body({ seed: text(0, 100), datapacks: { type: 'boolean' } }) }, async (req) => {
    await manager.newWorld(req.params.id, req.body.seed, req.body.datapacks)
    return { ok: true }
  })

  /** Only a server with both kinds needs to say which folder */
  type In = { Querystring: { in?: string } }
  app.get<ById & In>('/api/servers/:id/mods', async (req) => manager.mods(req.params.id, req.query.in === 'plugins').list())

  type ByFile = { Params: { id: string; file: string } }
  app.put<ByFile & In>('/api/servers/:id/mods/:file', { bodyLimit: MAX_MOD_BYTES }, async (req) => {
    try {
      return await manager.mods(req.params.id, req.query.in === 'plugins').add(req.params.file, fileBody(req))
    } catch (e) {
      // Take in the rest of the file, or the browser reports a broken connection instead of the reason
      req.raw.resume()
      throw e
    }
  })
  app.patch<ByFile & In & { Body: { on: boolean } }>('/api/servers/:id/mods/:file', { schema: body({ on: { type: 'boolean' } }) }, async (req) =>
    manager.mods(req.params.id, req.query.in === 'plugins').set(req.params.file, req.body.on),
  )
  app.get<ByFile & In>('/api/servers/:id/mods/:file/leaving', async (req) => manager.mods(req.params.id, req.query.in === 'plugins').leaving(req.params.file))
  app.delete<ByFile & In>('/api/servers/:id/mods/:file', async (req) => {
    await manager.mods(req.params.id, req.query.in === 'plugins').remove(req.params.file)
    return { ok: true }
  })

  app.get<{ Params: { type: ServerType; version: string }; Querystring: { build?: string } }>('/api/starter/:type/:version', async (req) => {
    if (!SERVER_TYPES.includes(req.params.type)) throw new UserError('Unknown server type.', 404)
    return manager.modrinth.starter({ ...req.params, build: String(req.query.build ?? '') })
  })
  app.get<ById & { Querystring: { q?: string; what?: string; offset?: string; usable?: string } }>('/api/servers/:id/modrinth', async (req) =>
    manager.searchMods(req.params.id, String(req.query.q ?? ''), req.query.what === 'datapack' || req.query.what === 'plugin' ? req.query.what : 'mod', Math.min(Math.max(0, Number(req.query.offset) || 0), 1000), req.query.usable === '1'),
  )
  app.post<ById & { Body: { project: string; what: 'mod' | 'plugin' | 'datapack' } }>('/api/servers/:id/modrinth', { schema: body({ project: text(1, 80), what: { enum: ['mod', 'plugin', 'datapack'] } }) }, async (req) =>
    manager.installFound(req.params.id, req.body.project, req.body.what),
  )
  app.get<ById>('/api/servers/:id/suggested', async (req) => manager.suggested(req.params.id))
  app.get<ById>('/api/servers/:id/unneeded', async (req) => manager.unneeded(req.params.id))
  app.post<ById & { Body: { files: string[]; on: boolean } }>('/api/servers/:id/unneeded', { schema: body({ files: { type: 'array', minItems: 1, maxItems: 1000, uniqueItems: true, items: text(1, 200) }, on: { type: 'boolean' } }) }, async (req) =>
    manager.setMods(req.params.id, req.body.files, req.body.on),
  )
  app.get<ById>('/api/servers/:id/friends', async (req) => manager.friendMods(req.params.id))
  app.get<ById & { Querystring: { leave?: string | string[] } }>('/api/servers/:id/friends.zip', async (req, reply) => {
    const { file, name } = await manager.friendsZip(req.params.id, [req.query.leave ?? []].flat().map(String))
    const stream = createReadStream(file)
    stream.on('close', () => void rm(file, { force: true }).catch(() => {}))
    return reply.header('Content-Type', 'application/zip').header('Content-Disposition', `attachment; filename="mods.zip"; filename*=UTF-8''${encodeURIComponent(name)}`).send(stream)
  })

  app.get<ById>('/api/servers/:id/icon', async (req) => manager.icon(req.params.id))
  app.put<ById>('/api/servers/:id/icon', async (req) => {
    try {
      return await manager.setIcon(req.params.id, fileBody(req))
    } catch (e) {
      req.raw.resume()
      throw e
    }
  })
  app.delete<ById>('/api/servers/:id/icon', async (req) => manager.setIcon(req.params.id, null))

  app.get<ById>('/api/servers/:id/datapacks', async (req) => manager.listDatapacks(req.params.id))
  app.get<ById>('/api/servers/:id/loose-datapacks', async (req) => manager.looseDatapacks(req.params.id))
  app.post<ById>('/api/servers/:id/loose-datapacks', async (req) => manager.addLooseDatapacks(req.params.id))
  app.put<ByFile>('/api/servers/:id/datapacks/:file', { bodyLimit: MAX_MOD_BYTES }, async (req) => {
    try {
      return await manager.addDatapack(req.params.id, req.params.file, fileBody(req))
    } catch (e) {
      req.raw.resume()
      throw e
    }
  })
  app.patch<ByFile & { Body: { on: boolean } }>('/api/servers/:id/datapacks/:file', { schema: body({ on: { type: 'boolean' } }) }, async (req) =>
    manager.setDatapack(req.params.id, req.params.file, req.body.on),
  )
  app.delete<ByFile>('/api/servers/:id/datapacks/:file', async (req) => {
    await manager.removeDatapack(req.params.id, req.params.file)
    return { ok: true }
  })
  app.post<ById & { Body: { order: string[] } }>('/api/servers/:id/datapacks', { schema: body({ order: { type: 'array', maxItems: 1000, items: text(1, 200) } }) }, async (req) => {
    await manager.orderDatapacks(req.params.id, req.body.order)
    return { ok: true }
  })

  app.get<ById & { Querystring: { text?: string } }>('/api/servers/:id/suggest', async (req) => manager.suggest(req.params.id, String(req.query.text ?? '').slice(0, 300)))

  // Copies, templates and mod updates

  app.post<ById & { Body: { name: string; world: boolean; as?: 'server' | 'template' } }>('/api/servers/:id/copy', { schema: body({ name: text(1, 60), world: { type: 'boolean' }, as: { enum: ['server', 'template'] } }, ['name', 'world']) }, async (req) => {
    const { name, world, as } = req.body
    // A big world takes minutes, and the page follows the new server in the list meanwhile
    const going = manager.copy(req.params.id, name, world, as)
    const first = await Promise.race([going, new Promise<null>((r) => setTimeout(r, 1500, null))])
    if (!first) going.catch((e) => app.log.warn(e))
    return { ok: true, id: first?.id ?? null }
  })
  app.get('/api/templates', async () => manager.templates())
  app.delete<ById>('/api/templates/:id', async (req) => {
    await manager.trashTemplate(req.params.id)
    return { ok: true }
  })
  app.get<ById>('/api/servers/:id/updates', async (req) => ({ trial: manager.trial(req.params.id) }))
  app.post<ById & { Body: { what: 'look' | 'try' | 'apply' } }>('/api/servers/:id/updates', { schema: body({ what: { enum: ['look', 'try', 'apply'] } }) }, async (req) => {
    if (req.body.what === 'look') return manager.updates(req.params.id)
    if (req.body.what === 'try') await manager.tryUpdates(req.params.id)
    else await manager.applyTrial(req.params.id)
    return { updates: [], unknown: 0 }
  })

  // Tools

  app.get<ById>('/api/servers/:id/tools', async (req) => manager.tools(req.params.id))
  app.post<ById & { Body: { what: 'slow' | 'undo' | 'apply'; preset?: string; keys?: string[] } }>(
    '/api/servers/:id/tools',
    { schema: body({ what: { enum: ['slow', 'undo', 'apply'] }, preset: text(1, 40), keys: { type: 'array', maxItems: 20, items: text(1, 40) } }, ['what']) },
    async (req) => {
      const { what, preset, keys } = req.body
      if (what === 'apply') return manager.applyPreset(req.params.id, preset ?? '', keys ?? [])
      if (what === 'slow') manager.findSlow(req.params.id)
      else await manager.undoPreset(req.params.id)
      return { text: '' }
    },
  )
  app.get<ById>('/api/servers/:id/connection', async (req) => manager.checkConnection(req.params.id))
  app.get<ById>('/api/servers/:id/space', async (req) => manager.space(req.params.id))
  app.get<ById>('/api/servers/:id/report', async (req) => manager.report(req.params.id))
  app.get<ById>('/api/servers/:id/crash', async (req) => ({ crash: await manager.crash(req.params.id) }))

  /** The last crash, also when the server is on again */
  app.get<ById>('/api/servers/:id/crashed', async (req) => ({ past: manager.pastCrash(req.params.id) }))
  app.delete<ById>('/api/servers/:id/crashed', async (req) => {
    manager.seenCrash(req.params.id)
    return { ok: true }
  })

  // Players

  type ByPlayer = { Params: { id: string; uuid: string } }
  const asks = ['op', 'deop', 'invite', 'uninvite', 'ban', 'unban', 'kick', 'mode', 'tp'] as const
  app.get<ById>('/api/servers/:id/health', async (req) => ({ health: await manager.health(req.params.id) }))
  app.get<ById>('/api/servers/:id/players', async (req) => manager.players(req.params.id))
  app.post<ById & { Body: { name: string } }>('/api/servers/:id/players', { schema: body({ name: text(1, 40) }) }, async (req) => manager.invite(req.params.id, req.body.name))
  app.put<ById & { Body: { inviteOnly: boolean } }>('/api/servers/:id/players', { schema: body({ inviteOnly: { type: 'boolean' } }) }, async (req) => {
    await manager.inviteOnly(req.params.id, req.body.inviteOnly)
    return { ok: true }
  })
  app.get<ById & { Querystring: { dim?: string; since?: string } }>('/api/servers/:id/land', async (req) => manager.land(req.params.id, req.query.dim ?? '', Number(req.query.since) || 0))
  app.get<ById & { Querystring: { dim?: string; x?: string; z?: string } }>('/api/servers/:id/land/picture', async (req, reply) => {
    const { id } = manager.get(req.params.id)
    const [x, z] = [Number(req.query.x), Number(req.query.z)]
    if (!Number.isInteger(x) || !Number.isInteger(z)) throw new UserError('Unknown place.')
    const file = await manager.pictures.read(id, req.query.dim ?? '', x, z)
    // The address holds the time of the picture, so a changed one has another address
    return reply.header('Content-Type', 'image/png').header('Cache-Control', 'private, max-age=86400').send(file)
  })
  const far = { type: 'integer', minimum: MIN_RADIUS, maximum: MAX_RADIUS }
  const place = { type: 'integer', minimum: -29_000_000, maximum: 29_000_000 }
  app.post<ById & { Body: { what: 'start' | 'pause' | 'resume' | 'cancel'; area?: Pick<LandJob, 'dim' | 'x' | 'z' | 'radius' | 'radiusZ' | 'shape' | 'order' | 'calm' | 'off'> } }>(
    '/api/servers/:id/land',
    { schema: body({ what: { enum: ['start', 'pause', 'resume', 'cancel'] }, area: { type: 'object', additionalProperties: false, required: ['dim', 'x', 'z', 'radius', 'radiusZ', 'shape', 'order', 'calm', 'off'], properties: { dim: text(3, 100), x: place, z: place, radius: far, radiusZ: far, shape: { enum: SHAPES }, order: { enum: ORDERS }, calm: { type: 'boolean' }, off: { type: 'boolean' } } } }, ['what']) },
    async (req) => {
      await manager.makeLand(req.params.id, req.body.what, req.body.area)
      return { ok: true }
    },
  )
  app.get<ByPlayer>('/api/servers/:id/players/:uuid', async (req) => manager.player(req.params.id, req.params.uuid))
  app.post<ByPlayer & { Body: { what: (typeof asks)[number]; more?: string } }>('/api/servers/:id/players/:uuid', { schema: body({ what: { enum: asks }, more: text(0, 100) }, ['what']) }, async (req) =>
    manager.playerAct(req.params.id, req.params.uuid, req.body.what, req.body.more ?? ''),
  )
  app.get<ByPlayer>('/api/servers/:id/players/:uuid/points', async (req) => manager.playerPoints(req.params.id, req.params.uuid))
  app.post<ByPlayer & { Body: { backup: string } }>('/api/servers/:id/players/:uuid/points', { schema: body({ backup: text(1, 40) }) }, async (req) => {
    await manager.giveBack(req.params.id, req.params.uuid, req.body.backup)
    return { ok: true }
  })

  // Settings files. Their names hold slashes, so they are sent as a query

  type ByConfig = ById & { Querystring: { file: string; text?: string } }
  const one = { type: 'object', properties: { file: text(1, 500), text: text(0, 1) }, required: ['file'] }
  app.get<ById>('/api/servers/:id/configs', async (req) => manager.listConfigs(req.params.id))
  app.get<ById & { Querystring: { q: string } }>('/api/servers/:id/configs/search', async (req) => manager.searchConfigs(req.params.id, String(req.query.q ?? '').slice(0, 100)))
  app.get<ByConfig>('/api/servers/:id/config', { schema: { querystring: one } }, async (req) => manager.configs.read(manager.config(req.params.id).row, req.query.file, req.query.text === '1'))
  app.put<ByConfig & { Body: { hash: string; text?: string; changes?: { id: string; value: string | number | boolean }[] } }>(
    '/api/servers/:id/config',
    {
      bodyLimit: 3 * 1024 * 1024,
      schema: {
        querystring: one,
        ...body(
          {
            hash: text(1, 64), text: { type: 'string' },
            changes: { type: 'array', maxItems: 2000, items: { type: 'object', required: ['id', 'value'], properties: { id: text(1, 2000), value: { type: ['boolean', 'number', 'string'] } } } },
          },
          ['hash'],
        ),
      },
    },
    async (req) => {
      const { hash, text, changes } = req.body
      if ((text === undefined) === !changes) throw new UserError('Some of what was sent is missing or not valid.')
      return manager.saveConfig(req.params.id, req.query.file, hash, changes ? { changes } : { text: text! })
    },
  )
  app.post<ByConfig>('/api/servers/:id/config/undo', { schema: { querystring: one } }, async (req) => {
    const { row, on } = manager.config(req.params.id)
    await manager.configs.undo(row, req.query.file, on)
    return { ok: true }
  })

  // Backups

  type ByBackup = { Params: { id: string; backup: string } }
  app.get<ById>('/api/servers/:id/backups', async (req) => manager.listBackups(req.params.id))
  app.post<ById & { Body: { name: string } }>('/api/servers/:id/backups', { schema: body({ name: text(0, 80) }) }, async (req) => {
    await manager.backUp(req.params.id, req.body.name)
    return { ok: true }
  })
  app.put<ById & { Body: { every: number; keep: number } }>(
    '/api/servers/:id/backups',
    { schema: body({ every: { enum: [0, 1, 2, 3, 6, 12, 24] }, keep: { type: 'integer', minimum: 1, maximum: 100 } }) },
    async (req) => {
      manager.setPlan(req.params.id, req.body)
      return { ok: true }
    },
  )
  app.put<ByBackup & { Body: { what: 'world' | 'all' } }>('/api/servers/:id/backups/:backup/restore', { schema: body({ what: { enum: ['world', 'all'] } }) }, async (req) => {
    await manager.restore(req.params.id, req.params.backup, req.body.what)
    return { ok: true }
  })
  app.delete<ByBackup>('/api/servers/:id/backups/:backup', async (req) => {
    await manager.removeBackup(req.params.id, req.params.backup)
    return { ok: true }
  })

  // Trash

  app.get('/api/trash', async () => manager.listTrash())
  app.put<ById>('/api/trash/:id', async (req) => manager.putBack(req.params.id))
  app.delete<ById>('/api/trash/:id', async (req) => {
    await manager.deleteForever(req.params.id)
    return { ok: true }
  })

  // Live updates

  function stream(req: FastifyRequest, reply: FastifyReply, subscribe: (send: (event: string, data: unknown) => void) => () => void) {
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
    const off = subscribe((event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
    const beat = setInterval(() => res.write(': still here\n\n'), 20_000)
    req.raw.on('close', () => {
      clearInterval(beat)
      off()
    })
  }

  app.get('/api/events', (req, reply) => {
    stream(req, reply, (send) => {
      const change = (s: ServerInfo) => send('server', s)
      const gone = (id: string) => send('gone', id)
      manager.on('change', change)
      manager.on('gone', gone)
      send('all', manager.list())
      return () => {
        manager.off('change', change)
        manager.off('gone', gone)
      }
    })
  })

  app.get<ById>('/api/servers/:id/console', (req, reply) => {
    const runner = manager.runner(req.params.id)
    stream(req, reply, (send) => {
      const line = (l: LogLine) => send('line', l)
      runner.on('line', line)
      send('history', runner.lines)
      return () => runner.off('line', line)
    })
  })

  // The website itself

  if (options.webDir && existsSync(path.join(options.webDir, 'index.html'))) {
    await app.register(statics, { root: options.webDir })
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !path.extname(req.url.split('?')[0]!) && options.webDir) return reply.sendFile('index.html')
    return reply.code(404).send({ message: 'Not found.' })
  })

  return {
    app,
    manager,
    async close() {
      await manager.close()
      await app.close()
      db.close()
    },
  }
}
