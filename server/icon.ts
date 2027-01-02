import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { UserError } from './errors.ts'

const MAX_BYTES = 128 * 1024
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** The game takes this name and no other, and shows the picture in everyone's server list */
const at = (folder: string) => path.join(folder, 'server-icon.png')

/** Width and height are always written at the same place, right after the start of the first part */
const sizeOf = (b: Buffer): [number, number] | null => (b.length > 24 && b.subarray(0, 8).equals(PNG) && b.toString('latin1', 12, 16) === 'IHDR' ? [b.readUInt32BE(16), b.readUInt32BE(20)] : null)

/** The picture as a data address, or null when there is none the game could use */
export async function readIcon(folder: string): Promise<string | null> {
  const b = await readFile(at(folder)).catch(() => null)
  return b && b.length <= MAX_BYTES && sizeOf(b)?.join() === '64,64' ? `data:image/png;base64,${b.toString('base64')}` : null
}

export async function saveIcon(folder: string, body: Readable): Promise<void> {
  const parts: Buffer[] = []
  let size = 0
  for await (const c of body) {
    size += (c as Buffer).length
    if (size > MAX_BYTES) throw new UserError('This picture is too large.', 413)
    parts.push(c as Buffer)
  }
  const b = Buffer.concat(parts)
  // The page makes it fit before sending, and the game ignores any other size
  if (sizeOf(b)?.join() !== '64,64') throw new UserError('The picture must be a .png of 64 by 64 pixels.')
  const temp = path.join(folder, `.${randomUUID()}.part`)
  try {
    await writeFile(temp, b)
    await rename(temp, at(folder))
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

export const removeIcon = (folder: string) => rm(at(folder), { force: true })
