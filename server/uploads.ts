import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { MAX_PACK_BYTES, type PackFacts, type PackUpload } from '../shared/types.ts'
import { UserError } from './errors.ts'
import { inspectWorld } from './worlds.ts'
import { inspectPack, lookInZip } from './packs.ts'
import { isRar, rarToZip } from './rar.ts'

/** Writes a sent file to disk as it arrives, and refuses it once it passes the limit */
export async function saveUpload(body: Readable, to: string, limit: number) {
  let size = 0
  const count = new Transform({
    transform(chunk: Buffer, _enc, next) {
      size += chunk.length
      next(size > limit ? new UserError(`This file is larger than ${Math.round(limit / 1024 ** 2)} MB, so it was not added.`, 413) : null, chunk)
    },
  })
  try {
    await pipeline(body, count, createWriteStream(to))
  } catch (e) {
    await rm(to, { force: true })
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOSPC') throw new UserError('The disk is full. Free up some space and try again.', 507)
    if (code === 'ERR_STREAM_PREMATURE_CLOSE') throw new UserError('The upload was cut off. Try again.')
    throw e
  }
}

/** Files that were sent but not used yet */
export class Uploads {
  readonly dir: string
  private packs = new Map<string, { file: string; facts: PackFacts }>()

  private worlds = new Map<string, { server: string; file: string; facts: Awaited<ReturnType<typeof inspectWorld>> }>()

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'uploads')
  }

  /** Clears what an earlier run left, except files a half-made server still needs */
  async tidy(keep: string[]) {
    for (const f of await readdir(this.dir).catch(() => [])) {
      const full = path.join(this.dir, f)
      if (!keep.includes(full)) await rm(full, { recursive: true, force: true }).catch(() => {})
    }
  }

  async save(body: Readable, limit = MAX_PACK_BYTES): Promise<string> {
    await mkdir(this.dir, { recursive: true })
    const file = path.join(this.dir, `${randomUUID()}.zip`)
    await saveUpload(body, file, limit)
    return file
  }

  async addPack(name: string, body: Readable): Promise<PackUpload> {
    if (!/\.(zip|rar)$/i.test(name)) throw new UserError('A Server Pack is a .zip or .rar file.')
    const file = await this.save(body)
    try {
      if (await isRar(file)) {
        const rar = `${file}.rar`
        await rename(file, rar)
        await rarToZip(rar, file).finally(() => rm(rar, { force: true }).catch(() => {}))
      }
      const facts = await inspectPack(await lookInZip(file))
      const id = path.basename(file, '.zip')
      this.packs.set(id, { file, facts })
      const title = name.replace(/\.(zip|rar)$/i, '').replace(/[-_ ]*server[-_ ]*(pack|files)?/i, ' ').replace(/[_+]/g, ' ').replace(/\s+/g, ' ').trim()
      return { ...facts, id, name: title.slice(0, 60) || 'Modpack' }
    } catch (e) {
      await rm(file, { force: true })
      throw e
    }
  }

  /** A world waits here until the owner has seen what replacing the current one means */
  async addWorld(server: string, name: string, body: Readable) {
    if (!/\.zip$/i.test(name)) throw new UserError('Pack the world folder as a .zip first. In Windows: right-click it, Compress to, ZIP file.')
    const file = await this.save(body)
    try {
      const facts = await inspectWorld(file)
      const id = path.basename(file, '.zip')
      this.worlds.set(id, { server, file, facts })
      return { id, ...facts }
    } catch (e) {
      await rm(file, { force: true })
      throw e
    }
  }

  world(server: string, id: string) {
    const w = this.worlds.get(id)
    if (w?.server !== server) throw new UserError('That file is no longer here. Drop it again.', 404)
    return w
  }

  async forgetWorld(id: string) {
    const w = this.worlds.get(id)
    this.worlds.delete(id)
    if (w) await rm(w.file, { force: true }).catch(() => {})
  }

  get(id: string) {
    const p = this.packs.get(id)
    if (!p) throw new UserError('That file is no longer here. Drop it again.', 404)
    return p
  }

  /** Each file becomes one server */
  used(id: string) {
    this.packs.delete(id)
  }
}
