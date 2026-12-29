import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import type { Check, ServerInfo, Slow } from '../../shared/types.ts'
import { api } from './api.ts'
import { bytes, when } from './format.ts'
import { Button, Problem } from './ui.tsx'

const TONE = { good: 'text-good', warn: 'text-play', bad: 'text-bad-ink' }
const WORD = { good: 'Good', warn: 'Could be better', bad: 'Problem' }

function Settings({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const key = ['tools', server.id]
  const info = useQuery({ queryKey: key, queryFn: () => api.tools(server.id) })
  const [picked, setPicked] = useState('home')
  const [skip, setSkip] = useState<Set<string>>(new Set())
  const refresh = () => { setSkip(new Set()); void client.invalidateQueries({ queryKey: key }) }
  const plan = info.data?.presets.find((p) => p.id === picked)
  const keys = (plan?.rows ?? []).filter((r) => !r.same && !skip.has(r.key)).map((r) => r.key)
  const apply = useMutation({ mutationFn: () => api.tool(server.id, 'apply', picked, keys), onSettled: refresh })
  const undo = useMutation({ mutationFn: () => api.tool(server.id, 'undo'), onSuccess: () => apply.reset(), onSettled: refresh })
  const off = server.status === 'stopped' && !server.job
  return (
    <section className="flex flex-col gap-5">
      <div><h2 className="text-xl font-semibold">Best settings</h2><p className="text-soft">Good starting points for this server and this computer. How will you play?</p></div>
      <Problem>{info.error?.message ?? apply.error?.message ?? undo.error?.message}</Problem>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(12rem,100%),1fr))] gap-2">
        {info.data?.presets.map((p) => (
          <button key={p.id} type="button" aria-pressed={p.id === picked} onClick={() => { setPicked(p.id); setSkip(new Set()); apply.reset() }} className="min-h-20 bg-raised px-4 py-3 text-left aria-pressed:bg-play aria-pressed:text-page">
            <span className="block font-head text-xl font-bold">{p.name}</span><span className="block text-[15px]">{p.why}</span>
          </button>
        ))}
      </div>
      {plan && (
        <ul>
          {plan.rows.map((r) => (
            <li key={r.key}>
              <label className={`flex min-h-14 items-center gap-4 border-b border-raised py-2 ${r.same ? '' : 'cursor-pointer'}`}>
                <input type="checkbox" className="size-5.5 shrink-0 accent-play" disabled={r.same} checked={!r.same && !skip.has(r.key)} onChange={() => setSkip((now) => { const next = new Set(now); if (!next.delete(r.key)) next.add(r.key); return next })} />
                <span className="min-w-0 flex-1"><span className="font-medium">{r.name}</span><span className="block text-[15px] text-dim">{r.why}</span></span>
                <span className="shrink-0 text-right">{r.same ? <span className="text-dim">Already {r.to}</span> : <><span className="text-dim">{r.from} to </span><strong className="text-play">{r.to}</strong></>}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-4">
        <Button look="play" disabled={!keys.length || !off || apply.isPending} onClick={() => apply.mutate()}>{apply.isPending ? (server.job?.text ?? 'Applying') : keys.length ? `Apply ${keys.length} ${keys.length === 1 ? 'change' : 'changes'}` : 'Up to date'}</Button>
        {info.data?.undo && <Button disabled={!off || undo.isPending} onClick={() => undo.mutate()}>Undo "{info.data.undo.name}"</Button>}
        <p aria-live="polite" className="flex-[1_1_14rem] text-soft">{!off ? 'Turn the server off to change these.' : apply.data ? `${apply.data.text} Start the server, then use "Find what's slow" to see if it helped.` : 'A backup is made first, and everything can be undone at once.'}</p>
      </div>
    </section>
  )
}

const Tool = ({ title, about, action, children }: { title: string; about: string; action: ReactNode; children?: ReactNode }) => (
  <section className="flex flex-col gap-4 border-t border-raised pt-6">
    <div className="flex flex-wrap items-center gap-x-8 gap-y-3"><div className="flex-[1_1_18rem]"><h2 className="text-lg font-semibold">{title}</h2><p className="text-soft">{about}</p></div>{action}</div>
    {children}
  </section>
)

function SlowResult({ now, before }: { now: Slow; before: Slow | null }) {
  const compare = (a: number | null, b: number | null | undefined, unit: string) => (a === null ? 'Unknown' : <>{a}{unit}{b !== null && b !== undefined && b !== a && <span className="text-dim"> (was {b}{unit})</span>}</>)
  return (
    <div className="flex flex-col gap-4 bg-side p-5">
      <p className="text-dim">{when(now.at)}{before && `, compared with ${when(before.at)}`}</p>
      <ul className="flex flex-col gap-1">{now.advice.map((a) => <li key={a.text} className={a.bad ? 'text-play' : 'text-good'}>{a.text}</li>)}</ul>
      <dl className="flex flex-wrap gap-x-10 gap-y-3">
        <div><dt className="text-sm text-dim">Speed</dt><dd>{compare(now.tps, before?.tps, ' TPS')}</dd></div>
        <div><dt className="text-sm text-dim">Main thread at work</dt><dd>{compare(now.busy, before?.busy, '%')}</dd></div>
        <div><dt className="text-sm text-dim">Memory in use</dt><dd>{compare(now.memory, before?.memory, '%')}</dd></div>
        <div><dt className="text-sm text-dim">Whole processor</dt><dd>{compare(now.cpu, before?.cpu, '%')}</dd></div>
        <div><dt className="text-sm text-dim">View distance</dt><dd>{compare(now.view, before?.view, '')}</dd></div>
      </dl>
      {now.mods.length > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="font-semibold">Who does the work</h3>
          {now.mods.map((m) => <div key={m.name} className="grid grid-cols-[minmax(0,12rem)_1fr_3rem] items-center gap-3"><span className="truncate">{m.name}</span><span className="h-3 bg-raised"><span className="block h-3 bg-good" style={{ width: `${m.percent}%` }} /></span><span className="text-right">{m.percent}%</span></div>)}
        </div>
      )}
    </div>
  )
}

function FindSlow({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const info = useQuery({ queryKey: ['tools', server.id], queryFn: () => api.tools(server.id), refetchInterval: (q) => (q.state.data?.slow.running ? 3000 : false) })
  const run = useMutation({ mutationFn: () => api.tool(server.id, 'slow'), onSuccess: () => client.invalidateQueries({ queryKey: ['tools', server.id] }) })
  const add = useMutation({ mutationFn: () => api.installFound(server.id, 'mod', 'spark') })
  const s = info.data?.slow
  const error = run.error?.message ?? s?.error
  const needs = !!error && /needs spark/.test(error)
  return (
    <Tool title="Find what's slow" about="Watches the server for 30 seconds with spark. Play while it runs. The report stays on this computer." action={<Button disabled={server.status !== 'running' || s?.running || run.isPending} onClick={() => run.mutate()}>{s?.running ? 'Watching' : 'Check'}</Button>}>
      {server.status !== 'running' && !s?.now && <p className="text-dim">The server must be on.</p>}
      <Problem>{add.error?.message ?? error}</Problem>
      {needs && server.type !== 'vanilla' && <div className="flex flex-wrap items-center gap-4"><Button look="play" disabled={server.status !== 'stopped' || add.isPending || add.isSuccess} onClick={() => add.mutate()}>{add.isSuccess ? 'Added' : 'Add spark'}</Button>{server.status !== 'stopped' && <span className="text-dim">Turn the server off to add it.</span>}</div>}
      {s?.running && <p aria-live="polite" className="text-soft">Watching. Walk around, and do what usually feels slow.</p>}
      {s?.now && !s.running && <SlowResult now={s.now} before={s.before} />}
    </Tool>
  )
}

function Updates({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const data = useQuery({ queryKey: ['trial', server.id], queryFn: () => api.trial(server.id), refetchInterval: (q) => (q.state.data?.trial?.state === 'working' ? 2000 : false) })
  const refresh = () => client.invalidateQueries({ queryKey: ['trial', server.id] })
  const look = useMutation({ mutationFn: () => api.updates(server.id, 'look') })
  const go = useMutation({ mutationFn: () => api.updates(server.id, 'try'), onSettled: refresh })
  const apply = useMutation({ mutationFn: () => api.updates(server.id, 'apply'), onSettled: () => { look.reset(); void refresh() } })
  const drop = useMutation({ mutationFn: (id: string) => api.remove(id), onSettled: refresh })
  const t = data.data?.trial
  const off = server.status === 'stopped' && !server.job
  const working = t?.state === 'working'
  const list = look.data?.updates
  return (
    <Tool title="Try mod updates safely" about="Updates a copy of the server and starts it. The real one changes only if you say so." action={<Button disabled={look.isPending || working} onClick={() => look.mutate()}>{look.isPending ? 'Looking' : 'Look for updates'}</Button>}>
      <Problem>{look.error?.message ?? go.error?.message ?? apply.error?.message ?? drop.error?.message}</Problem>
      {list && !working && (
        <div className="flex flex-col gap-3">
          {list.length ? <ul className="max-h-72 overflow-y-auto">{list.map((u) => <li key={u.file} className="flex flex-wrap justify-between gap-x-6 border-b border-raised py-2"><span>{u.name}</span><span className="text-dim wrap-anywhere">{u.from} to {u.to}</span></li>)}</ul> : <p className="text-good">Everything that Modrinth knows is up to date.</p>}
          {look.data!.unknown > 0 && <p className="text-dim">{look.data!.unknown} of the mods here are not on Modrinth, so they were not checked.</p>}
          {list.length > 0 && <div className="flex flex-wrap items-center gap-4"><Button look="play" disabled={!off || go.isPending} onClick={() => { go.mutate(); look.reset() }}>Try {list.length} in a copy</Button><span className="text-dim">{off ? 'The copy needs as much space as the server.' : 'Turn the server off first.'}</span></div>}
        </div>
      )}
      {t && !t.applied && (
        <div className="flex flex-col gap-3 bg-side p-5">
          <p aria-live="polite" className={t.state === 'good' ? 'text-good' : t.state === 'bad' ? 'text-bad-ink' : ''}>{t.text}{working && '. This takes a few minutes.'}</p>
          {t.state !== 'working' && t.updates.length > 0 && <p className="text-dim">Tried {when(t.at)}: {t.updates.map((u) => u.name).join(', ')}.</p>}
          {t.errors.length > 0 && <details><summary className="min-h-11 cursor-pointer text-soft">{t.errors.length} error lines in the log. Some are normal with mods</summary><pre className="overflow-x-auto bg-well p-3 text-sm whitespace-pre-wrap">{t.errors.join('\n')}</pre></details>}
          {!working && t.copy && <p className="text-soft">You can play on the copy to be sure. It is in the list as "{server.name} (trying updates)". Turn it off before you go on.</p>}
          {!working && t.updates.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {t.state === 'good' && <Button look="play" disabled={!off || apply.isPending} onClick={() => apply.mutate()}>{apply.isPending ? (server.job?.text ?? 'Updating') : 'Update the real server'}</Button>}
              {t.copy && <Button disabled={drop.isPending} onClick={() => drop.mutate(t.copy!)}>Move the copy to Trash</Button>}
            </div>
          )}
        </div>
      )}
      {t?.applied && !list && <p className="text-good">The updates are on the real server. To go back, restore "Before updating mods" under Backups.{t.copy && <button type="button" className="ml-3 min-h-11 text-play underline" onClick={() => drop.mutate(t.copy!)}>Move the copy to Trash</button>}</p>}
    </Tool>
  )
}

function Connection({ server }: { server: ServerInfo }) {
  const run = useMutation({ mutationFn: () => api.connection(server.id) })
  return (
    <Tool title="Check the connection" about="Looks for the usual reasons a friend or your PC cannot join. It changes nothing." action={<Button disabled={run.isPending} onClick={() => run.mutate()}>{run.isPending ? 'Checking' : 'Check'}</Button>}>
      <Problem>{run.error?.message}</Problem>
      {run.data && <ul className="bg-side px-5">{run.data.map((c: Check) => <li key={c.name} className="flex flex-wrap gap-x-6 gap-y-1 border-b border-raised py-3 last:border-0"><span className="flex-[1_1_11rem] font-medium">{c.name}<span className={`block text-sm ${TONE[c.state]}`}>{WORD[c.state]}</span></span><span className="flex-[3_1_18rem] text-soft">{c.text}</span></li>)}</ul>}
    </Tool>
  )
}

function Space({ server }: { server: ServerInfo }) {
  const run = useMutation({ mutationFn: () => api.space(server.id) })
  return (
    <Tool title="Disk space" about="What is using space. Nothing is removed here." action={<Button disabled={run.isPending} onClick={() => run.mutate()}>{run.isPending ? 'Counting' : 'Show'}</Button>}>
      <Problem>{run.error?.message}</Problem>
      {run.data && (
        <div className="bg-side px-5 py-2">
          {run.data.rows.map((r) => <div key={r.name} className="flex items-center justify-between gap-6 border-b border-raised py-3"><span><span className="font-medium">{r.name}</span>{r.about && <span className="block text-sm text-dim">{r.about}</span>}</span><span className="shrink-0">{r.size ? bytes(r.size) : '0 KB'}</span></div>)}
          {run.data.free !== null && <p className="py-3 text-soft">{bytes(run.data.free)} free on this drive.</p>}
        </div>
      )}
    </Tool>
  )
}

export function ToolsTab({ server }: { server: ServerInfo }) {
  return (
    <div className="flex max-w-4xl flex-col gap-8">
      <Settings server={server} />
      <FindSlow server={server} />
      {server.type !== 'vanilla' && <Updates server={server} />}
      <Connection server={server} />
      <Space server={server} />
    </div>
  )
}
