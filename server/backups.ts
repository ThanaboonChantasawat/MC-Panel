import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { BackupRow, Db, ServerRow } from './db.ts'
import { UserError } from './errors.ts'
import { readProperty } from './files.ts'
import type { Runner } from './runner.ts'
import { compareVersions } from './sources.ts'
import { filesUnder, listZip, needSpace, readZipTexts, SKIPPED, unzip, writeZip, type SourceFile } from './zip.ts'

/** What a full backup holds besides the world. Everything else can be downloaded again or is only a log */
export const SETUP = [
  'mods', 'plugins', 'config', 'defaultconfigs', 'kubejs', 'scripts',
  'server.properties', 'user_jvm_args.txt', 'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json',
  'bukkit.yml', 'spigot.yml', 'arclight.conf', 'permissions.yml', 'commands.yml',
]
/** Paper before 26.1 keeps the Nether and the End in folders of their own */
const PARTS = ['', '_nether', '_the_end']
export const ASIDE = '_aside'
const NOT_A_WORLD = new Set([...SETUP, 'libraries', 'versions', 'logs', 'cache', 'crash-reports', ASIDE])

export interface Step {
  signal: AbortSignal
  step: (phase: string, fraction?: number) => void
}

export async function levelName(folder: string): Promise<string> {
  const name = ((await readProperty(folder, 'level-name')) || 'world').replaceAll('\\', '/')
  const full = path.resolve(folder, name)
  const rel = path.relative(folder, full)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || NOT_A_WORLD.has(rel.split(path.sep)[0]!.toLowerCase())) {
    throw new UserError(`The world folder is set to "${name}", which is not a folder inside the server. Fix level-name in server.properties.`)
  }
  return rel.split(path.sep).join('/')
}
export const worldFolders = (level: string) => PARTS.map((p) => level + p)

/** Windows can hold on to a folder for a moment after a program closes, for example while an antivirus reads it */
export async function move(from: string, to: string) {
  await mkdir(path.dirname(to), { recursive: true })
  for (let i = 0; ; i++) {
    try {
      return await rename(from, to)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) {
        throw new UserError(`${path.basename(from)} could not be moved because another program is using it. Close that program and try again.`, 409)
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }
}

const stampNow = () => new Date().toISOString().replace(/[:.]/g, '-')
const sizeOf = (files: SourceFile[]) => files.reduce((n, f) => n + f.size, 0)

export async function hashFile(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash, { signal })
  return hash.digest('hex')
}

/** Makes, restores and removes backups. The manager makes sure only one thing happens to a server at a time */
export class Backups {
  /** Called after each new backup */
  made: () => void = () => {}
  private db: Db
  readonly dir: string

  constructor(db: Db, dataDir: string) {
    this.db = db
    this.dir = path.join(dataDir, 'backups')
  }

  /** Removes half-made files left by a panel that was closed in the middle */
  async tidy(rows: ServerRow[]) {
    for (const row of rows) {
      const mine = path.join(this.dir, row.id)
      for (const f of await readdir(mine).catch(() => [])) if (f.endsWith('.part')) await rm(path.join(mine, f), { force: true })
      const aside = path.join(row.folder, ASIDE)
      for (const f of await readdir(aside).catch(() => [])) if (f.startsWith('.new-')) await rm(path.join(aside, f), { recursive: true, force: true }).catch(() => {})
    }
  }

  find(server: string, id: string): BackupRow {
    const b = this.db.backups(server).find((x) => x.id === id)
    if (!b) throw new UserError('That backup is no longer there. Reload the page.', 404)
    return b
  }

  async make(row: ServerRow, runner: Runner, kind: 'user' | 'scheduled' | 'change', name: string, what: 'world' | 'all', { signal, step }: Step): Promise<BackupRow> {
    step('Getting the backup ready')
    const level = await levelName(row.folder)
    const live = runner.status === 'running'
    if (!live && runner.alive) throw new UserError('Wait until the server is fully on or off, then make the backup.', 409)
    const folder = path.join(this.dir, row.id)
    await mkdir(folder, { recursive: true })
    const made = new Date()
    const file = path.join(folder, `${stampNow()} ${kind}.zip`)
    const part = `${file}.part`
    try {
      if (live) {
        // Nothing may be written to the world while it is copied
        if (!(await runner.ask('save-off', (m) => (/^(Automatic saving is now disabled|Saving is already turned off)/.test(m) ? 'done' : null), { ms: 60_000, hide: false, signal }))) {
          throw new UserError('The server did not answer, so no backup was made. Try again in a moment.', 409)
        }
        step('Waiting for the world to be saved')
        const saved = await runner.ask('save-all flush', (m) => (/^Saved the game$/.test(m) ? 'done' : /^Saving the game/.test(m) ? 'more' : null), { ms: 10 * 60_000, hide: false, signal })
        if (!saved) throw new UserError('The server did not say that the world was saved, so no backup was made.', 409)
      }
      signal.throwIfAborted()
      const files: SourceFile[] = []
      for (const w of worldFolders(level)) files.push(...(await filesUnder(row.folder, w, false)))
      if (what === 'world' && !files.length) throw new UserError('There is no world to back up yet. Start the server once first.', 409)
      if (what === 'all') for (const s of SETUP) files.push(...(await filesUnder(row.folder, s, true)))
      await needSpace(folder, sizeOf(files))
      const about = { panel: 1, server: row.name, type: row.type, version: row.version, build: row.build, level, what, made }
      const done = await writeZip(part, files, { signal, onProgress: (f) => step('Backing up', f), extra: { 'mc-panel-backup.json': JSON.stringify(about, null, 2) } })
      step('Checking the backup')
      // Reads the list at the end of the zip, which is only there when it was written completely
      const inside = await listZip(part)
      if (inside.length < files.length - done.skipped.length - files.length * 0.01 - 50) throw new UserError('The backup came out incomplete, so it was thrown away. Try again.')
      signal.throwIfAborted()
      await rename(part, file)
      const note = done.skipped.length ? `In use at the time, so the current version is kept on a restore: ${done.skipped.slice(0, 5).join(', ')}${done.skipped.length > 5 ? ` and ${done.skipped.length - 5} more` : ''}` : null
      const backup: BackupRow = {
        id: randomUUID(), server: row.id, made: made.toISOString(), kind, name, what, level, version: row.version, path: file, size: done.size, hash: done.hash, note, copied: null,
      }
      this.db.addBackup(backup)
      this.made()
      return backup
    } catch (e) {
      await rm(part, { force: true, maxRetries: 5, retryDelay: 200 })
      if (e instanceof UserError) throw e
      if (signal.aborted) throw new UserError('The backup was cancelled, because the server is stopping.', 409)
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOSPC') throw new UserError('The disk is full, so no backup was made. Free up some space and try again.', 507)
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') throw new UserError('A world file is in use by another program, so no backup was made. Close it and try again.', 409)
      throw e
    } finally {
      // Always, whatever went wrong. Without it the server would never save again
      if (live && runner.alive && runner.status !== 'stopping') await runner.ask('save-on', (m) => (/^(Automatic saving is now enabled|Saving is already turned on)/.test(m) ? 'done' : null), { ms: 30_000, hide: false })
    }
  }

  /** Puts a backup back. What is there now is moved aside and shown in the list as a backup of its own */
  async restore(row: ServerRow, backup: BackupRow, what: 'world' | 'all', { signal, step }: Step) {
    // What was set aside goes back as a whole, so nothing of it is left behind
    if (backup.kind === 'aside') what = backup.what
    if (what === 'all' && backup.what !== 'all') throw new UserError('This backup holds only the world.', 409)
    if (compareVersions(row.version, backup.version) < 0) {
      throw new UserError(`This backup is from Minecraft ${backup.version}. A server on ${row.version} would damage that world.`, 409)
    }
    if (!existsSync(backup.path)) throw new UserError('The files of this backup are gone. They may have been moved or deleted by hand.', 404)
    const now = await levelName(row.folder)
    const target = what === 'all' ? backup.level : now
    const base = path.join(row.folder, ASIDE)
    let incoming = backup.path
    const unpacked = backup.kind !== 'aside'
    const worlds = new Map(PARTS.map((p) => [backup.level + p, target + p]))
    try {
      if (unpacked) {
        step('Checking the backup')
        if (backup.hash && (await hashFile(backup.path, signal)) !== backup.hash) throw new UserError('This backup is damaged and was not used. Nothing was changed. Pick another one.')
        incoming = path.join(base, `.new-${backup.id}`)
        await rm(incoming, { recursive: true, force: true })
        await unzip(backup.path, incoming, {
          signal,
          rename: (n) => (n === 'mc-panel-backup.json' || n === SKIPPED || (what === 'world' && ![...worlds.keys()].some((w) => n.startsWith(`${w}/`))) ? null : n),
          onProgress: (f) => step('Unpacking the backup', f),
        })
      }
      signal.throwIfAborted()
      step('Putting it in place')
      const out = [...new Set([...worldFolders(now), ...worldFolders(target), ...(what === 'all' ? SETUP : [])])]
      const into: [string, string][] = [...worlds, ...(what === 'all' ? SETUP.map((s): [string, string] => [s, s]) : [])]
      const left: string[] = unpacked && what === 'all' ? JSON.parse((await readZipTexts(backup.path, [SKIPPED])).get(SKIPPED) ?? '[]') : []
      await this.swap(row, incoming, out, into, what, 'Before the restore', left)
      // The files that were set aside are the server's own again
      if (!unpacked) {
        this.db.removeBackup(backup.id)
        await rm(incoming, { recursive: true, force: true }).catch(() => {})
      }
    } finally {
      if (unpacked && incoming !== backup.path) await rm(incoming, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    }
  }

  /**
   * Moves what is there now aside, moves the new files in, and undoes both if anything goes wrong.
   * keep: files the new set lacks because they were locked when it was made. The ones from now are better than none
   */
  async swap(row: ServerRow, incoming: string, out: string[], into: [string, string][], what: 'world' | 'all', name: string, keep: string[] = []) {
    const base = path.join(row.folder, ASIDE)
    const asideAt = path.join(base, stampNow())
    const level = await levelName(row.folder)
    const undo: [string, string][] = []
    const go = async (from: string, to: string) => {
      await move(from, to)
      undo.push([from, to])
    }
    try {
      for (const n of out) if (existsSync(path.join(row.folder, n))) await go(path.join(row.folder, n), path.join(asideAt, n))
      for (const [from, to] of into) if (existsSync(path.join(incoming, from))) await go(path.join(incoming, from), path.join(row.folder, to))
      for (const f of keep) {
        const [from, to] = [path.join(asideAt, f), path.join(row.folder, f)]
        if (!existsSync(from) || existsSync(to)) continue
        await mkdir(path.dirname(to), { recursive: true })
        await copyFile(from, to)
      }
      if (undo.some(([, to]) => to.startsWith(asideAt))) {
        this.db.addBackup({
          id: randomUUID(), server: row.id, made: new Date().toISOString(), kind: 'aside', name, what, level, version: row.version,
          path: asideAt, size: sizeOf(await filesUnder(base, path.basename(asideAt), true)), hash: null, note: null, copied: null,
        })
      }
    } catch (e) {
      for (const [from, to] of undo.reverse()) await move(to, from)
      throw e
    }
  }

  /** Keeps the newest scheduled backups. Ones the owner made, or made before a change, are never touched */
  async prune(server: string, keep: number) {
    for (const b of this.db.backups(server).filter((x) => x.kind === 'scheduled').slice(keep)) await this.remove(server, b.id)
  }

  async remove(server: string, id: string) {
    const b = this.find(server, id)
    await this.erase(b)
    this.db.removeBackup(id)
  }

  private async erase(b: BackupRow) {
    // Only ever inside a place the panel made for this
    const ok = b.kind === 'aside' ? path.basename(path.dirname(b.path)) === ASIDE : path.dirname(b.path) === path.join(this.dir, b.server)
    if (!ok) throw new UserError('This backup is not where the panel keeps them, so it was left alone.', 409)
    await rm(b.path, { recursive: b.kind === 'aside', force: true, maxRetries: 5, retryDelay: 200 })
  }

  /** Removes every backup of a server that is deleted forever */
  async removeAll(server: string) {
    if (!/^[0-9a-f-]{36}$/.test(server)) throw new Error('not a server id')
    await rm(path.join(this.dir, server), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
