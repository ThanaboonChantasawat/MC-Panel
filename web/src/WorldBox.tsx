import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { ServerInfo, WorldUpload } from '../../shared/types.ts'
import { api } from './api.ts'
import { DropBox } from './drop.tsx'
import { BlockBar, Button, Problem } from './ui.tsx'

/** Brings in a single-player or Essential world */
export function WorldBox({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const [sent, setSent] = useState(0)
  const off = server.status === 'stopped' && !server.job
  const send = useMutation({
    mutationFn: async (files: File[]): Promise<WorldUpload> => {
      if (files.length !== 1 || !/\.zip$/i.test(files[0]!.name)) throw new Error('Drop one world, packed as a .zip. In Windows: right-click the world folder, Compress to, ZIP file.')
      setSent(0)
      return api.sendWorld(server.id, files[0]!, setSent)
    },
  })
  const use = useMutation({
    mutationFn: () => api.useWorld(server.id, send.data!.id),
    onSuccess: () => { send.reset(); void client.invalidateQueries({ queryKey: ['backups', server.id] }) },
  })
  const w = send.data
  const take = (files: File[]) => {
    use.reset()
    send.mutate(files)
  }
  return (
    <section className="flex max-w-3xl flex-col gap-4 border-t border-raised pt-7">
      <h2 className="text-lg font-semibold">Play a world you already have</h2>
      {send.isPending ? (
        <div className="flex flex-col gap-2">
          <p aria-live="polite" className="text-soft">{sent < 100 ? `Sending the world, ${sent}%` : 'Looking at the world'}</p>
          <BlockBar value={sent} label="Sending the world" />
        </div>
      ) : w ? (
        <div className="flex flex-col gap-3 bg-side p-5">
          <p className="text-lg font-medium wrap-anywhere">{w.name}{w.version && <span className="text-dim">, Minecraft {w.version}</span>}</p>
          {w.older && <p className="text-play">It will be converted to Minecraft {server.version}. The copy here can then not go back to {w.version}. Your original stays as it is.</p>}
          {w.missing.length > 0 && (
            <p className="text-bad-ink">
              It was made with {w.missing.length} {w.missing.length === 1 ? 'mod' : 'mods'} this server does not have: {w.missing.slice(0, 25).join(', ')}{w.missing.length > 25 && ` and ${w.missing.length - 25} more`}.
              Add them under Mods first, or their blocks and items disappear. Ones that only change your own game are fine to leave out.
            </p>
          )}
          {w.replaces && <p className="text-soft">The world that is here now is set aside. You can put it back under Backups.</p>}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => send.reset()}>Cancel</Button>
            <Button look="play" disabled={!off || use.isPending} onClick={() => use.mutate()}>{w.missing.length ? 'Use it anyway' : 'Use this world'}</Button>
          </div>
        </div>
      ) : (
        <DropBox
          title={off ? 'Drop a world as a .zip here' : 'Stop the server to change the world'} help="From single player, Essential or another server. Pack the folder that holds level.dat."
          accept=".zip" disabled={!off} onFiles={(f) => off && take(f)}
        />
      )}
      <Problem>{send.error?.message ?? use.error?.message}</Problem>
      {use.isSuccess && !w && <p aria-live="polite" className="text-good">The world is in place. Press Play to open it.</p>}
    </section>
  )
}
