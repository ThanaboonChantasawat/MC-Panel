import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { chunksIn, hasTwoSizes, ORDERS, outline, SHAPES, type Area, type Order, type Shape } from '../../shared/area.ts'
import type { Land, LandJob, LandRegion, ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { Button, Problem } from './ui.tsx'

const REGION = 512
interface Tile extends LandRegion {
  plain: HTMLCanvasElement
  image: HTMLImageElement | null
}

/** One color for each saved chunk, shown until the real colors are drawn */
function plainOf(saved: string): HTMLCanvasElement {
  const bits = atob(saved)
  const c = document.createElement('canvas')
  c.width = c.height = 32
  const g = c.getContext('2d')!
  g.fillStyle = '#3f8f86'
  for (let i = 0; i < 1024; i++) if (bits.charCodeAt(i >> 3) & (1 << (i & 7))) g.fillRect(i & 31, i >> 5, 1, 1)
  return c
}

/** Asks every few seconds for what changed, and keeps the rest */
function useLand(server: string, dim: string) {
  const [land, setLand] = useState<Land | null>(null)
  const [error, setError] = useState<string | null>(null)
  const tiles = useRef(new Map<string, Tile>())
  const [version, setVersion] = useState(0)
  const [kick, setKick] = useState(0)
  useEffect(() => {
    tiles.current = new Map()
    setVersion((v) => v + 1)
  }, [server, dim])
  useEffect(() => {
    let gone = false
    let timer = 0
    let since = 0
    const ask = async () => {
      try {
        const got = await api.land(server, dim, since)
        if (gone) return
        since = got.now
        for (const r of got.regions) {
          const key = `${r.x} ${r.z}`
          const old = tiles.current.get(key)
          const t: Tile = { ...r, plain: old?.saved === r.saved ? old.plain : plainOf(r.saved), image: old?.image ?? null }
          tiles.current.set(key, t)
          if (r.picture !== null && r.picture !== old?.picture) {
            const image = new Image()
            image.onload = () => {
              const now = tiles.current.get(key)
              if (gone || now?.picture !== r.picture) return
              now.image = image
              setVersion((v) => v + 1)
            }
            image.src = `/api/servers/${server}/land/picture?dim=${encodeURIComponent(dim)}&x=${r.x}&z=${r.z}&at=${r.picture}`
          }
        }
        if (got.regions.length) setVersion((v) => v + 1)
        setLand(got)
        setError(null)
      } catch (e) {
        if (!gone) setError((e as Error).message)
      }
      if (!gone) timer = window.setTimeout(ask, 3000)
    }
    void ask()
    return () => {
      gone = true
      clearTimeout(timer)
    }
  }, [server, dim, kick])
  return { land, error, tiles: tiles.current, version, again: () => setKick((k) => k + 1) }
}

function LandMap({ tiles, version, area, land, onPick }: { tiles: Map<string, Tile>; version: number; area: Area | null; land: Land | null; onPick?: (x: number, z: number) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  /** Middle of the view in blocks, and how many blocks one dot covers */
  const [view, setView] = useState({ x: 0, z: 0, per: 4 })
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [at, setAt] = useState<[number, number] | null>(null)
  const drag = useRef<{ x: number; y: number; moved: number } | null>(null)
  const placed = useRef('')
  const zoom = (by: number) => setView((v) => ({ ...v, per: Math.min(64, Math.max(0.5, v.per * by)) }))

  useEffect(() => {
    const watch = new ResizeObserver(([e]) => setSize({ w: Math.round(e!.contentRect.width), h: Math.round(e!.contentRect.height) }))
    watch.observe(box.current!)
    return () => watch.disconnect()
  }, [])
  useEffect(() => {
    if (!land || placed.current === land.dim) return
    placed.current = land.dim
    setView((v) => ({ ...v, x: land.spawn?.[0] ?? 0, z: land.spawn?.[1] ?? 0 }))
  }, [land])

  useEffect(() => {
    const c = canvas.current!
    const sharp = window.devicePixelRatio || 1
    c.width = size.w * sharp
    c.height = size.h * sharp
    const g = c.getContext('2d')!
    g.scale(sharp, sharp)
    g.imageSmoothingEnabled = view.per > 4
    const px = (x: number) => (x - view.x) / view.per + size.w / 2
    const py = (z: number) => (z - view.z) / view.per + size.h / 2
    for (const t of tiles.values()) {
      const [x, y, s] = [px(t.x * REGION), py(t.z * REGION), REGION / view.per]
      if (x + s < 0 || y + s < 0 || x > size.w || y > size.h) continue
      g.drawImage(t.plain, x, y, s, s)
      if (t.image) g.drawImage(t.image, x, y, s, s)
    }
    if (area) {
      g.strokeStyle = '#F7D774'
      g.lineWidth = 2
      g.setLineDash([8, 6])
      g.beginPath()
      for (const [x, z] of outline(area)) g.lineTo(px(x), py(z))
      g.closePath()
      g.stroke()
      g.setLineDash([])
    }
    const mark = (x: number, z: number, text: string, color: string) => {
      g.font = '600 14px "IBM Plex Sans", sans-serif'
      const w = g.measureText(text).width
      g.fillStyle = '#1B1D22'
      g.fillRect(px(x) - 7, py(z) - 7, 14, 14)
      g.fillRect(px(x) + 9, py(z) - 11, w + 12, 22)
      g.fillStyle = color
      g.fillRect(px(x) - 4, py(z) - 4, 8, 8)
      g.fillText(text, px(x) + 15, py(z) + 5)
    }
    if (land?.spawn) mark(land.spawn[0], land.spawn[1], 'World start', '#F7D774')
    for (const p of land?.players ?? []) mark(p.x, p.z, p.name, '#7FE0D4')
  }, [tiles, version, view, size, area?.x, area?.z, area?.radius, area?.radiusZ, area?.shape, land])

  return (
    <div className="flex flex-col gap-2">
      <div ref={box} className="relative h-[min(65vh,36rem)] bg-well">
        <canvas
          ref={canvas} role="img" aria-label="Map of the saved land. Drag to move it" className={`absolute inset-0 size-full touch-none ${onPick ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'}`}
          onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY, moved: 0 } }}
          onPointerUp={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            // A finger always moves a little
            if (onPick && drag.current && drag.current.moved < 8) onPick(Math.round(view.x + (e.clientX - r.left - size.w / 2) * view.per), Math.round(view.z + (e.clientY - r.top - size.h / 2) * view.per))
            drag.current = null
          }} onPointerCancel={() => (drag.current = null)}
          onPointerMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            setAt([Math.round(view.x + (e.clientX - r.left - size.w / 2) * view.per), Math.round(view.z + (e.clientY - r.top - size.h / 2) * view.per)])
            const d = drag.current
            if (!d) return
            setView((v) => ({ ...v, x: v.x - (e.clientX - d.x) * v.per, z: v.z - (e.clientY - d.y) * v.per }))
            drag.current = { x: e.clientX, y: e.clientY, moved: d.moved + Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) }
          }}
        />
        <div className="absolute top-3 right-3 flex flex-col gap-1">
          <button type="button" aria-label="Closer" onClick={() => zoom(0.5)} className="size-11 bg-raised text-2xl hover:bg-edge">+</button>
          <button type="button" aria-label="Further away" onClick={() => zoom(2)} className="size-11 bg-raised text-2xl hover:bg-edge">−</button>
        </div>
      </div>
      <p className="flex flex-wrap justify-between gap-x-6 text-dim"><span>Colored land is saved on disk and loads fast. Some chunks at the edges are only partly made.</span><span className="tabular-nums">{at ? `X ${at[0]}, Z ${at[1]}` : ''}{land && land.drawing > 0 ? `  Drawing ${land.drawing} parts` : ''}</span></p>
    </div>
  )
}

const STATES: Record<LandJob['state'], string> = { run: 'Making land', pause: 'Paused. Progress is kept', calm: 'Waiting while someone is playing', space: 'Paused, because the drive is nearly full', done: 'Done' }

const SHAPE_NAMES: Record<Shape, string> = { square: 'Square', circle: 'Circle', rectangle: 'Rectangle', ellipse: 'Oval', diamond: 'Diamond', triangle: 'Triangle', pentagon: 'Pentagon', hexagon: 'Hexagon', star: 'Star' }
const ORDER_NAMES: Record<Order, string> = { region: 'One map file at a time (normal)', concentric: 'From the middle out, in rings', spiral: 'From the middle out, in a spiral', loop: 'From the middle out, in loops' }
const blocks = (n: number) => `${n.toLocaleString('en-US')} blocks`
/** Stands for a place the owner chose. No player can have this name */
const POINT = '#'
const FAR = { min: 100, max: 20_000 }

/** A number that may be half typed. It only counts once it is a whole number within the limits */
function NumberField({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText((t) => (Number(t) === value && t.trim() ? t : String(value))), [value])
  const good = (t: string) => /^-?\d+$/.test(t) && Number(t) >= min && Number(t) <= max
  return (
    <label className="w-40 font-semibold">{label}
      <input
        className="field" inputMode="numeric" value={text} aria-invalid={!good(text)} onBlur={() => setText(String(value))}
        onChange={(e) => { setText(e.target.value); if (good(e.target.value)) onChange(Number(e.target.value)) }}
      />
    </label>
  )
}

export function MapTab({ server }: { server: ServerInfo }) {
  const [dim, setDim] = useState('minecraft:overworld')
  const { land, error, tiles, version, again } = useLand(server.id, dim)
  const [radius, setRadius] = useState(2000)
  const [radiusZ, setRadiusZ] = useState(1000)
  const [shape, setShape] = useState<Shape>('square')
  const [order, setOrder] = useState<Order>('region')
  /** A player's name, POINT, or nothing for the start of the world */
  const [around, setAround] = useState<string>('')
  const [point, setPoint] = useState<readonly [number, number]>([0, 0])
  const [calm, setCalm] = useState(true)
  const [off, setOff] = useState(false)
  const client = useQueryClient()
  const add = useMutation({ mutationFn: () => api.installFound(server.id, 'mod', 'chunky'), onSettled: () => { again(); void client.invalidateQueries({ queryKey: ['mods', server.id] }) } })
  const job = land?.job ?? null
  const going = job && job.state !== 'done'
  const player = land?.players.find((p) => p.name === around)
  const middle = around === POINT ? point : player ? [Math.round(player.x), Math.round(player.z)] as const : land?.spawn ?? ([0, 0] as const)
  const chosen: Area = { x: middle[0], z: middle[1], radius, radiusZ: hasTwoSizes(shape) ? radiusZ : radius, shape }
  const area = going ? (job.dim === dim ? job : null) : chosen
  const make = useMutation({
    mutationFn: (what: 'start' | 'pause' | 'resume' | 'cancel') => api.makeLand(server.id, what, what === 'start' ? { dim, ...chosen, order, calm, off } : undefined),
    onSettled: again,
  })
  const chunks = chunksIn(chosen)
  const on = server.status === 'running'
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-wrap gap-1">
        {(land?.dims ?? []).map((d) => <button key={d.id} type="button" aria-pressed={d.id === dim} onClick={() => setDim(d.id)} className="min-h-11 bg-side px-4 font-semibold text-dim aria-pressed:bg-raised aria-pressed:text-ink">{d.name}</button>)}
      </div>
      <Problem>{error}</Problem>
      <LandMap tiles={tiles} version={version} area={land?.chunky ? area : null} land={land} onPick={land?.chunky && !going && around === POINT ? (x, z) => setPoint([x, z]) : undefined} />
      <section className="flex flex-col gap-4 border-t border-raised pt-6">
        <h2 className="text-xl font-semibold">Make land ahead</h2>
        <p className="text-soft">New land is slow to load, because it has to be made first. Making it now means nobody waits for it later.</p>
        <Problem>{make.error?.message ?? add.error?.message}</Problem>
        {land?.chunky === null && <p>This needs the free mod Chunky, and a Vanilla server cannot load mods. A new Fabric server can, and it can use this world.</p>}
        {land?.chunky === false && (
          <div className="flex flex-wrap items-center gap-4 bg-side p-5">
            <p className="flex-[1_1_16rem]">{add.isPending ? (server.job?.text ?? 'Adding Chunky') : 'This needs Chunky, which is free. Friends do not need it.'}{server.status !== 'stopped' && ' Turn the server off to add it.'}</p>
            <Button look="play" disabled={server.status !== 'stopped' || !!server.job || add.isPending} onClick={() => add.mutate()}>Add Chunky</Button>
          </div>
        )}
        {land?.chunky && going && (
          <div className="flex flex-col gap-3 bg-side p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <p aria-live="polite"><strong className="font-head text-3xl">{job.percent}%</strong> <span className="ml-2">{STATES[job.state]}</span></p>
              <p className="text-soft">{job.state === 'run' && job.left ? `${job.left} left, ${job.rate} chunks a second` : `${SHAPE_NAMES[job.shape]}, ${blocks(job.radius)} out, ${land.dims.find((d) => d.id === job.dim)?.name ?? job.dim}`}</p>
            </div>
            <div className="h-3 bg-raised"><div className="h-3 bg-good" style={{ width: `${job.percent}%` }} /></div>
            {!on && <p className="text-dim">It goes on by itself when the server is on again{job.state === 'pause' && ', after you press Continue'}.</p>}
            <div className="flex flex-wrap gap-2">
              {job.state === 'pause' || job.state === 'space' ? <Button look="play" disabled={!on || make.isPending} onClick={() => make.mutate('resume')}>Continue</Button> : <Button disabled={make.isPending} onClick={() => make.mutate('pause')}>Pause</Button>}
              <Button disabled={make.isPending} onClick={() => make.mutate('cancel')}>Cancel</Button>
            </div>
          </div>
        )}
        {land?.chunky && !going && (
          <>
            {job?.state === 'done' && <p className="text-good">Done. The land up to {blocks(job.radius)} out is ready.</p>}
            <label className="flex flex-col gap-2">
              <span className="flex flex-wrap justify-between gap-3"><span className="font-semibold">{hasTwoSizes(shape) ? 'How far east and west' : 'How far out'}</span><span>{blocks(radius)}</span></span>
              <input type="range" className="h-11 accent-play" min={500} max={10000} step={250} value={Math.min(10000, Math.max(500, radius))} onChange={(e) => setRadius(Number(e.target.value))} />
              <span className="text-dim">About {chunks.toLocaleString('en-US')} chunks and up to {Math.max(1, Math.round((chunks * 12) / 1024 / 1024))} GB. Chunks you already have are skipped. The drive has {land.freeGb} GB free.</span>
            </label>
            <div className="flex flex-wrap items-end gap-4">
              <label className="w-64 font-semibold">Around
                <select className="field" value={around} onChange={(e) => { if (e.target.value === POINT) setPoint(middle); setAround(e.target.value) }}>
                  <option value="">{land.spawn ? 'The start of the world' : 'The middle, 0 and 0'}</option>
                  <option value={POINT}>A place I choose</option>
                  {land.players.map((p) => <option key={p.name}>{p.name}</option>)}
                </select>
              </label>
              {around === POINT && (
                <>
                  <NumberField label="X" value={point[0]} min={-29_000_000} max={29_000_000} onChange={(x) => setPoint([x, point[1]])} />
                  <NumberField label="Z" value={point[1]} min={-29_000_000} max={29_000_000} onChange={(z) => setPoint([point[0], z])} />
                  <p className="pb-3 text-dim">Or press a place on the map.</p>
                </>
              )}
            </div>
            <details>
              <summary className="min-h-11 cursor-pointer py-2.5 font-semibold">More choices</summary>
              <div className="flex flex-col gap-5 pt-3">
                <fieldset>
                  <legend className="pb-2 font-semibold">Shape</legend>
                  <div className="flex flex-wrap gap-1">
                    {SHAPES.map((s) => <button key={s} type="button" aria-pressed={shape === s} onClick={() => setShape(s)} className="min-h-11 bg-side px-4 font-semibold text-dim aria-pressed:bg-raised aria-pressed:text-ink">{SHAPE_NAMES[s]}</button>)}
                  </div>
                </fieldset>
                <div className="flex flex-wrap items-end gap-4">
                  <NumberField label={hasTwoSizes(shape) ? 'East and west' : 'Exact distance'} value={radius} {...FAR} onChange={setRadius} />
                  {hasTwoSizes(shape) && <NumberField label="North and south" value={radiusZ} {...FAR} onChange={setRadiusZ} />}
                  {land.border && <Button onClick={() => { const b = land.border!; setShape('square'); setRadius(b.radius); setPoint([b.x, b.z]); setAround(POINT) }}>Fill the world border</Button>}
                  <p className="pb-3 text-dim">In blocks from the middle, from {FAR.min} to {FAR.max.toLocaleString('en-US')}.</p>
                </div>
                <label className="max-w-sm font-semibold">Order
                  <select className="field" value={order} onChange={(e) => setOrder(e.target.value as Order)}>{ORDERS.map((o) => <option key={o} value={o}>{ORDER_NAMES[o]}</option>)}</select>
                  <span className="block pt-1 font-normal text-dim">From the middle out is useful when you want to play before it is done.</span>
                </label>
              </div>
            </details>
            <label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="size-6 accent-play" checked={calm} onChange={(e) => setCalm(e.target.checked)} />Pause while someone is playing</label>
            <label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="size-6 accent-play" checked={off} onChange={(e) => setOff(e.target.checked)} />Turn the server off when done</label>
            <div className="flex flex-wrap items-center gap-4">
              <Button look="play" disabled={!on || make.isPending} onClick={() => make.mutate('start')}>Start</Button>
              {!on && <span className="text-dim">Press Play first. The server makes the land itself.</span>}
            </div>
          </>
        )}
      </section>
    </div>
  )
}
