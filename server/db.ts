import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ServerType } from '../shared/types.ts'

export interface ServerRow {
  id: string
  name: string
  type: ServerType
  version: string
  java: number
  jar: string
  minRam: number
  maxRam: number
  port: number
  folder: string
  state: 'installing' | 'ready' | 'failed' | 'trashed' | 'detached' | 'template'
  problem: string | null
  lastPlayed: string | null
  /** The exact loader build, when a Server Pack asked for one */
  build: string | null
}

export interface BackupRow {
  id: string
  server: string
  /** ISO time */
  made: string
  kind: 'user' | 'scheduled' | 'change' | 'aside'
  name: string
  what: 'world' | 'all'
  /** level-name at the time, so the world can go back even if it was renamed */
  level: string
  version: string
  /** A zip, or a folder for files that were set aside by a restore */
  path: string
  size: number
  hash: string | null
  note: string | null
  /** When a copy on the second drive was last checked */
  copied: string | null
}
const BACKUP_COLUMNS = ['id', 'server', 'made', 'kind', 'name', 'what', 'level', 'version', 'path', 'size', 'hash', 'note', 'copied'] as const

/** Each step runs once, in order. Never change one that has been released: add another */
const STEPS = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS servers (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, version TEXT NOT NULL,
     java INTEGER NOT NULL, jar TEXT NOT NULL, minRam INTEGER NOT NULL, maxRam INTEGER NOT NULL,
     port INTEGER NOT NULL, folder TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
     problem TEXT, lastPlayed TEXT, created INTEGER NOT NULL DEFAULT (unixepoch())
   );`,
  `ALTER TABLE servers ADD COLUMN build TEXT;
   CREATE TABLE backups (
     id TEXT PRIMARY KEY, server TEXT NOT NULL, made TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, what TEXT NOT NULL,
     level TEXT NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, hash TEXT, note TEXT, copied TEXT
   );
   CREATE INDEX backups_server ON backups (server, made);`,
]

const COLUMNS = ['id', 'name', 'type', 'version', 'java', 'jar', 'minRam', 'maxRam', 'port', 'folder', 'state', 'problem', 'lastPlayed', 'build'] as const

export class Db {
  private db: DatabaseSync

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true })
    this.db = new DatabaseSync(path.join(dataDir, 'panel.db'))
    this.db.exec('PRAGMA journal_mode = WAL')
    const at = Number(this.db.prepare('PRAGMA user_version').get()!.user_version)
    if (at > STEPS.length) throw new Error('This data folder was last used by a newer mc-panel. Update mc-panel, then start it again.')
    for (let i = at; i < STEPS.length; i++) this.db.exec(`BEGIN; ${STEPS[i]} PRAGMA user_version = ${i + 1}; COMMIT;`)
  }

  get(key: string): string | null {
    return (this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value as string) ?? null
  }
  set(key: string, value: string) {
    this.db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  addSession(hash: string, expires: number) {
    this.db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now())
    this.db.prepare('INSERT INTO sessions VALUES (?, ?)').run(hash, expires)
  }
  hasSession(hash: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM sessions WHERE hash = ? AND expires > ?').get(hash, Date.now())
  }
  removeSession(hash: string) {
    this.db.prepare('DELETE FROM sessions WHERE hash = ?').run(hash)
  }

  servers(): ServerRow[] {
    return this.db.prepare(`SELECT ${COLUMNS.join(', ')} FROM servers ORDER BY created, rowid`).all() as unknown as ServerRow[]
  }
  addServer(row: ServerRow) {
    this.db
      .prepare(`INSERT INTO servers (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)
      .run(...COLUMNS.map((c) => row[c]))
  }
  saveServer(row: ServerRow) {
    const rest = COLUMNS.filter((c) => c !== 'id')
    this.db
      .prepare(`UPDATE servers SET ${rest.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...rest.map((c) => row[c]), row.id)
  }
  removeServer(id: string) {
    this.db.prepare('DELETE FROM servers WHERE id = ?').run(id)
  }
  /** Everything the panel remembers about a server that is gone for good */
  forget(id: string) {
    this.removeServer(id)
    this.db.prepare('DELETE FROM backups WHERE server = ?').run(id)
    this.db.prepare("DELETE FROM settings WHERE key LIKE '%:' || ?").run(id)
  }
  unset(key: string) {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  }

  /** Newest first */
  backups(server: string): BackupRow[] {
    return this.db.prepare(`SELECT ${BACKUP_COLUMNS.join(', ')} FROM backups WHERE server = ? ORDER BY made DESC, rowid DESC`).all(server) as unknown as BackupRow[]
  }
  addBackup(row: BackupRow) {
    this.db.prepare(`INSERT INTO backups (${BACKUP_COLUMNS.join(', ')}) VALUES (${BACKUP_COLUMNS.map(() => '?').join(', ')})`).run(...BACKUP_COLUMNS.map((c) => row[c]))
  }
  setBackup(id: string, change: Partial<Pick<BackupRow, 'name' | 'copied' | 'path'>>) {
    for (const [k, v] of Object.entries(change)) this.db.prepare(`UPDATE backups SET ${k} = ? WHERE id = ?`).run(v, id)
  }
  removeBackup(id: string) {
    this.db.prepare('DELETE FROM backups WHERE id = ?').run(id)
  }
  close() {
    this.db.close()
  }
}
