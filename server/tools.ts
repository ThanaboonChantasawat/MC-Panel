import { execFile } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { loaderOf, type Advice, type Check, type Preset, type PresetRow, type Slow, type SpaceInfo } from '../shared/types.ts'
import { levelName, worldFolders } from './backups.ts'
import type { Db, ServerRow } from './db.ts'
import { UserError } from './errors.ts'
import { readProperty } from './files.ts'
import { healthOf } from './health.ts'
import type { Mods } from './mods.ts'
import type { Runner } from './runner.ts'
import { readReport } from './spark.ts'
import { filesUnder } from './zip.ts'

// Best settings

interface Plan {
  name: string
  why: string
  memory: { small: number; some: number; big: number }
  view: number
  simulation: number
  compression: number
  inviteOnly: boolean
  flight: boolean
}
/** The property each row stands for. Memory and mods are handled apart */
export const PROPS: Record<string, string> = { view: 'view-distance', simulation: 'simulation-distance', compression: 'network-compression-threshold', inviteOnly: 'white-list', flight: 'allow-flight' }

/** Read each time, so the owner can change the numbers without a restart */
export async function presets(row: ServerRow, mods: Mods | null, starters: { slug: string; name: string }[], limitGb: number): Promise<Preset[]> {
  let plans: Record<string, Plan>
  try {
    plans = JSON.parse(await readFile(path.join(import.meta.dirname, 'presets.json'), 'utf8'))
  } catch {
    throw new UserError('server/presets.json could not be read. Check its commas and quotes.')
  }
  const list = mods ? (await mods.list()).filter((m) => m.on) : []
  const plain = (s: string) => s.toLowerCase().replace(/\(.*\)|[^a-z0-9]/g, '')
  const missing = starters.filter((s) => !list.some((m) => plain(m.name).startsWith(plain(s.name))))
  const get = (k: string, or: string) => readProperty(row.folder, k).then((v) => v || or)
  const now = { view: await get('view-distance', '10'), simulation: await get('simulation-distance', '10'), compression: await get('network-compression-threshold', '256'), inviteOnly: await get('white-list', 'false'), flight: await get('allow-flight', 'false') }
  const size = list.length > 100 ? 'big' : list.length > 15 || ['forge', 'neoforge'].includes(loaderOf(row)) ? 'some' : 'small'
  return Object.entries(plans).filter(([id]) => !id.startsWith('/')).map(([id, p]) => {
    const memory = Math.min(p.memory[size], limitGb)
    const yes = (v: string) => (v === 'true' ? 'On' : 'Off')
    const net = (v: string) => (Number(v) < 0 ? 'Off' : v)
    const line = (key: string, name: string, why: string, from: string, value: string, show: (v: string) => string = (v) => v): PresetRow => ({ key, name, why, from: show(from), to: show(value), value, same: from === value })
    return {
      id, name: p.name, why: p.why,
      rows: [
        line('memory', 'Memory', 'Enough for the server, with room left for Windows', String(row.maxRam), String(memory), (v) => `${v} GB`),
        line('view', 'View distance', 'How far you see, in chunks. The biggest effect on chunk loading', now.view, String(p.view)),
        line('simulation', 'Simulation distance', 'How far mobs and machines run. Lower helps the processor', now.simulation, String(p.simulation)),
        line('compression', 'Network compression', 'Not worth the work at home, needed over the internet', now.compression, String(p.compression), net),
        line('inviteOnly', 'Only invited players', 'Keeps strangers out when the server is on the internet', now.inviteOnly, p.inviteOnly ? 'true' : now.inviteOnly, yes),
        line('flight', 'Allow flying', 'Stops jetpacks and lag from getting players kicked', now.flight, String(p.flight), yes),
        ...(starters.length ? [{ key: 'mods', name: row.type === 'paper' ? 'Helpful plugins' : 'Speed mods', why: missing.length ? `Adds ${missing.map((m) => m.name).join(', ')}` : 'All of them are here', from: missing.length ? `${missing.length} missing` : '', to: missing.length ? 'Install' : 'Installed', value: missing.map((m) => m.slug).join(), same: !missing.length }] : []),
      ],
    }
  })
}

// Find what's slow

const SECONDS = 30

/** Time the processor spent, over all of its cores */
function work() {
  const t = os.cpus().map((c) => c.times)
  const idle = t.reduce((n, c) => n + c.idle, 0)
  return { idle, all: t.reduce((n, c) => n + c.user + c.nice + c.sys + c.irq, idle) }
}

/** Watches the main thread with spark and saves the report to a file, so nothing is uploaded */
export async function findSlow(row: ServerRow, runner: Runner, limitGb: number): Promise<Slow> {
  const missing = /^Unknown or incomplete command|^Unknown command/
  const start = Date.now()
  const before = work()
  const said = await runner.ask(`spark profiler start --timeout ${SECONDS} --save-to-file`, (m) => {
    if (missing.test(m) || /^\[⚡\] (Data has been written to: |An error occurred|Unexpected error|There is already|The profiler is already|A profiler is already)/.test(m)) return 'done'
    return /^\[⚡\]/.test(m) ? 'more' : null
  }, { ms: (SECONDS + 60) * 1000 })
  if (!said) throw new UserError('spark did not finish in time. Look at the console, then try again.', 504)
  const end = said.at(-1)!
  if (missing.test(end)) throw new UserError('This needs spark, which is free. Add it under Mods first.', 409)
  const file = /written to: (.+?)\s*$/.exec(end)?.[1]
  if (!file) throw new UserError(`spark could not start: ${end.replace(/^\[⚡\] /, '')}`, 409)
  const full = path.resolve(row.folder, file)
  if (path.relative(row.folder, full).startsWith('..') || path.isAbsolute(path.relative(row.folder, full)) || !full.endsWith('.sparkprofile')) throw new UserError('spark saved its report in another place.')
  let report: ReturnType<typeof readReport>
  try {
    report = readReport(await readFile(full))
  } catch {
    throw new UserError('This version of spark writes its report in a way the panel cannot read.', 502)
  }
  // Made just now by the line above, and read already
  await rm(full, { force: true }).catch(() => {})

  const health = await healthOf(row, runner)
  // Never "spark health": newer versions upload that report by themselves
  const after = work()
  const view = Number((await readProperty(row.folder, 'view-distance')) || 10)
  const slow: Omit<Slow, 'advice'> = { at: new Date(start).toISOString(), tps: health?.tps ?? null, ms: health?.ms ?? null, memory: report.memory, cpu: Math.round((1 - (after.idle - before.idle) / Math.max(1, after.all - before.all)) * 100), busy: report.busy, view, mods: report.mods.map((m) => ({ name: m.id === 'minecraft' ? 'Minecraft itself' : m.id, percent: m.percent })) }
  return { ...slow, advice: advise(slow, row, limitGb) }
}

function advise(s: Omit<Slow, 'advice'>, row: ServerRow, limitGb: number): Advice[] {
  const out: Advice[] = []
  const lagging = s.busy >= 70 || (s.tps !== null && s.tps < 19)
  if (s.memory !== null && s.memory >= 85) out.push(row.maxRam < limitGb ? { text: `Memory is ${s.memory}% full. Give it ${Math.min(row.maxRam + 2, limitGb)} GB under Settings.`, bad: true } : { text: `Memory is ${s.memory}% full, and this computer has no more to give. Remove a few mods or lower the view distance.`, bad: true })
  if (s.cpu !== null && s.cpu >= 85) out.push({ text: `The whole processor is ${s.cpu}% busy. Close other programs on this computer.`, bad: true })
  const top = s.mods.find((m) => m.name !== 'Minecraft itself')
  if (lagging && top && top.percent >= 20) out.push({ text: `${top.name} takes ${top.percent}% of the work. Look for its settings under Configs, or try without it.`, bad: true })
  if (lagging && s.view > 8) out.push({ text: `View distance is ${s.view}. Lowering it to 8 helps the most when chunks are the problem.`, bad: true })
  if (lagging && !out.length) out.push({ text: 'The server cannot keep up. Fewer mobs and machines near each other help, and so does a lower simulation distance.', bad: true })
  if (!out.length) out.push({ text: 'The server keeps up well. If land still loads slowly, make it ahead under Map, and use a network cable instead of Wi-Fi.', bad: false })
  return out
}

// Check the connection

/** Asks a server for its status the way the game's server list does */
export function ping(port: number, ms = 4000): Promise<{ version: string; players: number; max: number } | null> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    let got = Buffer.alloc(0)
    const end = (v: Awaited<ReturnType<typeof ping>>) => {
      s.destroy()
      resolve(v)
    }
    s.setTimeout(ms, () => end(null))
    s.on('error', () => end(null))
    s.on('close', () => resolve(null))
    s.on('connect', () => {
      const host = Buffer.from('localhost')
      const hello = Buffer.concat([Buffer.from([0, 0xff, 0xff, 0xff, 0xff, 0x0f, host.length]), host, Buffer.from([port >> 8, port & 255, 1])])
      s.write(Buffer.concat([Buffer.from([hello.length]), hello, Buffer.from([1, 0])]))
    })
    s.on('data', (d) => {
      got = Buffer.concat([got, d as Buffer])
      if (got.length > 1024 ** 2) return end(null)
      const text = got.toString('utf8')
      const from = text.indexOf('{')
      if (from < 0) return
      try {
        const j = JSON.parse(text.slice(from))
        end({ version: String(j.version?.name ?? ''), players: Number(j.players?.online ?? 0), max: Number(j.players?.max ?? 0) })
      } catch {
        // More is coming
      }
    })
  })
}

/** Reads Windows' own settings. Nothing is changed. The Java path travels as an environment variable, not as part of the script */
const LOOK = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | Select-Object -First 1
$card = Get-NetAdapter -InterfaceIndex $route.ifIndex
$net = Get-NetConnectionProfile -InterfaceIndex $route.ifIndex
$java = Get-NetFirewallApplicationFilter -Program $env:PANEL_JAVA | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' }
$port = Get-NetFirewallPortFilter | Where-Object { $_.LocalPort -eq $env:PANEL_PORT -and $_.Protocol -ne 'UDP' } | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' }
$rules = @($java) + @($port) | Where-Object { $_ } | ForEach-Object { @{ action = "$($_.Action)"; profile = "$($_.Profile)" } }
$on = Get-NetFirewallProfile | Where-Object { $_.Enabled -eq 'True' } | ForEach-Object { "$($_.Name)" }
@{ wifi = ($card.PhysicalMediaType -like '*802.11*'); speed = "$($card.LinkSpeed)"; network = "$($net.NetworkCategory)"; rules = @($rules); on = @($on) } | ConvertTo-Json -Depth 4 -Compress`

interface Windows {
  wifi: boolean
  speed: string
  network: string
  rules: { action: string; profile: string }[]
  on: string[]
}
function windows(java: string, port: number): Promise<Windows | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve) => {
    execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', LOOK], { windowsHide: true, timeout: 60_000, env: { ...process.env, PANEL_JAVA: java, PANEL_PORT: String(port) } }, (e, out) => {
      try {
        resolve(e ? null : (JSON.parse(out) as Windows))
      } catch {
        resolve(null)
      }
    })
  })
}

export async function checkConnection(row: ServerRow, runner: Runner, java: string | null, address: string): Promise<Check[]> {
  const out: Check[] = []
  if (runner.status !== 'running') out.push({ name: 'Server', state: 'bad', text: 'It is off. Press Play, then check again.' })
  else {
    const p = await ping(row.port)
    out.push(p ? { name: 'Server', state: 'good', text: `Answers on port ${row.port}. Players need Minecraft ${row.version}.` } : { name: 'Server', state: 'bad', text: `It is on, but does not answer on port ${row.port}. Restart it, and look at the console.` })
  }
  const ip = await readProperty(row.folder, 'server-ip')
  if (ip) out.push({ name: 'Address in the settings', state: 'warn', text: `server-ip is set to ${ip}, so it answers only there. Clear it under Configs unless you need it.` })
  const w = java ? await windows(java, row.port) : null
  if (!w) return [...out, { name: 'Windows', state: 'warn', text: java ? 'Its firewall and network settings could not be read.' : 'Start the server once, so its Java is there, then check again.' }]
  const here = w.network === 'Public' ? 'Public' : w.network === 'DomainAuthenticated' ? 'Domain' : 'Private'
  const fits = w.rules.filter((r) => /any/i.test(r.profile) || r.profile.includes(here))
  const how = `Open Windows Security, then Firewall & network protection, then Allow an app through firewall. Find Java and tick ${here}.`
  if (!w.on.includes(here)) out.push({ name: 'Windows Firewall', state: 'good', text: 'It is off for this network, so it does not block the server.' })
  else if (fits.some((r) => r.action === 'Block')) out.push({ name: 'Windows Firewall', state: 'bad', text: `It blocks Java on this network. ${how} If there are two entries for Java, tick both.` })
  else if (fits.some((r) => r.action === 'Allow')) out.push({ name: 'Windows Firewall', state: 'good', text: 'Lets players in.' })
  else out.push({ name: 'Windows Firewall', state: 'bad', text: `Java is not allowed yet on this network. ${how}` })
  out.push(w.network === 'Public' ? { name: 'Home network', state: 'warn', text: 'Windows treats it as a public place. In Settings, under Network & internet, open your network and choose Private.' } : { name: 'Home network', state: 'good', text: 'Set as private in Windows.' })
  out.push(w.wifi ? { name: 'Laptop network', state: 'warn', text: `On Wi-Fi (${w.speed}). A network cable makes chunks arrive more steadily.` } : { name: 'Laptop network', state: 'good', text: `On a cable (${w.speed}).` })
  out.push({ name: 'Address for players', state: 'good', text: `${address}:${row.port} at home. For friends elsewhere, see How friends join under Players.` })
  return out
}

// Disk space

async function sizeOf(base: string, rel: string): Promise<number> {
  return (await filesUnder(base, rel, true)).reduce((n, f) => n + f.size, 0)
}
export async function space(row: ServerRow, db: Db, trash: number, freeBytes: number | null): Promise<SpaceInfo> {
  const world = (await Promise.all(worldFolders(await levelName(row.folder)).map((w) => sizeOf(row.folder, w)))).reduce((a, b) => a + b, 0)
  const all = await sizeOf(row.folder, '.')
  const saved = db.backups(row.id)
  const sum = (l: typeof saved) => l.reduce((n, b) => n + b.size, 0)
  const zips = saved.filter((b) => b.kind !== 'aside')
  const aside = await sizeOf(row.folder, '_aside')
  return {
    rows: [
      { name: 'World', size: world, about: 'Grows as players explore' },
      { name: 'Mods, settings and program', size: Math.max(0, all - world - aside), about: null },
      { name: 'Set aside', size: aside, about: aside ? 'Older worlds and mods kept by a restore or an update' : null },
      { name: 'Backups', size: sum(zips), about: zips.length ? `${zips.length} ${zips.length === 1 ? 'backup' : 'backups'}. The oldest automatic ones go first by themselves` : null },
      { name: 'Trash', size: trash, about: trash ? 'Of all servers. Empty it there when you are sure' : null },
    ],
    free: freeBytes,
  }
}
