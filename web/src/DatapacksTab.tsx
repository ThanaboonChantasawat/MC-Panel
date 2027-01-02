import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { MAX_MOD_BYTES, type DatapackInfo, type ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { DropBox } from './drop.tsx'
import { FindOnModrinth } from './Modrinth.tsx'
import { Button, matches, Problem, SearchBox } from './ui.tsx'

export function DatapacksTab({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const key = ['datapacks', server.id, server.status]
  const packs = useQuery({ queryKey: key, queryFn: () => api.datapacks(server.id) })
  const loose = useQuery({ queryKey: [...key, 'loose'], queryFn: () => api.looseDatapacks(server.id) })
  const [note, setNote] = useState('')
  const [search, setSearch] = useState('')
  const [asking, setAsking] = useState<{ file: string; do: 'off' | 'delete' } | null>(null)
  const on = server.status !== 'stopped'
  const busy = !!server.job || (on && server.status !== 'running')
  const refresh = () => client.invalidateQueries({ queryKey: ['datapacks', server.id] })
  const add = useMutation({
    mutationFn: async (files: File[]) => {
      const said: string[] = []
      for (const file of files) {
        setNote(`Sending ${file.name}`)
        try {
          if (file.size > MAX_MOD_BYTES) throw new Error('This file is too large.')
          const r = await api.addDatapack(server.id, file, (p) => setNote(p < 100 ? `Sending ${file.name}, ${p}%` : `Checking ${file.name}`))
          said.push(`${file.name}: ${r.text}`)
        } catch (e) {
          said.push(`${file.name}: ${(e as Error).message}`)
        }
      }
      setNote(said.join('\n'))
    },
    onSettled: refresh,
  })
  const flip = useMutation({
    mutationFn: (p: DatapackInfo) => api.setDatapack(server.id, p.file, !p.on),
    onSuccess: (r, p) => setNote(r.text && `${p.name}: ${r.text}`),
    onSettled: () => { setAsking(null); void refresh() },
  })
  const remove = useMutation({
    mutationFn: (p: DatapackInfo) => api.removeDatapack(server.id, p.file),
    onSuccess: (_, p) => setNote(`${p.name} was deleted.`),
    onSettled: () => { setAsking(null); void refresh() },
  })
  const order = useMutation({ mutationFn: (files: string[]) => api.orderDatapacks(server.id, files), onSettled: refresh })
  const bring = useMutation({
    mutationFn: () => api.addLooseDatapacks(server.id),
    onSuccess: (r) => setNote(`Added ${r.added.join(', ')}. Used the next time the server starts.`),
    onSettled: refresh,
  })
  const usable = (loose.data ?? []).filter((l) => !l.problem)
  const list = packs.data ?? []
  const active = list.filter((p) => p.on)
  const shift = (i: number, by: number) => {
    const files = active.map((p) => p.file)
    ;[files[i], files[i + by]] = [files[i + by]!, files[i]!]
    order.mutate([...files, ...list.filter((p) => !p.on).map((p) => p.file)])
  }
  const shown = list.filter((p) => matches(search, p.name, p.description))
  const working = busy || flip.isPending || order.isPending || add.isPending || bring.isPending || remove.isPending

  const row = (p: DatapackInfo, i: number) => (
    <li key={p.file} className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-raised py-3">
      {p.on && active.length > 1 && !search.trim() && (
        <span className="flex">
          <button type="button" aria-label={`Move ${p.name} up`} disabled={i === 0 || working} onClick={() => shift(i, -1)} className="min-h-11 min-w-11 bg-raised disabled:opacity-40">↑</button>
          <button type="button" aria-label={`Move ${p.name} down`} disabled={i === active.length - 1 || working} onClick={() => shift(i, 1)} className="min-h-11 min-w-11 bg-raised disabled:opacity-40">↓</button>
        </span>
      )}
      <span className="min-w-0 flex-[1_1_14rem] wrap-anywhere">
        <span className="font-medium">{p.name}</span>
        {p.description && <span className="block text-[15px] text-dim">{p.description}</span>}
        {p.world && <span className="block text-[15px] text-dim">Changes the land or adds worlds. Only new land is affected</span>}
        {p.fits === false && <span className="block text-[15px] text-play">Made for another Minecraft version</span>}
        {p.waits && <span className="block text-[15px] text-play">Used after a restart</span>}
      </span>
      {on && !p.waits && <span className="text-sm text-dim">{p.when === 'now' ? 'Applies now' : 'Needs restart'}</span>}
      <Button aria-label={`Delete ${p.name}`} disabled={working || on} onClick={() => { setNote(''); flip.reset(); remove.reset(); setAsking(asking?.file === p.file && asking.do === 'delete' ? null : { file: p.file, do: 'delete' }) }}>Delete</Button>
      <button
        type="button" role="switch" aria-checked={p.on} aria-label={p.name} disabled={working || (on && p.world)}
        onClick={() => { remove.reset(); if (p.on && p.world) setAsking({ file: p.file, do: 'off' }); else { setAsking(null); flip.mutate(p) } }}
        className={`min-h-11 w-18 shrink-0 font-semibold disabled:cursor-not-allowed disabled:opacity-60 ${p.on ? 'bg-good text-good-ink' : 'bg-raised'}`}
      >
        {p.on ? 'On' : 'Off'}
      </button>
      {asking?.file === p.file && asking.do === 'delete' && (
        <div role="group" aria-label={`Delete ${p.name}?`} className="flex w-full flex-wrap items-center gap-3 bg-side p-4">
          <div className="flex-[1_1_16rem]">
            <p>Delete {p.name} from this server? To get it back, add the .zip again.</p>
            {p.on && p.world && <p className="text-bad-ink">The world may not open correctly without it, and places it added can be lost.</p>}
          </div>
          <span className="flex flex-wrap gap-2">
            <Button disabled={working} onClick={() => setAsking(null)}>Cancel</Button>
            <Button look="bad" disabled={working || on} onClick={() => remove.mutate(p)}>{remove.isPending ? 'Deleting' : 'Delete file'}</Button>
          </span>
        </div>
      )}
      {asking?.file === p.file && asking.do === 'off' && (
        <div className="flex w-full flex-wrap items-center gap-3 bg-side p-4">
          <p className="flex-[1_1_16rem]">The world may not open correctly without {p.name}, and places it added can be lost. A backup is made first.</p>
          <Button onClick={() => setAsking(null)}>Keep it on</Button>
          <Button look="bad" disabled={working} onClick={() => flip.mutate(p)}>Turn it off</Button>
        </div>
      )}
    </li>
  )

  return (
    <div className="flex flex-col gap-6">
      <DropBox
        title={busy ? 'Wait until the server is fully on or off' : 'Drop datapacks as .zip here'} accept=".zip" many disabled={working}
        help="Players do not need to install these. Ones that change the land are best added before the first Play." onFiles={(f) => !working && add.mutate(f)}
      />
      <Problem>{packs.error?.message ?? flip.error?.message ?? remove.error?.message ?? order.error?.message ?? bring.error?.message ?? loose.error?.message}</Problem>
      <p aria-live="polite" className="whitespace-pre-line text-soft empty:hidden">{note}</p>
      {!!loose.data?.length && (
        <section aria-label="Datapacks outside the world" className="flex flex-col gap-3 bg-side p-4">
          <h2 className="font-semibold">Datapacks outside the world</h2>
          <p className="text-soft">These came with the server files, but the game only looks inside the world folder.</p>
          <ul>{loose.data.map((l) => <li key={`${l.from}/${l.file}`} className="wrap-anywhere py-1">{l.file}<span className="block text-[15px] text-dim">{l.problem ?? `In ${l.from}`}</span></li>)}</ul>
          {usable.length > 0 && (
            <div className="flex flex-wrap items-center gap-4">
              <Button look="play" disabled={working || on} onClick={() => bring.mutate()}>{bring.isPending ? (server.job?.text ?? 'Working') : `Add ${usable.length === 1 ? 'it' : `all ${usable.length}`} to the world`}</Button>
              {on && <p className="text-dim">Stop the server first.</p>}
            </div>
          )}
        </section>
      )}
      {packs.data && list.length === 0 && <p className="text-dim">No datapacks yet.</p>}
      {list.length > 0 && (
        <section aria-label="Datapacks">
          <SearchBox label="Search these datapacks" value={search} onChange={setSearch} />
          <p aria-live="polite" className="pt-3 pb-2 text-dim">{search.trim() && `${shown.length} found. `}{active.length} on, {list.length - active.length} off</p>
          {active.length > 1 && !search.trim() && <p className="pb-2 text-dim">When two packs change the same thing, the one higher up wins.</p>}
          {on && <p className="pb-2 text-dim">Stop the server to delete a datapack.</p>}
          <ul>{shown.map(row)}</ul>
        </section>
      )}
      <FindOnModrinth server={server} what="datapack" word="datapack" />
    </div>
  )
}
