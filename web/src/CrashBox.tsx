import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { when } from './format.ts'
import { Button, Problem } from './ui.tsx'

/** Says what went wrong, and offers what can be done about it */
export function CrashBox({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const [sure, setSure] = useState(false)
  const data = useQuery({ queryKey: ['crash', server.id, server.problem], queryFn: () => api.crash(server.id), staleTime: Infinity })
  const act = useMutation({
    mutationFn: async (work: () => Promise<unknown>) => {
      await work()
      await api.act(server.id, 'start')
    },
    onSettled: () => { setSure(false); void client.invalidateQueries({ queryKey: ['mods', server.id] }); void client.invalidateQueries({ queryKey: ['crash', server.id] }) },
  })
  const c = data.data?.crash
  if (!c) return <Problem>{server.problem}</Problem>
  const busy = act.isPending || !!server.job
  const add = c.missing.filter((m) => m.project)
  return (
    <section aria-label="What went wrong" className="flex flex-col gap-4 border-l-4 border-bad bg-side p-5">
      <p role="alert" className="wrap-anywhere">{c.problem}</p>
      {c.detail && <p className="text-soft wrap-anywhere">{c.detail}</p>}
      {c.suspects.length > 0 && <p>{c.suspects[0]!.sure ? 'The log names' : 'Its code was running when it broke, so it may be'} <strong>{c.suspects.map((s) => s.name).join(', ')}</strong>.</p>}
      <Problem>{act.error?.message}</Problem>
      {act.isPending && server.job && <p aria-live="polite" className="text-soft">{server.job.text}</p>}
      <div className="flex flex-wrap gap-2">
        {add.length > 0 && <Button look="play" disabled={busy} onClick={() => act.mutate(async () => { for (const m of add) await api.installFound(server.id, 'mod', m.project!).catch((e: Error) => { if (!/already here/.test(e.message)) throw e }) })}>Add {add.map((m) => m.name).join(', ')} and try again</Button>}
        {c.memory && <Button look="play" disabled={busy} onClick={() => act.mutate(() => api.update(server.id, { maxRam: c.memory!, minRam: Math.min(server.minRam, c.memory!) }))}>Use {c.memory} GB and try again</Button>}
        {c.suspects.map((s) => <Button key={s.file} disabled={busy} onClick={() => act.mutate(() => api.setMod(server.id, false, s.file, false))}>Turn off {s.name} and try again</Button>)}
      </div>
      {c.undo && (
        <div className="flex flex-wrap items-center gap-4 border-t border-raised pt-4">
          <p className="flex-[1_1_18rem] text-soft">{sure ? 'Put the world, mods and settings back to how they were then? What is there now is set aside, not deleted.' : `A backup was made just before the last change, ${when(c.undo.made)}.`}</p>
          {sure && <Button onClick={() => setSure(false)}>Cancel</Button>}
          <Button look={sure ? 'play' : 'plain'} disabled={busy} onClick={() => (sure ? act.mutate(() => api.restore(server.id, c.undo!.id, 'all')) : setSure(true))}>{sure ? 'Yes, go back' : 'Undo the last change'}</Button>
        </div>
      )}
      <details>
        <summary className="min-h-11 cursor-pointer py-2 text-soft">What the log says</summary>
        <pre className="max-h-80 overflow-auto bg-well p-4 font-mono text-sm whitespace-pre-wrap wrap-anywhere">{c.log.join('\n')}</pre>
        {c.report && <p className="mt-2 text-dim wrap-anywhere">The full report is in crash-reports\{c.report}</p>}
      </details>
    </section>
  )
}

/** Shown when the server is on again, or after the panel was closed, so a crash in the night does not go unnoticed */
export function PastCrashBox({ server }: { server: ServerInfo }) {
  const data = useQuery({ queryKey: ['crashed', server.id, server.crashed], queryFn: () => api.pastCrash(server.id), staleTime: Infinity })
  const seen = useMutation({ mutationFn: () => api.seenCrash(server.id) })
  const c = data.data?.past?.crash
  return (
    <section aria-label="Last crash" className="flex flex-col gap-3 border-l-4 border-bad bg-side p-5">
      <div className="flex flex-wrap items-center gap-4">
        <p className="flex-[1_1_18rem]">It crashed {when(server.crashed!)}{server.status === 'stopped' ? '.' : ', and is on again.'}</p>
        <Button disabled={seen.isPending} onClick={() => seen.mutate()}>OK</Button>
      </div>
      {c && <p className="text-soft wrap-anywhere">{c.problem} {c.suspects.length > 0 && `It may be ${c.suspects.map((s) => s.name).join(', ')}.`}</p>}
      {c && (
        <details>
          <summary className="min-h-11 cursor-pointer py-2 text-soft">What the log said</summary>
          <pre className="max-h-80 overflow-auto bg-well p-4 font-mono text-sm whitespace-pre-wrap wrap-anywhere">{c.log.join('\n')}</pre>
        </details>
      )}
      <Problem>{seen.error?.message}</Problem>
    </section>
  )
}
