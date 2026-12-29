import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState, type FormEvent } from 'react'
import type { BackupInfo, ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { bytes, when } from './format.ts'
import { Button, Problem } from './ui.tsx'

const KINDS: Record<BackupInfo['kind'], string> = { user: 'Made by you', scheduled: 'Automatic', change: 'Made before a change', aside: 'Set aside by a restore' }
const holds = (b: BackupInfo) => (b.what === 'all' ? 'world, mods and settings' : 'world')

export function BackupsTab({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const key = ['backups', server.id]
  const data = useQuery({ queryKey: key, queryFn: () => api.backups(server.id) })
  const [name, setName] = useState('')
  const [asking, setAsking] = useState<{ id: string; do: 'restore' | 'remove' } | null>(null)
  const [note, setNote] = useState('')
  const off = server.status === 'stopped'
  const busy = !!server.job
  const refresh = () => client.invalidateQueries({ queryKey: key })
  // Automatic backups appear without a reload
  useEffect(() => void refresh(), [busy])

  const make = useMutation({ mutationFn: () => api.backUp(server.id, name), onSuccess: () => { setName(''); setNote('Backup made.') }, onSettled: refresh })
  const plan = useMutation({ mutationFn: (p: { every: number; keep: number }) => api.setBackupPlan(server.id, p), onSettled: refresh })
  const restore = useMutation({
    mutationFn: (r: { id: string; what: 'world' | 'all' }) => api.restore(server.id, r.id, r.what),
    onSuccess: () => setNote('Restored. What was there before is in the list too, so you can go back.'),
    onSettled: () => { setAsking(null); void refresh(); void client.invalidateQueries({ queryKey: ['mods', server.id] }) },
  })
  const remove = useMutation({ mutationFn: (id: string) => api.removeBackup(server.id, id), onSettled: () => { setAsking(null); void refresh() } })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setNote('')
    make.mutate()
  }
  const d = data.data
  const waiting = busy || restore.isPending || remove.isPending

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <label className="flex-[1_1_16rem] font-semibold">
          Save this point
          <input className="field" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Before the dragon fight" />
        </label>
        <Button type="submit" look="good" disabled={waiting || make.isPending || server.status === 'starting' || server.status === 'stopping'}>
          {make.isPending ? 'Backing up' : 'Back up now'}
        </Button>
      </form>
      {d && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-soft">
          <label className="flex items-center gap-3">
            Automatic, while the server is on
            <select className="min-h-11 border-2 border-edge bg-well px-3" value={d.every} onChange={(e) => plan.mutate({ every: Number(e.target.value), keep: d.keep })}>
              {[1, 2, 3, 6, 12, 24].map((h) => <option key={h} value={h}>{h === 1 ? 'every hour' : `every ${h} hours`}</option>)}
              <option value={0}>never</option>
            </select>
          </label>
          {d.every > 0 && (
            <label className="flex items-center gap-3">
              keep the latest
              <select className="min-h-11 border-2 border-edge bg-well px-3" value={d.keep} onChange={(e) => plan.mutate({ every: d.every, keep: Number(e.target.value) })}>
                {[...new Set([3, 5, 10, 20, 50, d.keep])].sort((a, b) => a - b).map((n) => <option key={n}>{n}</option>)}
              </select>
            </label>
          )}
        </div>
      )}
      <Problem>{make.error?.message ?? restore.error?.message ?? remove.error?.message ?? plan.error?.message ?? data.error?.message}</Problem>
      <p aria-live="polite" className="text-soft empty:hidden">{note}</p>
      {!off && <p className="text-play">Stop the server to restore a backup.</p>}
      {d?.list.length === 0 && <p className="text-dim">No backups yet. One is also made by itself before you change mods.</p>}
      {!!d?.list.length && (
        <section aria-label="Backups">
          <p className="pb-2 text-dim">{bytes(d.list.reduce((n, b) => n + b.size, 0))} in total, {bytes(d.freeBytes)} free on the server's drive</p>
          <ul>
            {d.list.map((b) => {
              const ask = asking?.id === b.id ? asking.do : null
              return (
                <li key={b.id} className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-raised py-3">
                  <span className="min-w-0 flex-[1_1_16rem] wrap-anywhere">
                    <span className="font-medium">{b.name}</span>
                    <span className="block text-[15px] text-dim">{when(b.made)}. {b.name !== KINDS[b.kind] && `${KINDS[b.kind]}. `}Holds the {holds(b)}, {bytes(b.size)}</span>
                    {b.note && <span className="block text-[15px] text-play">{b.note}</span>}
                    {!b.there && <span className="block text-[15px] text-bad-ink">Its files are gone from the disk</span>}
                    {ask === 'restore' && <span className="mt-1 block">This goes back to {when(b.made)}. Anything built since then is set aside, not deleted.</span>}
                    {ask === 'remove' && <span className="mt-1 block text-bad-ink">Delete this backup forever? This cannot be undone.</span>}
                  </span>
                  <span className="flex flex-wrap gap-2">
                    {ask ? (
                      <>
                        <Button onClick={() => setAsking(null)}>Cancel</Button>
                        {ask === 'remove' && <Button look="bad" disabled={waiting} onClick={() => remove.mutate(b.id)}>Delete {bytes(b.size)}</Button>}
                        {ask === 'restore' && b.what === 'all' && b.kind !== 'aside' && <Button look="play" disabled={waiting || !off} onClick={() => restore.mutate({ id: b.id, what: 'world' })}>World only</Button>}
                        {ask === 'restore' && <Button look="play" disabled={waiting || !off} onClick={() => restore.mutate({ id: b.id, what: b.what })}>{b.what === 'all' ? 'Everything' : 'Restore this'}</Button>}
                      </>
                    ) : (
                      <>
                        <Button aria-label={`Delete ${b.name}`} disabled={waiting} onClick={() => setAsking({ id: b.id, do: 'remove' })}>Delete</Button>
                        <Button aria-label={`Restore ${b.name}`} disabled={waiting || !off || !b.there} onClick={() => { setNote(''); setAsking({ id: b.id, do: 'restore' }) }}>Restore</Button>
                      </>
                    )}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </div>
  )
}
