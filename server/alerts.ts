import { statfs } from 'node:fs/promises'
import type { AlertInfo } from '../shared/types.ts'
import type { Db } from './db.ts'
import { UserError } from './errors.ts'

const WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com(\/api\/webhooks\/\d{5,25}\/[\w-]{20,120})\/?$/
const GB = 1024 ** 3
const LOW_GB = 10
/** Free again by this much before a new warning, so one that goes up and down does not write all day */
const FINE_GB = 15

/** Writes to the owner's Discord channel. Anyone with the address can write there, so it is a secret and never leaves here again */
export class Alerts {
  private db: Db
  private base: string
  /** One at a time and in order */
  private line: Promise<void> = Promise.resolve()

  constructor(db: Db, base: string) {
    this.db = db
    this.base = base
  }

  info(): AlertInfo {
    return { on: !!this.db.get('discord'), last: this.db.get('discord:last'), problem: this.db.get('discord:problem') }
  }

  set(address: string) {
    const url = address.trim()
    if (url && !WEBHOOK.test(url)) throw new UserError('That is not a Discord webhook address. It starts with https://discord.com/api/webhooks/')
    this.db.unset('discord:last')
    this.db.unset('discord:problem')
    if (url) this.db.set('discord', url)
    else this.db.unset('discord')
  }

  /** Never fails, because a message that does not arrive must not stop a backup or a restart */
  send(text: string): Promise<void> {
    if (!this.db.get('discord')) return Promise.resolve()
    return (this.line = this.line.then(() => this.post(text)).catch(() => {}))
  }

  private async post(text: string) {
    const way = WEBHOOK.exec(this.db.get('discord') ?? '')?.[1]
    if (!way) return
    let problem = 'Discord could not be reached. Check the internet connection.'
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`${this.base}${way}`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { 'Content-Type': 'application/json' },
          // Names from a server or a log must not call people
          body: JSON.stringify({ username: 'mc-panel', content: text.slice(0, 1900), allowed_mentions: { parse: [] } }),
        })
        await res.body?.cancel()
        if (res.ok) {
          this.db.set('discord:last', new Date().toISOString())
          this.db.unset('discord:problem')
          return
        }
        problem = res.status === 401 || res.status === 404 ? 'Discord no longer knows this webhook. Make a new one and paste it here.' : `Discord did not take the message (${res.status}).`
        if (res.status < 500 && res.status !== 429) break
        await wait(Math.min(Number(res.headers.get('retry-after')) || 2, 30))
      } catch {
        await wait(2)
      }
    }
    this.db.set('discord:problem', problem)
  }

  /** Warns once when a drive is nearly full */
  async checkSpace(folder: string) {
    const f = await statfs(folder).catch(() => null)
    if (!f) return
    const free = (f.bavail * f.bsize) / GB
    this.space(free)
  }
  space(freeGb: number) {
    const warned = this.db.get('disk:warned') !== null
    if (warned && freeGb > FINE_GB) this.db.unset('disk:warned')
    if (warned || freeGb >= LOW_GB || !this.db.get('discord')) return
    this.db.set('disk:warned', '1')
    void this.send(`The drive with the servers is nearly full: ${freeGb.toFixed(1)} GB left. Look under Tools, Disk space, to see what is big.`)
  }
}
const wait = (seconds: number) => new Promise<void>((r) => setTimeout(r, seconds * 1000).unref())
