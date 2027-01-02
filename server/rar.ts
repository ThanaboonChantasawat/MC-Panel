import { open, rm } from 'node:fs/promises'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { UserError } from './errors.ts'
import type { FromRar, Unpacked } from './rar-worker.ts'
import { MAX_ENTRIES, needSpace, writeZip } from './zip.ts'

const PROBLEMS = {
  password: 'This .rar has a password. Unpack it on your PC, pack the folder again as a .zip, and drop that.',
  parts: 'This .rar is one part of several. Unpack them on your PC, pack the folder as one .zip, and drop that.',
  many: 'This .rar holds too many files.',
  damaged: 'This file is damaged or is not a real .rar. Download it again.',
}

/** Goes by what is in the file, because people rename .rar files to .zip */
export async function isRar(file: string): Promise<boolean> {
  const f = await open(file, 'r')
  try {
    const { buffer } = await f.read(Buffer.alloc(6), 0, 6, 0)
    return buffer.toString('latin1') === 'Rar!\x1a\x07'
  } finally {
    await f.close()
  }
}

/** Packs a .rar again as a .zip, so the rest of the panel only has to know one kind. Works beside the panel, so servers keep their console */
export async function rarToZip(file: string, to: string): Promise<void> {
  const temp = `${to}.files`
  const worker = new Worker(new URL('./rar-worker.ts', import.meta.url), { workerData: { file, to: temp, limit: MAX_ENTRIES } })
  try {
    const files = await new Promise<Unpacked[]>((resolve, reject) => {
      worker.on('message', (m: FromRar) => {
        if ('problem' in m) return reject(new UserError(PROBLEMS[m.problem]))
        if ('files' in m) return resolve(m.files)
        // Room for the files and for the .zip made from them
        needSpace(path.dirname(to), m.bytes * 2).then(() => worker.postMessage('go'), reject)
      })
      worker.once('error', reject)
      worker.once('exit', () => reject(new UserError(PROBLEMS.damaged)))
    })
    const mtime = new Date()
    await writeZip(to, files.map((f) => ({ ...f, mtime, optional: false })))
  } catch (e) {
    await rm(to, { force: true }).catch(() => {})
    throw e
  } finally {
    await worker.terminate()
    await rm(temp, { recursive: true, force: true }).catch(() => {})
  }
}
