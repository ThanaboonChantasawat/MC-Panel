import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import type { ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { Button, Problem } from './ui.tsx'

const short = new Intl.NumberFormat('en', { notation: 'compact' })

/** Finds mods, plugins or datapacks for exactly this loader and version, and adds them with what they need */
export function FindOnModrinth({ server, what, word }: { server: ServerInfo; what: 'mod' | 'plugin' | 'datapack'; word: string }) {
  const client = useQueryClient()
  const [typed, setTyped] = useState('')
  const [asked, setAsked] = useState<{ q: string; offset: number } | null>(null)
  const [usable, setUsable] = useState(what === 'mod')
  const found = useQuery({ queryKey: ['find', server.id, what, asked, usable], queryFn: () => api.findMods(server.id, what, asked!.q, asked!.offset, usable), enabled: !!asked, placeholderData: keepPreviousData, staleTime: 60_000 })
  const add = useMutation({
    mutationFn: (m: { id: string; name: string }) => api.installFound(server.id, what, m.id),
    onSettled: () => Promise.all([client.invalidateQueries({ queryKey: [what === 'datapack' ? 'datapacks' : 'mods', server.id] }), client.invalidateQueries({ queryKey: ['find', server.id, what] }), client.invalidateQueries({ queryKey: ['friends', server.id] })]),
  })
  const off = server.status === 'stopped'
  const can = (what === 'datapack' || off) && !server.job && !add.isPending
  const search = (e: FormEvent) => {
    e.preventDefault()
    setAsked({ q: typed.trim(), offset: 0 })
  }
  const d = found.data
  return (
    <section className="flex flex-col gap-4 border-t border-raised pt-6">
      <h2 className="text-lg font-semibold">Find {word}s on Modrinth</h2>
      <form onSubmit={search} className="flex flex-wrap gap-3">
        <input type="search" aria-label={`Search ${word}s`} className="field mt-0 min-w-0 flex-[1_1_14rem]" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Leave empty for the most popular" />
        <Button type="submit" disabled={found.isFetching}>{found.isFetching ? 'Searching' : 'Search'}</Button>
      </form>
      {what === 'mod' && (
        <label className="flex min-h-11 cursor-pointer items-center gap-4 self-start">
          <input type="checkbox" className="size-5.5 shrink-0 accent-play" checked={usable} onChange={(e) => { setUsable(e.target.checked); setAsked((now) => now && { ...now, offset: 0 }) }} />
          Hide mods only for the players’ own game
        </label>
      )}
      <Problem>{found.error?.message ?? add.error?.message}</Problem>
      <p aria-live="polite" className="text-soft empty:hidden">{add.isPending ? (server.job?.text ?? `Adding ${add.variables.name}`) : add.data?.text}</p>
      {d && asked && (
        <>
          {d.hits.length === 0 && <p className="text-dim">Nothing found for Minecraft {server.version}.</p>}
          <ul>
            {d.hits.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-raised py-3">
                <span className="min-w-0 flex-[1_1_16rem] wrap-anywhere">
                  <a href={`https://modrinth.com/project/${m.slug}`} target="_blank" rel="noreferrer" className="font-medium underline">{m.name}</a>{' '}
                  <span className="text-sm text-dim">{short.format(m.downloads)} downloads</span>
                  <span className="block text-[15px] text-dim">{m.description}</span>
                  {!m.onServer && <span className="block text-[15px] text-play">Only for the players’ own game</span>}
                </span>
                {m.installed ? <span className="text-good">Added</span> : <Button aria-label={`Add ${m.name}`} disabled={!can || !m.onServer} onClick={() => add.mutate(m)}>Add</Button>}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-3">
            {asked.offset > 0 && <Button onClick={() => setAsked({ ...asked, offset: asked.offset - 20 })}>Previous</Button>}
            {asked.offset + 20 < d.total && <Button onClick={() => setAsked({ ...asked, offset: asked.offset + 20 })}>More</Button>}
            {!off && what !== 'datapack' && <p className="text-dim">Stop the server to add {word}s.</p>}
          </div>
        </>
      )}
    </section>
  )
}

/** The starter set, for a server that was made without it */
export function Suggested({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const list = useQuery({
    // Under the key of the mods, so it is asked again when they change
    queryKey: ['mods', server.id, 'suggested'], queryFn: () => api.suggested(server.id), staleTime: 600_000, retry: false,
  })
  const add = useMutation({
    mutationFn: (slug: string) => api.installFound(server.id, 'mod', slug),
    onSettled: () => Promise.all([client.invalidateQueries({ queryKey: ['mods', server.id] }), client.invalidateQueries({ queryKey: ['friends', server.id] })]),
  })
  const missing = list.data ?? []
  if (!missing.length) return null
  return (
    <section className="flex flex-col gap-3 border-t border-raised pt-6">
      <h2 className="text-lg font-semibold">Good to have</h2>
      <Problem>{add.error?.message}</Problem>
      <p aria-live="polite" className="text-soft empty:hidden">{add.isPending ? server.job?.text : add.data?.text}</p>
      <ul>
        {missing.map((s) => (
          <li key={s.slug} className="flex items-center gap-5 border-b border-raised py-2">
            <span className="min-w-0 flex-1"><span className="font-medium">{s.name}</span><span className="block text-[15px] text-dim">{s.why}</span></span>
            <Button aria-label={`Add ${s.name}`} disabled={server.status !== 'stopped' || !!server.job || add.isPending} onClick={() => add.mutate(s.slug)}>Add</Button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Packs the mods friends must have into one zip */
export function ForFriends({ server }: { server: ServerInfo }) {
  const [open, setOpen] = useState(false)
  const [flipped, setFlipped] = useState<Set<string>>(new Set())
  const list = useQuery({ queryKey: ['friends', server.id], queryFn: () => api.friendMods(server.id), enabled: open, staleTime: 60_000 })
  const isIn = (m: { file: string; include: boolean }) => m.include !== flipped.has(m.file)
  const flip = (file: string) => setFlipped((now) => {
    const next = new Set(now)
    if (!next.delete(file)) next.add(file)
    return next
  })
  const leave = (list.data ?? []).filter((m) => !isIn(m))
  const count = (list.data?.length ?? 0) - leave.length
  return (
    <section className="flex flex-col gap-4 border-t border-raised pt-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">Zip for friends</h2>
          <p className="text-soft">The mods friends need in their own game, with steps to install them.</p>
        </div>
        {!open && <Button onClick={() => setOpen(true)}>Pick the mods</Button>}
      </div>
      {open && list.isPending && <p className="text-dim">Checking which mods friends need</p>}
      <Problem>{list.error?.message}</Problem>
      {list.data?.length === 0 && <p className="text-dim">There are no mods that are on. Friends join with the normal game.</p>}
      {!!list.data?.length && (
        <>
          <ul className="max-h-96 overflow-y-auto">
            {list.data.map((m) => (
              <li key={m.file} className="border-b border-raised">
                <label className="flex min-h-12 cursor-pointer items-center gap-4 py-2">
                  <input type="checkbox" className="size-5.5 shrink-0 accent-play" checked={isIn(m)} onChange={() => flip(m.file)} />
                  <span className="min-w-0 wrap-anywhere"><span className="font-medium">{m.name}</span><span className="block text-[15px] text-dim">{m.why}</span></span>
                </label>
              </li>
            ))}
          </ul>
          {count > 0 ? (
            <a href={`/api/servers/${server.id}/friends.zip?${leave.map((m) => `leave=${encodeURIComponent(m.file)}`).join('&')}`} download className="flex min-h-12 items-center self-start bg-play px-6 font-semibold text-page">Download {count} {count === 1 ? 'mod' : 'mods'}</a>
          ) : <p className="text-dim">Tick at least one mod.</p>}
        </>
      )}
    </section>
  )
}
