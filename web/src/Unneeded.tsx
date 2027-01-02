import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { Button, Problem } from './ui.tsx'

const count = (n: number) => `${n} ${n === 1 ? 'mod' : 'mods'}`

/** Finds mods that only players need, and turns them off together. No file is removed */
export function UnneededMods({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [flipped, setFlipped] = useState<Set<string>>(new Set())
  const key = ['unneeded', server.id]
  const look = useQuery({ queryKey: key, queryFn: () => api.unneeded(server.id), enabled: open, staleTime: 60_000, retry: false })
  const change = useMutation({
    mutationFn: (m: { files: string[]; on: boolean }) => api.setMods(server.id, m.files, m.on),
    onSuccess: () => setFlipped(new Set()),
    onSettled: () => Promise.all([key, ['mods', server.id], ['friends', server.id]].map((queryKey) => client.invalidateQueries({ queryKey }))),
  })
  const off = server.status === 'stopped'
  const busy = change.isPending || !!server.job
  const d = look.data
  const isTicked = (m: { file: string; ticked: boolean }) => m.ticked !== flipped.has(m.file)
  const flip = (file: string) => setFlipped((now) => {
    const next = new Set(now)
    if (!next.delete(file)) next.add(file)
    return next
  })
  const picked = (d?.mods ?? []).filter(isTicked).map((m) => m.file)
  const done = change.data && change.variables

  return (
    <section className="flex flex-col gap-4 border-t border-raised pt-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 flex-[1_1_18rem]">
          <h2 className="text-lg font-semibold">Mods this server does not need</h2>
          <p className="text-soft">Finds mods made only for the players’ own game. Some of them stop a server from starting.</p>
        </div>
        {!open && <Button onClick={() => setOpen(true)}>Find them</Button>}
      </div>
      {open && look.isPending && <p aria-live="polite" className="text-dim">Reading every mod. This can take a minute with a big modpack</p>}
      <Problem>{change.error?.message ?? look.error?.message}</Problem>
      {done && (
        <div aria-live="polite" className="flex flex-wrap items-center gap-4 bg-side p-4">
          <p className="flex-1 text-good">{done.on ? `${count(change.data.files.length)} turned on again.` : `${count(change.data.files.length)} turned off. The files are still here.`}</p>
          {!done.on && <Button disabled={!off || busy} onClick={() => change.mutate({ files: change.data.files, on: true })}>Turn them on again</Button>}
        </div>
      )}
      {d && (
        <>
          {d.offline && <p className="text-play">Modrinth could not be reached, so only what the mods say about themselves was checked.</p>}
          {d.mods.length === 0 && <p className="text-dim">None found.</p>}
          {d.mods.length > 0 && (
            <>
              <ul className="max-h-96 overflow-y-auto">
                {d.mods.map((m) => (
                  <li key={m.file} className="border-b border-raised">
                    <label className="flex min-h-12 cursor-pointer items-center gap-4 py-2">
                      <input type="checkbox" className="size-5.5 shrink-0 accent-play" checked={isTicked(m)} onChange={() => flip(m.file)} />
                      <span className="min-w-0 wrap-anywhere"><span className="font-medium">{m.name}</span><span className="block text-[15px] text-dim">{m.why}</span></span>
                    </label>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center gap-4">
                <Button look="play" disabled={!off || busy || !picked.length} onClick={() => change.mutate({ files: picked, on: false })}>{change.isPending ? (server.job?.text ?? 'Working') : `Turn off ${count(picked.length)}`}</Button>
                <p className="text-dim">{off ? 'Players keep these in their own game.' : 'Stop the server to change mods.'}</p>
              </div>
            </>
          )}
          {d.kept.map((k) => <p key={k.name} className="text-[15px] text-dim">{k.name} stays on, because {k.by} needs it.</p>)}
          {d.unknown.length > 0 && (
            <details className="text-dim">
              <summary className="min-h-11 cursor-pointer py-2.5">Nothing is known about {count(d.unknown.length)}, so {d.unknown.length === 1 ? 'it was' : 'they were'} left alone</summary>
              <p className="wrap-anywhere text-[15px]">{d.unknown.join(', ')}</p>
            </details>
          )}
        </>
      )}
    </section>
  )
}
