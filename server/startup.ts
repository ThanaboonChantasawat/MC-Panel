import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { StartupInfo } from '../shared/types.ts'
import { UserError } from './errors.ts'

const FILE = 'mc-panel.cmd'

/** Windows runs what is in this folder when the person signs in. It needs no administrator rights */
export const startupFolder = () => (process.platform === 'win32' && process.env.APPDATA ? path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : null)

/** chcp lets the folder have letters such as Thai. A percent sign has to be doubled in such a file */
export const startupFile = (root: string) =>
  ['@echo off', 'rem Made by mc-panel. Turn it off on the page "This laptop", or delete this file', 'chcp 65001 >nul', `cd /d "${root.replaceAll('%', '%%')}"`, 'set MC_PANEL_QUIET=1', 'start "mc-panel" /min cmd /c .\\start.bat', ''].join('\r\n')

/** Opens the panel when the owner signs in to Windows */
export class Startup {
  private dir: string | null
  private root: string

  constructor(root: string, dir: string | null) {
    this.root = root
    this.dir = dir
  }

  async info(): Promise<StartupInfo> {
    if (!this.dir) return { can: false, on: false, file: null }
    const file = path.join(this.dir, FILE)
    const text = await readFile(file, 'utf8').catch(() => null)
    // One that points to an older place of the panel would start nothing, so it counts as off
    return { can: true, on: text === startupFile(this.root), file: text === null ? null : file }
  }

  async set(on: boolean) {
    if (!this.dir) throw new UserError('This works on Windows only.', 409)
    const file = path.join(this.dir, FILE)
    if (!on) return rm(file, { force: true })
    if (!existsSync(path.join(this.root, 'start.bat'))) throw new UserError('start.bat is missing from the panel’s folder.', 409)
    await mkdir(this.dir, { recursive: true })
    await writeFile(file, startupFile(this.root))
  }
}
