import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { UserError } from './errors.ts'

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/**
 * Turns a server name into a folder name that Windows accepts. Only plain English letters are kept, because Java
 * and some mods cannot open files in folders whose names the computer's language settings do not cover
 */
export function folderName(name: string): string {
  const clean = name
    .replace(/[^A-Za-z0-9 _-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim()
  return !/[A-Za-z0-9]/.test(clean) ? 'server' : RESERVED.test(clean) ? `server ${clean}` : clean
}

/** taken: folders promised to servers that may not exist on disk yet */
export function freeFolder(root: string, name: string, taken: string[]): string {
  const used = new Set(taken.map((t) => t.toLowerCase()))
  const base = folderName(name)
  for (let i = 1; ; i++) {
    const dir = path.join(root, i === 1 ? base : `${base} ${i}`)
    if (!existsSync(dir) && !used.has(dir.toLowerCase())) return dir
  }
}

export function checkRoot(folder: string): string {
  const full = path.normalize(folder.trim())
  if (!path.isAbsolute(full)) throw new UserError('Use a full path, such as D:\\minecraft.')
  if (path.parse(full).root === full) throw new UserError('Pick a folder on the drive, not the whole drive.')
  return full
}

/** server.properties is read as Latin-1 by older versions, so other letters are written as \uXXXX */
export const encodeProperty = (s: string) =>
  s
    .replaceAll('\\', '\\\\')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

export async function writeProperties(folder: string, values: Record<string, string>) {
  await writeFile(
    path.join(folder, 'server.properties'),
    Object.entries(values)
      .map(([k, v]) => `${k}=${encodeProperty(v)}\n`)
      .join(''),
  )
}

export const decodeProperty = (s: string) => s.replace(/\\(u([0-9a-fA-F]{4})|.)/g, (_, c: string, hex?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : ({ n: '\n', t: '\t', r: '\r' }[c] ?? c)))

export async function readProperty(folder: string, key: string): Promise<string | null> {
  const text = await readFile(path.join(folder, 'server.properties'), 'utf8').catch(() => '')
  const safe = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const value = new RegExp(`^[ \\t]*${safe}[ \\t]*[=:][ \\t]*(.*?)\\r?$`, 'm').exec(text)?.[1]
  return value === undefined ? null : decodeProperty(value)
}

/** Changes one value and leaves the rest of the file as it is */
export async function setProperty(folder: string, key: string, value: string) {
  const file = path.join(folder, 'server.properties')
  const text = await readFile(file, 'utf8').catch(() => '')
  const line = new RegExp(`^([ \\t]*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*[=:][ \\t]*).*?(\\r?)$`, 'm')
  const next = line.test(text) ? text.replace(line, (_, a: string, b: string) => a + encodeProperty(value) + b) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${key}=${encodeProperty(value)}\n`
  await writeFile(file, next)
}

/** The port in the file wins, because the owner may have changed it by hand */
export async function readPort(folder: string): Promise<number | null> {
  const text = await readFile(path.join(folder, 'server.properties'), 'latin1').catch(() => '')
  const port = Number(/^server-port\s*[=:]\s*(\d+)/m.exec(text)?.[1])
  return port > 0 && port < 65536 ? port : null
}

export async function portFree(port: number): Promise<boolean> {
  const free = (host: string) =>
    new Promise<boolean>((resolve) => {
      const probe = net.createServer()
      // A computer without IPv6 has nothing there that could be in the way
      probe.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'EAFNOSUPPORT' || e.code === 'EADDRNOTAVAIL'))
      probe.listen({ port, host, exclusive: true }, () => probe.close(() => resolve(true)))
    })
  // Windows lets one program have the IPv4 side and another the IPv6 side, so each is looked at
  return (await free('0.0.0.0')) && (await free('::'))
}

/** Addresses other devices at home can use, most likely one first */
export function lanAddresses(): string[] {
  const virtual = /vethernet|virtualbox|vmware|wsl|docker|hyper-v|tailscale|zerotier|loopback|^br-|^veth/i
  const rank = (ip: string) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2)
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !virtual.test(name))
    .flatMap(([, list]) => list ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    .map((a) => a.address)
    .sort((a, b) => rank(a) - rank(b))
}
