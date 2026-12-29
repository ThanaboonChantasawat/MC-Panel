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
  state: 'installing' | 'ready' | 'failed'
  problem: string | null
  lastPlayed: string | null
}

const COLUMNS = ['id', 'name', 'type', 'version', 'java', 'jar', 'minRam', 'maxRam', 'port', 'folder', 'state', 'problem', 'lastPlayed'] as const

export class Db {
  private db: DatabaseSync

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true })
    this.db = new DatabaseSync(path.join(dataDir, 'panel.db'))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS servers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, version TEXT NOT NULL,
        java INTEGER NOT NULL, jar TEXT NOT NULL, minRam INTEGER NOT NULL, maxRam INTEGER NOT NULL,
        port INTEGER NOT NULL, folder TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
        problem TEXT, lastPlayed TEXT, created INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `)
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
  close() {
    this.db.close()
  }
}
