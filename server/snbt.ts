import type { Nbt, NbtMap } from './nbt.ts'

/** Reads the text form of Minecraft data, as the console prints it: {count: 5, Slot: 0b, id: "minecraft:stone"} */
export function readSnbt(text: string): Nbt {
  let at = 0
  const fail = (): never => {
    throw new Error(`Unexpected text at ${at}`)
  }
  const space = () => {
    while (/\s/.test(text[at] ?? '')) at++
  }
  const quoted = (): string => {
    const q = text[at++]
    let s = ''
    for (; ; at++) {
      const c = text[at]
      if (c === undefined) fail()
      if (c === q) return at++, s
      s += c === '\\' ? text[++at] : c
    }
  }
  const bare = (): string => {
    const m = /^[^\s,:;{}[\]"']+/.exec(text.slice(at, at + 400))?.[0] ?? fail()
    at += m.length
    return m
  }
  const value = (depth: number): Nbt => {
    if (depth > 200) fail()
    space()
    const c = text[at]
    if (c === '{') {
      const map: NbtMap = {}
      at++
      for (;;) {
        space()
        if (text[at] === '}') return at++, map
        const key = text[at] === '"' || text[at] === "'" ? quoted() : bare()
        space()
        if (text[at++] !== ':') fail()
        Object.defineProperty(map, key, { value: value(depth + 1), enumerable: true, configurable: true, writable: true })
        space()
        if (text[at] === ',') at++
        else if (text[at] !== '}') fail()
      }
    }
    if (c === '[') {
      const list: Nbt[] = []
      at++
      // [I; 1, 2] is a list of whole numbers
      if (/^[BIL];/.test(text.slice(at, at + 2))) at += 2
      for (;;) {
        space()
        if (text[at] === ']') return at++, list
        list.push(value(depth + 1))
        space()
        if (text[at] === ',') at++
        else if (text[at] !== ']') fail()
      }
    }
    if (c === '"' || c === "'") return quoted()
    const word = bare()
    if (word === 'true') return 1
    if (word === 'false') return 0
    const n = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[bslfdBSLFD]?$/.exec(word)
    return n ? Number(n[1]) : word
  }
  const v = value(0)
  space()
  if (at < text.length) fail()
  return v
}
