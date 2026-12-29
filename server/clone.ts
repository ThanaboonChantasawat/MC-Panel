import { existsSync } from 'node:fs'
import { copyFile, mkdir, utimes } from 'node:fs/promises'
import path from 'node:path'
import { ASIDE, levelName, worldFolders, type Step } from './backups.ts'
import { setProperty } from './files.ts'
import { filesUnder, needSpace } from './zip.ts'

const LEFT_OUT = new Set(['logs', 'crash-reports', 'debug', ASIDE.toLowerCase()])

/** Copies a server that is off. The first server's files are only read */
export async function copyServer(from: string, to: string, port: number, world: boolean, { step, signal }: Step) {
  const worlds = worldFolders(await levelName(from)).map((w) => `${w.toLowerCase()}/`)
  step('Looking at the files')
  const files = (await filesUnder(from, '.', false)).filter(({ name }) => {
    const n = name.toLowerCase()
    return !LEFT_OUT.has(n.split('/')[0]!) && (world || !worlds.some((w) => n.startsWith(w)))
  })
  const total = files.reduce((n, f) => n + f.size, 0)
  await mkdir(to, { recursive: true })
  await needSpace(to, total)
  let done = 0
  for (const f of files) {
    signal.throwIfAborted()
    const target = path.join(to, f.name)
    await mkdir(path.dirname(target), { recursive: true })
    await copyFile(f.full, target)
    await utimes(target, f.mtime, f.mtime).catch(() => {})
    done += f.size
    step('Copying', total ? done / total : 1)
  }
  if (existsSync(path.join(to, 'server.properties'))) await setProperty(to, 'server-port', String(port))
}
