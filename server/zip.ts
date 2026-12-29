import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, open, readdir, stat, statfs } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import yauzl, { type Entry, type ZipFile } from 'yauzl'
import yazl from 'yazl'
import { UserError } from './errors.ts'

/** Goes through a zip one entry at a time. Return false from visit to stop early */
async function walkZip(file: string | Buffer, visit: (entry: Entry, read: () => Promise<Readable>) => Promise<boolean | void>): Promise<void> {
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    const done = (e: Error | null, z?: ZipFile) => (e || !z ? reject(e) : resolve(z))
    if (typeof file === 'string') yauzl.open(file, { lazyEntries: true, autoClose: false }, done)
    else yauzl.fromBuffer(file, { lazyEntries: true }, done)
  })
  const read = (entry: Entry) => () =>
    new Promise<Readable>((resolve, reject) => zip.openReadStream(entry, (e, s) => (e || !s ? reject(e) : resolve(s))))
  try {
    await new Promise<void>((resolve, reject) => {
      zip.once('error', reject)
      zip.once('end', resolve)
      zip.on('entry', (entry: Entry) => {
        visit(entry, read(entry)).then((go) => (go === false ? resolve() : zip.readEntry()), reject)
      })
      zip.readEntry()
    })
  } finally {
    if (typeof file !== 'string') return
    // Wait until the file is really closed, because Windows cannot rename a file that is open
    await new Promise<void>((resolve) => {
      zip.once('close', () => resolve())
      zip.close()
    })
  }
}

async function textOf(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const c of stream) parts.push(c as Buffer)
  return Buffer.concat(parts)
}

/** Reads a few small files out of a zip. Files that are missing or larger than the limit are left out */
export async function readZipFiles(file: string | Buffer, wanted: (name: string) => boolean, limit = 512 * 1024): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>()
  await walkZip(file, async (entry, read) => {
    if (!entry.fileName.endsWith('/') && entry.uncompressedSize <= limit && wanted(entry.fileName)) found.set(entry.fileName, await textOf(await read()))
  })
  return found
}

export async function readZipTexts(file: string | Buffer, wanted: string[], limit?: number): Promise<Map<string, string>> {
  const found = await readZipFiles(file, (n) => wanted.includes(n), limit)
  return new Map([...found].map(([k, v]) => [k, v.toString('utf8')]))
}

export interface ZipItem {
  name: string
  size: number
}
export const MAX_ENTRIES = 300_000

export async function listZip(file: string): Promise<ZipItem[]> {
  const items: ZipItem[] = []
  await walkZip(file, async (e) => {
    if (items.length >= MAX_ENTRIES) throw new UserError('This zip holds too many files.')
    items.push({ name: e.fileName, size: e.uncompressedSize })
  })
  return items
}

export async function needSpace(folder: string, bytes: number) {
  const s = await statfs(folder)
  const free = s.bavail * s.bsize
  // Leaves a little room, because Windows and the servers need some too
  if (free < bytes + 512 * 1024 ** 2) {
    const gb = (n: number) => (n / 1024 ** 3).toFixed(1)
    throw new UserError(`There is not enough free space. This needs about ${gb(bytes)} GB and ${gb(free)} GB is free.`, 507)
  }
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i
/** Where a zip entry would land, or an error if it tries to leave the folder or has a name Windows cannot use */
export function safeTarget(folder: string, name: string): string {
  const parts = name.split('/').filter((p) => p !== '' && p !== '.')
  const bad = name.startsWith('/') || !parts.length || parts.some((p) => p === '..' || /[\\:*?"<>|\x00-\x1f]/.test(p) || RESERVED.test(p) || /[. ]$/.test(p))
  const target = path.resolve(folder, ...parts)
  if (bad || !target.startsWith(path.resolve(folder) + path.sep)) throw new UserError(`This zip holds a file name that cannot be used: ${name.slice(0, 100)}`)
  return target
}

export interface UnzipOptions {
  /** Gives the path to unpack to, or null to leave the entry out */
  rename?: (name: string) => string | null
  signal?: AbortSignal
  onProgress?: (fraction: number) => void
}
const UNIX_LINK = 0o120000

export async function unzip(file: string, to: string, { rename = (n) => n, signal, onProgress = () => {} }: UnzipOptions = {}): Promise<number> {
  const total = (await listZip(file)).reduce((sum, i) => sum + (rename(i.name) === null ? 0 : i.size), 0)
  await mkdir(to, { recursive: true })
  await needSpace(to, total)
  let done = 0
  let count = 0
  await walkZip(file, async (entry, read) => {
    signal?.throwIfAborted()
    const name = rename(entry.fileName)
    if (!name) return
    // Links could point outside the folder
    if (((entry.externalFileAttributes >>> 16) & 0o170000) === UNIX_LINK) return
    const target = safeTarget(to, name)
    if (entry.fileName.endsWith('/')) return void (await mkdir(target, { recursive: true }))
    await mkdir(path.dirname(target), { recursive: true })
    const watch = new Transform({
      transform(chunk: Buffer, _enc, next) {
        done += chunk.length
        if (total) onProgress(Math.min(done / total, 1))
        next(null, chunk)
      },
    })
    // yauzl itself refuses an entry that turns out larger than it says
    await pipeline(await read(), watch, createWriteStream(target), { signal })
    count++
  })
  return count
}

export interface SourceFile {
  /** Path inside the zip, with forward slashes */
  name: string
  full: string
  size: number
  mtime: Date
  /** A file that may be left out when another program has locked it */
  optional: boolean
}

/** Lists files under a folder. Links are not followed */
export async function filesUnder(base: string, rel: string, optional: boolean): Promise<SourceFile[]> {
  const full = path.join(base, rel)
  const top = await lstat(full).catch(() => null)
  if (!top || top.isSymbolicLink()) return []
  const one = async (f: string): Promise<SourceFile[]> => {
    const s = await stat(f).catch(() => null)
    return s ? [{ name: path.relative(base, f).split(path.sep).join('/'), full: f, size: s.size, mtime: s.mtime, optional }] : []
  }
  if (top.isFile()) return one(full)
  const out: SourceFile[] = []
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(path.join(dir, e.name))
      else if (e.isFile() && e.name !== 'session.lock' && !e.name.endsWith('.part')) out.push(...(await one(path.join(dir, e.name))))
    }
  }
  await walk(full)
  return out
}

/** Lists what had to be left out of a zip */
export const SKIPPED = 'mc-panel-skipped.json'
const PACKED = /\.(mca|mcr|gz|jar|zip|png|jpg|ogg|dat|dat_old)$/i
const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES'])

/** Writes files into a new zip and gives its size, hash and the locked files that had to be left out */
export async function writeZip(
  to: string,
  files: SourceFile[],
  { signal, onProgress = () => {}, extra = {} }: { signal?: AbortSignal; onProgress?: (fraction: number) => void; extra?: Record<string, string> } = {},
) {
  const zip = new yazl.ZipFile()
  const hash = createHash('sha256')
  let size = 0
  const count = new Transform({
    transform(chunk: Buffer, _enc, next) {
      hash.update(chunk)
      size += chunk.length
      next(null, chunk)
    },
  })
  const written = pipeline(zip.outputStream as Readable, count, createWriteStream(to), { signal })
  // Handled where it is awaited below. This only keeps an early failure from ending the panel
  written.catch(() => {})
  const total = files.reduce((n, f) => n + f.size, 0) || 1
  let done = 0
  const skipped: string[] = []
  const failed = new Promise<never>((_, reject) => written.catch(reject))
  failed.catch(() => {})
  try {
    for (const [name, text] of Object.entries(extra)) zip.addBuffer(Buffer.from(text), name)
    for (const f of files) {
      signal?.throwIfAborted()
      const handle = await open(f.full, 'r').catch((e: NodeJS.ErrnoException) => e)
      if (handle instanceof Error) {
        // Gone since the list was made. Minecraft replaces small files all the time
        if (handle.code === 'ENOENT') continue
        if (f.optional && LOCKED.has(handle.code ?? '')) {
          skipped.push(f.name)
          continue
        }
        throw handle
      }
      // A file can also be locked only once it is read, so small ones are read first and big ones are tested
      const small = f.size < 4 * 1024 ** 2
      let stream: Readable
      try {
        if (small) stream = Readable.from([await handle.readFile()])
        else {
          await handle.read(Buffer.alloc(1), 0, 1, f.size - 1)
          stream = handle.createReadStream({ start: 0, autoClose: false })
        }
      } catch (e) {
        await handle.close()
        if (!f.optional || !LOCKED.has((e as NodeJS.ErrnoException).code ?? '')) throw e
        skipped.push(f.name)
        continue
      }
      const finished = new Promise<void>((resolve, reject) => {
        stream.once('end', resolve)
        stream.once('error', reject)
      })
      zip.addReadStream(stream, f.name, { mtime: f.mtime, compress: !PACKED.test(f.name) })
      try {
        await Promise.race([finished, failed])
      } finally {
        await handle.close().catch(() => {})
      }
      done += f.size
      onProgress(done / total)
    }
    if (skipped.length) zip.addBuffer(Buffer.from(JSON.stringify(skipped)), SKIPPED)
    zip.end()
    await written
  } catch (e) {
    // Lets go of the half-made file, so it can be removed
    count.destroy()
    await written.catch(() => {})
    throw e
  }
  return { size, hash: hash.digest('hex'), skipped }
}
