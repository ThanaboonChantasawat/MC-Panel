import { createHash } from 'node:crypto'
import { setDefaultResultOrder } from 'node:dns'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { UserError } from './errors.ts'

// Like browsers do. Forge's site was seen crawling at 10 KB/s over IPv4 from Thailand while IPv6 took a second.
// Node falls back to IPv4 by itself when IPv6 does not connect
setDefaultResultOrder('ipv6first')

// Says what kind of program this is, and nothing about who runs it
const USER_AGENT = 'minecraft-server-panel/0.1.0'
const STALL_MS = 60_000

const hostOf = (url: string) => new URL(url).host

async function request(url: string, signal: AbortSignal, send?: unknown): Promise<Response> {
  let res: Response
  try {
    res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...(send !== undefined && { 'Content-Type': 'application/json' }) }, signal, ...(send !== undefined && { method: 'POST', body: JSON.stringify(send) }) })
  } catch (e) {
    if (signal.aborted) throw new UserError(`${hostOf(url)} did not answer in time. Try again in a moment.`, 502)
    throw new UserError(`Could not reach ${hostOf(url)}. Check that this computer is online.`, 502)
  }
  if (!res.ok) throw new UserError(`${hostOf(url)} answered with an error (${res.status}). Try again later.`, 502)
  return res
}

export async function getText(url: string): Promise<string> {
  const res = await request(url, AbortSignal.timeout(20_000))
  return (await res.text()).trim()
}

export async function getJson<T>(url: string): Promise<T> {
  const res = await request(url, AbortSignal.timeout(20_000))
  try {
    return (await res.json()) as T
  } catch {
    throw new UserError(`${hostOf(url)} sent something the panel could not read.`, 502)
  }
}

/** Asks a question that is too long for an address */
export async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await request(url, AbortSignal.timeout(30_000), body)
  try {
    return (await res.json()) as T
  } catch {
    throw new UserError(`${hostOf(url)} sent something the panel could not read.`, 502)
  }
}

export interface FileSource {
  url: string
  hash?: { algo: 'sha1' | 'sha256' | 'sha512'; value: string }
}

/** Downloads to a temporary name and only puts the file in place once it is complete and its hash matches */
export async function download(src: FileSource, to: string, onProgress: (fraction: number) => void = () => {}) {
  const stop = new AbortController()
  let timer = setTimeout(() => stop.abort(), STALL_MS)
  const alive = () => {
    clearTimeout(timer)
    timer = setTimeout(() => stop.abort(), STALL_MS)
  }
  const part = `${to}.part`
  try {
    const res = await request(src.url, stop.signal)
    await mkdir(path.dirname(to), { recursive: true })
    const total = Number(res.headers.get('content-length')) || 0
    const hash = createHash(src.hash?.algo ?? 'sha256')
    let done = 0
    const watch = new Transform({
      transform(chunk: Buffer, _enc, next) {
        alive()
        hash.update(chunk)
        done += chunk.length
        if (total) onProgress(Math.min(done / total, 1))
        next(null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(res.body as never), watch, createWriteStream(part))
    if (src.hash && hash.digest('hex') !== src.hash.value.toLowerCase()) {
      throw new UserError('The downloaded file was damaged on the way, so it was thrown away. Try again.', 502)
    }
    await rename(part, to)
  } catch (e) {
    await rm(part, { force: true })
    if (e instanceof UserError) throw e
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOSPC') throw new UserError('The disk is full. Free up some space and try again.', 507)
    throw new UserError(`The download from ${hostOf(src.url)} stopped halfway. Try again.`, 502)
  } finally {
    clearTimeout(timer)
  }
}
