import { parse as parseToml } from 'smol-toml'
import { isMap, isScalar, isSeq, parseDocument, parse as parseYaml, type Pair, type Scalar, type YAMLMap } from 'yaml'
import type { ConfigEntry } from '../shared/types.ts'
import { UserError } from './errors.ts'
import { decodeProperty, encodeProperty } from './files.ts'
import { SERVER_SETTINGS } from './settings-data.ts'

export type Format = 'properties' | 'toml' | 'json' | 'yaml' | 'text'

export function formatOf(file: string): Format {
  const ext = /\.([a-z0-9]+)$/i.exec(file)?.[1]?.toLowerCase()
  if (ext === 'properties') return 'properties'
  if (ext === 'toml') return 'toml'
  if (ext === 'json' || ext === 'json5') return 'json'
  return ext === 'yml' || ext === 'yaml' ? 'yaml' : 'text'
}

/** A value that can be changed, and where it is written in the file */
export interface Found extends ConfigEntry {
  start: number
  end: number
}

const SECRET = /pass(word|wd)?$|secret|token|api[-_.]?key|private[-_.]?key|webhook/i
type Raw = { path: string[]; value: string | number | boolean; start: number; end: number; notes: string[] }

/** Comments become the help text. Forge writes the limits of a value there too */
function entry({ path, value, start, end, notes }: Raw): Found {
  const lines = notes.map((n) => n.replace(/^[#/*;\s]+|[\s*]+$/g, '')).filter((n) => n && !/^[-=+|#.\s]*$/.test(n))
  const help: string[] = []
  let min: number | undefined
  let max: number | undefined
  let options: string[] | undefined
  for (const n of lines) {
    const range = /^Range:\s*(.+)$/i.exec(n)?.[1]
    if (range) {
      const both = /^(-?[\d.eE+]+)\s*~\s*(-?[\d.eE+]+)$/.exec(range)
      const one = /^([<>])\s*=?\s*(-?[\d.eE+]+)$/.exec(range)
      if (both) [min, max] = [Number(both[1]), Number(both[2])]
      else if (one) one[1] === '>' ? (min = Number(one[2])) : (max = Number(one[2]))
      continue
    }
    const allowed = /^Allowed Values:\s*(.+)$/i.exec(n)?.[1]
    if (allowed) options = allowed.split(',').map((o) => o.trim())
    else help.push(n)
  }
  const name = path.at(-1) ?? ''
  const secret = SECRET.test(name)
  const usable = options && typeof value === 'string' && options.includes(value) ? options : undefined
  return {
    id: JSON.stringify(path), section: path.slice(0, -1).join(' / '), key: name, label: null, start, end, secret,
    kind: typeof value === 'boolean' ? 'switch' : typeof value === 'number' ? 'number' : usable ? 'choice' : 'text',
    value: secret ? '' : value, help: help.join(' ').slice(0, 600) || null,
    ...(min !== undefined && { min }), ...(max !== undefined && { max }), ...(usable && { options: usable }),
  }
}

function scanProperties(text: string): Found[] {
  const out: Found[] = []
  const line = /^([ \t]*)([^#!\s][^=:\s]*(?:\\[:=][^=:\s]*)*)([ \t]*[=:][ \t]*|[ \t]+|(?=\r?$))(.*?)\r?$/gm
  for (const m of text.matchAll(line)) {
    const key = decodeProperty(m[2]!)
    const start = m.index + m[1]!.length + m[2]!.length + m[3]!.length
    const known = SERVER_SETTINGS[key]
    const raw = decodeProperty(m[4]!)
    const secret = SECRET.test(key)
    const kind = known?.kind ?? (raw === 'true' || raw === 'false' ? 'switch' : /^-?\d+$/.test(raw) && raw.length < 10 ? 'number' : 'text')
    out.push({
      id: JSON.stringify([key]), section: '', key, label: known?.label ?? null, help: known?.help ?? null, kind, secret, start, end: start + m[4]!.length,
      value: secret ? '' : kind === 'switch' ? raw === 'true' : kind === 'number' ? Number(raw) : raw,
      ...(known?.min !== undefined && { min: known.min }), ...(known?.max !== undefined && { max: known.max }), ...(known?.options && { options: known.options }),
    })
  }
  return out
}

/** Finds simple one-line values. Lists, dates and texts over many lines can be changed as text */
function scanToml(text: string): Found[] {
  const tree = parseToml(text) as Record<string, unknown>
  const out: Found[] = []
  let section: string[] = []
  let tables = false
  let notes: string[] = []
  let at = 0
  const names = (s: string) => [...s.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!)
  for (const full of text.split(/(?<=\n)/)) {
    const line = full.replace(/\r?\n$/, '')
    const from = at
    at += full.length
    if (/^\s*#/.test(line)) {
      notes.push(line.trim())
      continue
    }
    const head = /^\s*(\[\[?)\s*(.+?)\s*\]\]?\s*(#.*)?$/.exec(line)
    if (head && !/=/.test(line.replace(/"[^"]*"|'[^']*'/g, ''))) {
      tables = head[1] === '[['
      section = names(head[2]!)
      notes = []
      continue
    }
    const pair = /^(\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+))*)\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*'|true|false|[+-]?\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*(#.*)?$/.exec(line)
    if (pair && !tables) {
      const path = [...section, ...names(pair[2]!)]
      const value = path.reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), tree)
      const start = from + pair[1]!.length
      // Only offered when a real reader of the format sees the same thing, so a line inside a longer text is never taken
      const same = ['string', 'number', 'boolean'].includes(typeof value) && sameValue(parseToml(`x = ${pair[3]}`).x, value)
      if (same) out.push(entry({ path, value: value as string, start, end: start + pair[3]!.length, notes }))
    }
    if (line.trim()) notes = []
  }
  return out
}
const sameValue = (a: unknown, b: unknown) => a === b || String(a) === String(b)

/** Reads JSON, also with comments, loose commas and names without quotes, and remembers where each value is */
function scanJson(text: string): Found[] {
  const out: Found[] = []
  let at = 0
  let notes: string[] = []
  const fail = (): never => {
    throw new UserError(`Line ${text.slice(0, at).split('\n').length} cannot be read.`)
  }
  const space = () => {
    for (;;) {
      const s = /^[\s\uFEFF]+/.exec(text.slice(at, at + 1000))?.[0]
      if (s) at += s.length
      else if (text.startsWith('//', at)) {
        const end = text.indexOf('\n', at)
        notes.push(text.slice(at, end < 0 ? text.length : end))
        at = end < 0 ? text.length : end
      } else if (text.startsWith('/*', at)) {
        const end = text.indexOf('*/', at)
        if (end < 0) fail()
        notes.push(...text.slice(at, end).split('\n'))
        at = end + 2
      } else return
    }
  }
  const string = (): string => {
    const q = text[at]
    let s = ''
    for (at++; ; at++) {
      const c = text[at]
      if (c === undefined || c === '\n') fail()
      if (c === q) return at++, s
      if (c !== '\\') s += c
      else {
        const e = text[++at]!
        if (e === 'u') {
          const hex = text.slice(at + 1, at + 5)
          if (!/^[0-9a-f]{4}$/i.test(hex)) fail()
          s += String.fromCharCode(parseInt(hex, 16))
          at += 4
        } else if (e === '\r') at += text[at + 1] === '\n' ? 1 : 0
        else if (e !== '\n') s += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' } as Record<string, string>)[e] ?? e
      }
    }
  }
  const value = (path: string[] | null, before: string[], depth: number) => {
    if (depth > 200) fail()
    const start = at
    const c = text[at]
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']'
      at++
      for (;;) {
        notes = []
        space()
        if (text[at] === close) return void at++
        const mine = notes
        if (c === '[') value(null, mine, depth + 1)
        else {
          const name = text[at] === '"' || text[at] === "'" ? string() : (/^[\p{L}$_][\p{L}\p{N}$_-]*/u.exec(text.slice(at, at + 300))?.[0] ?? fail())
          if (text[at - 1] !== '"' && text[at - 1] !== "'") at += name.length
          space()
          if (text[at] !== ':') fail()
          at++
          space()
          value(path && [...path, name], mine, depth + 1)
        }
        space()
        if (text[at] === ',') at++
        else if (text[at] !== close) fail()
      }
    }
    if (c === '"' || c === "'") {
      const v = string()
      if (path) out.push(entry({ path, value: v, start, end: at, notes: before }))
      return
    }
    const word = /^[+-]?[\w.+-]+/.exec(text.slice(at, at + 100))?.[0] ?? fail()
    at += word.length
    if (word === 'true' || word === 'false') path && out.push(entry({ path, value: word === 'true', start, end: at, notes: before }))
    else if (word === 'null') return
    else if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(word)) path && out.push(entry({ path, value: Number(word), start, end: at, notes: before }))
    else if (!/^[+-]?(0x[0-9a-f]+|Infinity|NaN)$/i.test(word)) fail()
  }
  space()
  value([], [], 0)
  space()
  if (at < text.length) fail()
  return out
}

function scanYaml(text: string): Found[] {
  const doc = parseDocument(text, { keepSourceTokens: false })
  if (doc.errors.length) throw new UserError(doc.errors[0]!.message.split('\n')[0]!)
  const out: Found[] = []
  const walk = (map: YAMLMap, path: string[]) => {
    for (const [i, pair] of (map.items as Pair<Scalar, unknown>[]).entries()) {
      const key = String(isScalar(pair.key) ? pair.key.value : pair.key)
      const { value } = pair
      if (isMap(value)) walk(value, [...path, key])
      else if (isScalar(value) && !isSeq(value) && value.range && ['string', 'number', 'boolean'].includes(typeof value.value) && !value.anchor) {
        const [start, end] = value.range
        // Texts written over several lines stay in text mode
        if (text.slice(start, end).includes('\n') || value.type === 'BLOCK_LITERAL' || value.type === 'BLOCK_FOLDED') continue
        const before = (isScalar(pair.key) && pair.key.commentBefore) || (i === 0 && map.commentBefore) || ''
        out.push(entry({ path: [...path, key], value: value.value as string, start, end, notes: before.split('\n') }))
      }
    }
  }
  if (isMap(doc.contents)) walk(doc.contents, [])
  return out
}

/** Throws a UserError when the text is not valid for its format */
export function scan(format: Format, text: string): Found[] {
  try {
    if (format === 'properties') return scanProperties(text)
    if (format === 'toml') return scanToml(text)
    if (format === 'json') return scanJson(text)
    return format === 'yaml' ? scanYaml(text) : []
  } catch (e) {
    throw e instanceof UserError ? e : new UserError((e as Error).message.split('\n')[0]!)
  }
}

function write(format: Format, old: string, e: Found, value: string | number | boolean): string {
  if (e.kind === 'switch') return String(value === true)
  if (e.kind === 'number') {
    // A number with a point keeps one, or some mods read another type
    return format !== 'properties' && /[.eE]/.test(old) && Number.isInteger(value) ? `${value}.0` : String(value)
  }
  const v = String(value)
  if (format === 'properties') return encodeProperty(v)
  if (format === 'toml') return old.startsWith("'") && !/['\x00-\x1f]/.test(v) ? `'${v}'` : JSON.stringify(v)
  if (format === 'json') return old.startsWith("'") && !/['\\\x00-\x1f]/.test(v) ? `'${v}'` : JSON.stringify(v)
  if (old.startsWith("'") && !/[\x00-\x1f]/.test(v)) return `'${v.replaceAll("'", "''")}'`
  const plain = !old.startsWith('"') && v !== '' && !/[\x00-\x1f]| #|: |:$|^\s|\s$/.test(v)
  try {
    if (plain && parseYaml(v) === v) return v
  } catch {}
  return JSON.stringify(v)
}

export type Change = { id: string; value: string | number | boolean }

/** Changes only the given values. Everything else in the file stays letter for letter the same */
export function applyChanges(format: Format, text: string, changes: Change[]): string {
  const found = new Map(scan(format, text).map((e) => [e.id, e]))
  const edits = changes.map(({ id, value }) => {
    const e = found.get(id)
    if (!e) throw new UserError('That setting is no longer in the file. Reload the page.', 409)
    const name = e.label ?? e.key
    if (e.kind === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new UserError(`${name} must be a number.`)
      if (e.min !== undefined && value < e.min) throw new UserError(`${name} cannot be lower than ${e.min}.`)
      if (e.max !== undefined && value > e.max) throw new UserError(`${name} cannot be higher than ${e.max}.`)
    } else if (e.kind === 'switch' ? typeof value !== 'boolean' : typeof value !== 'string') throw new UserError(`${name} has a value that does not fit.`)
    if (e.options && !e.options.includes(String(value))) throw new UserError(`${name} must be one of: ${e.options.join(', ')}.`)
    return { e, value, put: write(format, text.slice(e.start, e.end), e, value) }
  })
  let next = text
  for (const { e, put } of edits.sort((a, b) => b.e.start - a.e.start)) next = next.slice(0, e.start) + put + next.slice(e.end)
  // Read it back, to be sure that each value arrived and nothing else moved
  const after = new Map(scan(format, next).map((e) => [e.id, e]))
  const ok = after.size === found.size && edits.every(({ e, value }) => e.secret || String(after.get(e.id)?.value) === String(value))
  if (!ok) throw new UserError('This value cannot be changed safely here. Change it in the text instead.')
  return next
}
