import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { TYPE_NAMES } from './ServerPage.tsx'
import { Button, Problem } from './ui.tsx'

/** Copies this server, or keeps it as a template */
export function CopyBox({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const [name, setName] = useState(`${server.name} copy`.slice(0, 60))
  const [world, setWorld] = useState(true)
  const copy = useMutation({ mutationFn: (as: 'server' | 'template') => api.copy(server.id, name, as === 'server' && world, as), onSuccess: () => client.invalidateQueries({ queryKey: ['templates'] }) })
  const off = server.status === 'stopped' && !server.job
  return (
    <section className="flex flex-col gap-4 border-t border-raised pt-6">
      <div><h2 className="text-lg font-semibold">Copy this server</h2><p className="text-soft">A template keeps the mods and settings without the world, ready for new servers.</p></div>
      <label className="max-w-md font-semibold">Name of the copy<input className="field" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="size-5.5 accent-play" checked={world} onChange={(e) => setWorld(e.target.checked)} />Copy the world too</label>
      <Problem>{copy.error?.message}</Problem>
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={!off || !name.trim() || copy.isPending} onClick={() => copy.mutate('server')}>Make a copy</Button>
        <Button disabled={!off || !name.trim() || copy.isPending} onClick={() => copy.mutate('template')}>Save as template</Button>
        <p aria-live="polite" className="text-soft">{!off && !copy.isPending ? 'Turn the server off first.' : copy.isSuccess ? (copy.variables === 'template' ? 'Saved. Find it under New server.' : 'It is in the list of servers.') : ''}</p>
      </div>
    </section>
  )
}

/** Shown on the New server page when there are any */
export function Templates({ onMade }: { onMade: (id: string) => void }) {
  const client = useQueryClient()
  const list = useQuery({ queryKey: ['templates'], queryFn: api.templates }).data
  const [name, setName] = useState('')
  const refresh = () => client.invalidateQueries({ queryKey: ['templates'] })
  const make = useMutation({ mutationFn: (id: string) => api.copy(id, name, false), onSuccess: (r) => r.id && onMade(r.id) })
  const drop = useMutation({ mutationFn: api.dropTemplate, onSettled: refresh })
  if (!list?.length) return null
  return (
    <section className="flex flex-col gap-4 bg-side p-6">
      <h2 className="text-xl font-semibold">Start from a template</h2>
      <label className="max-w-md font-semibold">Name of the new server<input className="field" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <Problem>{make.error?.message ?? drop.error?.message}</Problem>
      <ul>
        {list.map((t) => (
          <li key={t.id} className="flex flex-wrap items-center gap-3 border-b border-raised py-3 last:border-0">
            <span className="flex-[1_1_12rem]"><span className="font-medium wrap-anywhere">{t.name}</span><span className="block text-sm text-dim">{TYPE_NAMES[t.type]} {t.version}</span></span>
            <Button look="play" disabled={!name.trim() || make.isPending} onClick={() => make.mutate(t.id)}>Use it</Button>
            <Button aria-label={`Move the template ${t.name} to Trash`} disabled={drop.isPending} onClick={() => drop.mutate(t.id)}>To Trash</Button>
          </li>
        ))}
      </ul>
    </section>
  )
}
