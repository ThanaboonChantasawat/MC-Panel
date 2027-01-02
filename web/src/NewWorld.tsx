import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { hasPlugins, type ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { Button, Problem } from './ui.tsx'

/** Starts over with a new world in the same server */
export function NewWorld({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const [asking, setAsking] = useState(false)
  const [seed, setSeed] = useState('')
  const [packs, setPacks] = useState(true)
  const off = server.status === 'stopped' && !server.job
  const make = useMutation({
    mutationFn: () => api.newWorld(server.id, seed, packs),
    onSuccess: () => { setAsking(false); setSeed('') },
    onSettled: () => { for (const k of ['backups', 'datapacks', 'configs']) void client.invalidateQueries({ queryKey: [k, server.id] }) },
  })
  return (
    <section className="flex max-w-3xl flex-col gap-4 border-t border-raised pt-7">
      <div className="flex flex-wrap items-center gap-x-8 gap-y-4">
        <div className="flex-[1_1_20rem]">
          <h2 className="text-lg font-semibold">Start over with a new world</h2>
          <p className="text-dim">{off || make.isPending ? 'Same server, mods and settings. Only the world is new.' : 'Stop the server first.'}</p>
        </div>
        {!asking && <Button disabled={!off} onClick={() => { make.reset(); setAsking(true) }}>New world</Button>}
      </div>
      {asking && (
        <div role="group" aria-label="New world" className="flex flex-col gap-4 bg-side p-5">
          <p>Everything built, and every player’s items, place and progress, starts from nothing. The invite list and operators stay.{hasPlugins(server.type) && ' Plugins keep what they remember themselves, such as homes.'}</p>
          <p className="text-soft">The old world is set aside, not deleted. Put it back, or delete it to free space, under Backups.</p>
          <label className="font-semibold">
            World seed, optional
            {/* This sits inside the settings form, which Enter would save */}
            <input className="field max-w-md" maxLength={100} value={seed} placeholder="Random" onChange={(e) => setSeed(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} />
          </label>
          <label className="flex min-h-11 cursor-pointer items-center gap-4">
            <input type="checkbox" className="size-5.5 shrink-0 accent-play" checked={packs} onChange={(e) => setPacks(e.target.checked)} />
            <span>Use the same datapacks in the new world</span>
          </label>
          <div className="flex flex-wrap gap-2">
            <Button disabled={make.isPending} onClick={() => setAsking(false)}>Keep this world</Button>
            <Button look="bad" disabled={!off || make.isPending} onClick={() => make.mutate()}>{make.isPending ? 'Setting it aside' : 'Set aside and start over'}</Button>
          </div>
        </div>
      )}
      <Problem>{make.error?.message}</Problem>
      {make.isSuccess && !asking && <p aria-live="polite" className="text-good">Done. Press Play to make the new world.</p>}
    </section>
  )
}
