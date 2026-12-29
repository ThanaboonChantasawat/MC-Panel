import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { UserError } from './errors.ts'

/**
 * Runs a mod loader's own installer inside the server folder and waits for it to finish. It fails when even one of its
 * many downloads breaks, which was seen for real, but keeps the good files. So running it again gets further each time
 */
export async function runInstaller(java: string, jar: string, cwd: string, signal: AbortSignal, onRetry: (attempt: number) => void = () => {}, args = ['--installServer']): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const broken = await runOnce(java, jar, cwd, signal, args)
    if (!broken) return
    if (attempt >= 5) throw new UserError('Some of the loader’s files could not be downloaded, even after 5 tries. Its site may be having trouble. Press Try again later: the files that did arrive are kept.', 502)
    onRetry(attempt + 1)
  }
}

/** True when it stopped because of broken downloads */
function runOnce(java: string, jar: string, cwd: string, signal: AbortSignal, args: string[]): Promise<boolean> {
  return new Promise((resolve, reject) => {
    // Lets the system choose between IPv6 and IPv4, as Forge itself does. Java alone prefers IPv4, which can be very slow
    const child = spawn(java, ['-Djava.net.preferIPv6Addresses=system', '-jar', jar, ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal })
    // It prints tens of thousands of lines, so only the last one that names a problem is kept
    let reason = ''
    let downloads = false
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', (l) => {
        if (/failed to download/i.test(l)) downloads = true
        if (/exception|error|failed|could not|unable to/i.test(l)) reason = l.trim().slice(0, 300)
      })
    }
    child.on('error', (e) => reject(new UserError(signal.aborted ? 'The panel is closing.' : `The installer could not be started: ${e.message}`)))
    child.on('close', (code) => {
      if (code === 0) return resolve(false)
      if (downloads && !signal.aborted) return resolve(true)
      reject(new UserError(`The installer stopped with an error (code ${code}). ${reason ? `It said: ${reason}` : 'Check the internet connection and try again.'}`))
    })
  })
}
