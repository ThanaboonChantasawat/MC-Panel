import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { Power } from '../shared/types.ts'

/**
 * Tells Windows that the computer is in use, and reads the battery. The request belongs to this small helper, so it ends
 * with it and no setting of Windows is changed. It closes by itself when the panel is gone
 */
const script = (panel: number) => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Namespace Panel -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
$ok = [Panel.Power]::SetThreadExecutionState([uint32]'0x80000001')
[Console]::Out.WriteLine("awake $ok")
while (Get-Process -Id ${panel} -ErrorAction SilentlyContinue) {
  $p = [System.Windows.Forms.SystemInformation]::PowerStatus
  [Console]::Out.WriteLine("power $($p.PowerLineStatus) $([int]$p.BatteryChargeStatus) $([math]::Round($p.BatteryLifePercent * 100))")
  Start-Sleep -Seconds 15
}`

const NO_BATTERY = 128

export class Awake {
  private child: ChildProcess | null = null
  private wanted = false
  private changed: () => void
  power: Power = { awake: false, battery: null }

  constructor(changed: () => void) {
    this.changed = changed
  }

  set(on: boolean) {
    this.wanted = on
    if (process.platform !== 'win32') return
    if (!on) {
      this.child?.kill()
      return
    }
    if (this.child) return
    const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', script(process.pid)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    this.child = child
    createInterface({ input: child.stdout! }).on('line', (l) => {
      const before = JSON.stringify(this.power)
      // It answers with the state from before, and 0 means that it failed
      const awake = /^awake (\d+)/.exec(l)
      if (awake) this.power = { ...this.power, awake: awake[1] !== '0' }
      const p = /^power (\w+) (-?\d+) (\d+)/.exec(l)
      if (p) this.power = { ...this.power, battery: (Number(p[2]) & NO_BATTERY) !== 0 || p[1] === 'Unknown' ? null : { plugged: p[1] === 'Online', percent: Number(p[3]) } }
      if (JSON.stringify(this.power) !== before) this.changed()
    })
    const gone = () => {
      if (this.child !== child) return
      this.child = null
      this.power = { awake: false, battery: null }
      this.changed()
      if (this.wanted) setTimeout(() => this.wanted && this.set(true), 60_000).unref()
    }
    child.on('error', gone)
    child.on('exit', gone)
  }
}
