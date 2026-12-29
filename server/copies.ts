import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CopyInfo } from '../shared/types.ts'
import type { BackupRow, Db } from './db.ts'
import { UserError } from './errors.ts'
import { checkRoot } from './files.ts'
import { needSpace } from './zip.ts'

const FOLDER = 'mc-panel backups'
/** Copies of automatic backups that stay, for each server. Copies of ones the owner made always stay */
const KEEP = 3
const RETRY_MS = 15 * 60_000

async function hashOf(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Keeps a second copy of the newest backup of every server on another drive or computer */
export class Copies {
  private db: Db
  private home: string
  private names: (server: string) => string
  private busy: Promise<void> | null = null
  private tried = 0

  constructor(db: Db, dataDir: string, names: (server: string) => string) {
    this.db = db
    this.home = dataDir
    this.names = names
  }

  /** Called when a copy stops working, but not again for each new try */
  failed: (problem: string) => void = () => {}

  get done() {
    return this.busy ?? Promise.resolve()
  }

  info(): CopyInfo {
    const folder = this.db.get('copy')
    const last = JSON.parse(this.db.get('copy:last') ?? 'null') as CopyInfo['last']
    return {
      folder, last, problem: folder ? this.db.get('copy:problem') : null, working: !!this.busy,
      sameDrive: !!folder && path.parse(path.resolve(folder)).root.toLowerCase() === path.parse(path.resolve(this.home)).root.toLowerCase(),
    }
  }

  async setFolder(folder: string) {
    if (!folder.trim()) {
      this.db.unset('copy')
      this.db.unset('copy:problem')
      return
    }
    const root = checkRoot(folder)
    if ((path.resolve(root) + path.sep).toLowerCase().startsWith((path.resolve(this.home) + path.sep).toLowerCase())) throw new UserError('This is inside the panel’s own folder. Pick another drive or a shared folder on another computer.')
    const test = path.join(root, FOLDER, `.${randomUUID()}`)
    try {
      await mkdir(path.dirname(test), { recursive: true })
      await writeFile(test, 'test')
      await rm(test)
    } catch {
      throw new UserError(`The panel cannot write to ${root}. Open it in Windows first, and check that the drive is connected or that the shared folder allows changes.`)
    }
    this.db.set('copy', root)
    this.db.unset('copy:problem')
    this.tried = 0
  }

  /** The newest backup of each server that has no copy yet. Set-aside worlds are folders and stay where they are */
  private waiting(): BackupRow[] {
    return this.db.servers().flatMap((s) => {
      const newest = this.db.backups(s.id).find((b) => b.kind !== 'aside')
      return newest && !newest.copied ? [newest] : []
    })
  }

  /** Copies what is missing. Called after each backup, and every minute in case the drive was away */
  run(now = false): Promise<void> {
    if (this.busy) return this.busy
    if (!this.db.get('copy') || (!now && this.db.get('copy:problem') && Date.now() - this.tried < RETRY_MS)) return Promise.resolve()
    const list = this.waiting()
    if (!list.length) return Promise.resolve()
    this.tried = Date.now()
    this.busy = (async () => {
      try {
        for (const b of list) await this.copy(b)
        this.db.unset('copy:problem')
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        const known = this.db.get('copy:problem') !== null
        const problem = e instanceof UserError ? e.message : code === 'ENOSPC' ? 'The other drive is full.' : 'The other drive or computer could not be reached. The panel tries again by itself.'
        this.db.set('copy:problem', problem)
        if (!known) this.failed(problem)
      }
    })().catch(() => {}).finally(() => (this.busy = null))
    return this.busy
  }

  private async copy(b: BackupRow) {
    if (!(await stat(b.path).catch(() => null))) return
    const label = this.names(b.server).replace(/[^\p{L}\p{M}\p{N} ._-]/gu, '').replace(/[. ]+$/, '').trim().slice(0, 50)
    const dir = path.join(this.db.get('copy')!, FOLDER, `${label || 'server'} ${b.server.slice(0, 8)}`)
    const to = path.join(dir, path.basename(b.path))
    const part = `${to}.part`
    try {
      await mkdir(dir, { recursive: true })
      await needSpace(dir, b.size)
      await copyFile(b.path, part)
      // Read back from the other side, because a loose cable or a bad drive can change a file on the way
      if (b.hash && (await hashOf(part)) !== b.hash) throw new UserError('The copy did not match the backup, so it was thrown away. Check the drive and its cable.')
      await rename(part, to)
    } catch (e) {
      await rm(part, { force: true }).catch(() => {})
      throw e
    }
    const at = new Date().toISOString()
    this.db.setBackup(b.id, { copied: at })
    this.db.set('copy:last', JSON.stringify({ at, server: this.names(b.server), made: b.made }))
    if (b.kind !== 'scheduled') return
    // Only files this class wrote are on this list
    const key = `copies:${b.server}`
    const mine = [to, ...(JSON.parse(this.db.get(key) ?? '[]') as string[]).filter((f) => f !== to)]
    for (const old of mine.slice(KEEP)) await rm(old, { force: true }).catch(() => {})
    this.db.set(key, JSON.stringify(mine.slice(0, KEEP)))
  }
}
