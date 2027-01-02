import { createExtractorFromFile } from 'node-unrar-js'
import { mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'

export interface Unpacked {
  /** The path inside the .rar */
  name: string
  /** Where it was put, under a plain number */
  full: string
  size: number
}
export type FromRar = { problem: 'password' | 'parts' | 'many' | 'damaged'; detail?: string } | { bytes: number } | { files: Unpacked[] }

/**
 * Unpacks a .rar into an empty folder. Every file gets a number for a name, so nothing written inside the .rar decides
 * where a file lands. The first message gives the size, and unpacking starts when the panel answers
 */
async function main(say: (m: FromRar) => void, { file, to, limit }: { file: string; to: string; limit: number }) {
  const numbers = new Map<string, number>()
  const place = (name: string) => path.join(to, String(numbers.get(name)))
  const rar = await createExtractorFromFile({
    filepath: file,
    targetPath: to,
    filenameTransform: (name) => {
      if (!numbers.has(name)) numbers.set(name, numbers.size)
      return String(numbers.get(name))
    },
  })
  const { arcHeader, fileHeaders } = rar.getFileList()
  if (arcHeader.flags.volume) return say({ problem: 'parts' })
  let bytes = 0
  let count = 0
  for (const h of fileHeaders) {
    if (h.flags.encrypted) return say({ problem: 'password' })
    bytes += h.unpSize
    if (++count > limit) return say({ problem: 'many' })
  }
  const go = new Promise((r) => parentPort!.once('message', r))
  say({ bytes })
  await go
  mkdirSync(to, { recursive: true })
  const files: Unpacked[] = []
  for (const { fileHeader: h } of rar.extract().files) {
    if (h.flags.directory || !numbers.has(h.name)) continue
    files.push({ name: h.name.replaceAll('\\', '/'), full: place(h.name), size: statSync(place(h.name)).size })
  }
  say({ files })
}

if (parentPort) {
  const port = parentPort
  main((m) => port.postMessage(m), workerData).catch((e: Error & { reason?: string }) =>
    port.postMessage({ problem: /PASSWORD/.test(e.reason ?? '') ? 'password' : 'damaged', detail: e.message } satisfies FromRar),
  ).finally(() => port.close())
}
