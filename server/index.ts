import { spawn } from 'node:child_process'
import path from 'node:path'
import { buildApp } from './app.ts'
import { lanAddresses } from './files.ts'
import { startupFolder } from './startup.ts'

const root = path.resolve(import.meta.dirname, '..')
const port = Number(process.env.PORT) || 3000

const panel = await buildApp({ dataDir: process.env.PANEL_DATA ?? path.join(root, 'data'), webDir: path.join(root, 'dist'), startupDir: startupFolder() })

panel.manager.keepAwake = true

try {
  await panel.app.listen({ port, host: '0.0.0.0' })
} catch (e) {
  const inUse = (e as NodeJS.ErrnoException).code === 'EADDRINUSE'
  console.error(inUse ? `Port ${port} is in use. Is the panel already open in another window?` : e)
  process.exit(1)
}

console.log('\nmc-panel is on.')
console.log(`  On this computer:  http://localhost:${port}`)
for (const ip of lanAddresses()) console.log(`  From other devices: http://${ip}:${port}`)
console.log('\nPress Ctrl+C here to close it. Servers are saved and stopped first.\n')

// Set by start.bat. Opened from here so the page is never opened before the panel answers
if (process.env.OPEN_BROWSER && process.platform === 'win32') {
  spawn('explorer.exe', [`http://localhost:${port}`], { stdio: 'ignore' }).on('error', () => {})
}

let closing = false
async function close() {
  if (closing) return
  closing = true
  console.log('Saving worlds and stopping servers. Please wait.')
  await panel.close()
  process.exit(0)
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(signal, () => void close())
process.on('uncaughtException', (e) => {
  console.error(e)
  void close()
})
