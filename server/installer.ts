import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { UserError } from './errors.ts'

/** Runs a mod loader's own installer inside the server folder and waits for it to finish */
export function runInstaller(java: string, jar: string, cwd: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // Lets the system choose between IPv6 and IPv4, as Forge itself does. Java alone prefers IPv4, which can be very slow
    const child = spawn(java, ['-Djava.net.preferIPv6Addresses=system', '-jar', jar, '--installServer'], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal })
    // It prints tens of thousands of lines, so only the last one that names a problem is kept
    let reason = ''
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', (l) => {
        if (/exception|error|failed|could not|unable to/i.test(l)) reason = l.trim().slice(0, 300)
      })
    }
    child.on('error', (e) => reject(new UserError(signal.aborted ? 'The panel is closing.' : `The installer could not be started: ${e.message}`)))
    child.on('close', (code) => {
      if (code === 0) return resolve()
      reject(new UserError(`The installer stopped with an error (code ${code}). ${reason ? `It said: ${reason}` : 'Check the internet connection and try again.'}`))
    })
  })
}
