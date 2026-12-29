import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { FastifyRequest } from 'fastify'
import type { Db } from './db.ts'
import { UserError } from './errors.ts'

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, length: number) => Promise<Buffer>
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

export const COOKIE = 'mc_panel'
export const SESSION_DAYS = 30
const MAX_TRIES = 5
const WAIT_MS = 60_000

/** True only for a browser on this very machine, opened through localhost */
export function isLocal(req: FastifyRequest): boolean {
  const from = req.socket.remoteAddress ?? ''
  const host = (req.headers.host ?? '').replace(/:\d+$/, '')
  return /^(127\.|::1$|::ffff:127\.)/.test(from) && ['localhost', '127.0.0.1', '[::1]'].includes(host)
}

export class Auth {
  private db: Db
  private tries = new Map<string, { count: number; until: number }>()

  constructor(db: Db) {
    this.db = db
  }

  get isSetUp() {
    return this.db.get('password') !== null
  }

  async setPassword(password: string) {
    const salt = randomBytes(16)
    this.db.set('password', `${salt.toString('hex')}:${(await scrypt(password, salt, 64)).toString('hex')}`)
  }

  async login(password: string, from: string): Promise<string> {
    const t = this.tries.get(from)
    if (t && t.count >= MAX_TRIES && t.until > Date.now()) {
      throw new UserError(`Too many tries. Wait ${Math.ceil((t.until - Date.now()) / 1000)} seconds.`, 429)
    }
    // Count before the slow check, so many tries sent at once are all counted
    const fresh = !t || t.until <= Date.now()
    this.tries.set(from, { count: fresh ? 1 : t.count + 1, until: Date.now() + WAIT_MS })

    const [salt, hash] = (this.db.get('password') ?? ':').split(':')
    const given = await scrypt(password, Buffer.from(salt!, 'hex'), 64)
    const wanted = Buffer.from(hash!, 'hex')
    if (wanted.length !== given.length || !timingSafeEqual(wanted, given)) throw new UserError('That password is not right.', 401)

    this.tries.delete(from)
    return this.newSession()
  }

  newSession(): string {
    const token = randomBytes(32).toString('base64url')
    this.db.addSession(sha(token), Date.now() + SESSION_DAYS * 86_400_000)
    return token
  }
  check(token: string | undefined): boolean {
    return !!token && this.db.hasSession(sha(token))
  }
  logout(token: string | undefined) {
    if (token) this.db.removeSession(sha(token))
  }
}
