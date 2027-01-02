import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query'
import { useDeferredValue, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { hasPlugins, type LogLine, type Machine, type ServerInfo, type Suggestion } from '../../shared/types.ts'
import { api } from './api.ts'
import { NewWorld } from './NewWorld.tsx'
import { WorldBox } from './WorldBox.tsx'
import { ConfigsTab } from './ConfigsTab.tsx'
import { DatapacksTab } from './DatapacksTab.tsx'
import { BackupsTab } from './BackupsTab.tsx'
import { useConsole } from './live.ts'
import { Picture } from './Picture.tsx'
import { PlayersTab } from './PlayersTab.tsx'
import { MapTab } from './MapTab.tsx'
import { CopyBox } from './CopyBox.tsx'
import { CrashBox, PastCrashBox } from './CrashBox.tsx'
import { ToolsTab } from './ToolsTab.tsx'
import { ModsTab } from './ModsTab.tsx'
import { ForAi } from './ForAi.tsx'
import { BlockBar, Button, copyText, Problem } from './ui.tsx'

export const TYPE_NAMES = { vanilla: 'Vanilla', paper: 'Paper', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', arclight: 'Arclight' }

function lastPlayed(when: string | null) {
  if (!when) return 'Not played yet.'
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(when).setHours(0, 0, 0, 0)) / 86_400_000)
  const say = new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(-days, 'day')
  return `Last played ${say}.`
}

function statusText(s: ServerInfo) {
  if (s.job) return s.job.text
  if (s.status === 'running') return 'On. You can join now.'
  if (s.status === 'stopped') return `Off. ${lastPlayed(s.lastPlayed)}`
  if (s.status === 'failed') return 'Not installed yet.'
  return s.phase
}

function Address({ server, machine }: { server: ServerInfo; machine?: Machine }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 2500)
    return () => clearTimeout(t)
  }, [copied])
  const address = `${machine?.addresses[0] ?? 'localhost'}:${server.port}`
  return (
    <button type="button" onClick={async () => setCopied(await copyText(address))} className="min-h-16 border-2 border-edge px-5 py-1.5 text-left">
      <span aria-live="polite" className="block text-sm text-dim">{copied ? 'Copied' : 'Copy address'}</span>
      <span className="font-mono text-lg font-medium">{address}</span>
    </button>
  )
}

const LINE_COLORS: Record<LogLine['kind'], string> = { out: 'text-soft', in: 'text-play', panel: 'text-good' }

function Console({ server }: { server: ServerInfo }) {
  const lines = useConsole(server.id)
  const [text, setText] = useState('')
  const past = useRef<string[]>([])
  const at = useRef(0)
  const box = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const on = server.status === 'running' || server.status === 'starting'

  // Stay at the newest line, unless the reader has scrolled up
  useLayoutEffect(() => {
    if (follow.current && box.current) box.current.scrollTop = box.current.scrollHeight
  }, [lines])

  // Suggestions
  const late = useDeferredValue(text)
  const [shut, setShut] = useState(false)
  const [mark, setMark] = useState(-1)
  const asked = useQuery({ queryKey: ['suggest', server.id, late], queryFn: () => api.suggest(server.id, late), enabled: server.status === 'running' && late.trim() !== '' && !shut, placeholderData: keepPreviousData, staleTime: 5000, retry: false })
  const list = text.trim() && !shut && server.status === 'running' ? (asked.data ?? []).filter((s) => !s.text || s.text.toLowerCase().startsWith(text.split(' ').at(-1)!.replace(/^\//, '').toLowerCase())) : []
  const picks = list.filter((s) => s.text)
  const input = useRef<HTMLInputElement>(null)
  const type = (t: string) => {
    setText(t)
    setMark(-1)
    setShut(false)
  }
  const pick = (s: Suggestion) => {
    type(`${text.slice(0, text.lastIndexOf(' ') + 1)}${text.startsWith('/') && !text.includes(' ') ? '/' : ''}${s.text} `)
    input.current?.focus()
  }

  const send = useMutation({ mutationFn: (c: string) => api.command(server.id, c) })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (picks[mark]) return pick(picks[mark])
    const c = text.trim()
    if (!c || !on) return
    past.current = [...past.current.filter((x) => x !== c), c].slice(-50)
    at.current = past.current.length
    follow.current = true
    type('')
    send.mutate(c)
  }
  const recall = (e: KeyboardEvent) => {
    if (e.key === 'Escape') return setShut(true)
    if (e.key === 'Tab' && picks.length && !e.shiftKey) {
      e.preventDefault()
      return pick(picks[Math.max(mark, 0)]!)
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    // An old command that was brought back is walked through, everything else moves in the list
    if (picks.length && text !== past.current[at.current]) return setMark((m) => (m + (e.key === 'ArrowUp' ? -1 : 1) + picks.length) % picks.length)
    at.current = Math.max(0, Math.min(past.current.length, at.current + (e.key === 'ArrowUp' ? -1 : 1)))
    type(past.current[at.current] ?? '')
  }

  return (
    <>
    <ForAi server={server} />
    <section aria-label="Console" className="flex min-h-96 flex-1 flex-col bg-well">
      <div
        ref={box} tabIndex={0} role="log" aria-label="Server messages"
        onScroll={(e) => (follow.current = e.currentTarget.scrollHeight - e.currentTarget.scrollTop - e.currentTarget.clientHeight < 40)}
        className="min-h-0 flex-[1_1_20rem] overflow-y-auto p-5 font-mono text-sm leading-relaxed wrap-anywhere"
      >
        {lines.length === 0 && <p className="text-dim">Messages from the server show up here.</p>}
        {lines.map((l) => (
          <div key={l.n} className={`whitespace-pre-wrap ${/\/(WARN|ERROR|FATAL)\]|\b(WARN|ERROR)\]:/.test(l.text) && l.kind === 'out' ? 'text-bad-ink' : LINE_COLORS[l.kind]}`}>
            {l.kind === 'in' ? `> ${l.text}` : l.text}
          </div>
        ))}
      </div>
      {send.error && <p role="alert" className="px-5 pb-3 text-bad-ink">{send.error.message}</p>}
      <form onSubmit={submit} className="relative flex border-t-2 border-raised">
        {list.length > 0 && (
          <ul id="suggestions" role="listbox" aria-label="Command suggestions" className="absolute bottom-full left-0 z-10 max-h-64 w-full max-w-lg overflow-y-auto border-2 border-raised bg-side font-mono text-sm">
            {list.map((s) => {
              const n = picks.indexOf(s)
              return s.text ? (
                <li key={s.text} id={`s-${n}`} role="option" aria-selected={n === mark} ref={(el) => { if (n === mark) el?.scrollIntoView({ block: 'nearest' }) }}>
                  <button type="button" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(s)} className={`flex min-h-11 w-full items-center gap-4 px-4 text-left ${n === mark ? 'bg-raised' : 'hover:bg-raised'}`}>
                    <span>{s.text}</span><span className="min-w-0 truncate text-dim">{s.hint}</span>
                  </button>
                </li>
              ) : <li key={s.hint} role="presentation" className="px-4 py-3 text-dim">Type {s.hint.replace(/[<>]/g, '').replace(/_/g, ' ')}</li>
            })}
          </ul>
        )}
        <input
          ref={input} role="combobox" aria-expanded={list.length > 0} aria-controls="suggestions" aria-autocomplete="list" aria-activedescendant={mark >= 0 ? `s-${mark}` : undefined} onBlur={() => setShut(true)}
          aria-label="Command" value={text} onChange={(e) => type(e.target.value)} onKeyDown={recall} disabled={!on} maxLength={500}
          placeholder={on ? 'Type a command' : 'Press Play to type commands'} autoComplete="off" autoCapitalize="off" spellCheck={false}
          className="min-h-13 min-w-0 flex-1 bg-transparent px-5 font-mono placeholder:text-dim"
        />
        <Button type="submit" disabled={!on}>Send</Button>
      </form>
    </section>
    </>
  )
}

function Delete({ server }: { server: ServerInfo }) {
  const [asking, setAsking] = useState(false)
  const remove = useMutation({ mutationFn: () => api.remove(server.id) })
  const detach = useMutation({ mutationFn: () => api.detach(server.id) })
  const off = server.status === 'stopped' && !server.job
  return (
    <section className="flex flex-wrap items-center gap-x-8 gap-y-4 border-t border-raised pt-7">
      <div className="flex-[1_1_20rem]">
        <h2 className="text-lg font-semibold">Delete this server</h2>
        <p className={asking ? '' : 'text-dim'}>
          {!off ? 'Stop the server first.' : asking ? 'The world, mods, settings and backups all move to Trash. You can put them back.' : 'Moves it to Trash, so you can still change your mind.'}
        </p>
        {server.imported && off && !asking && <p className="text-dim">Remove from panel only takes it off this list. The files stay in their folder.</p>}
        <Problem>{remove.error?.message ?? detach.error?.message}</Problem>
      </div>
      <div className="flex flex-wrap gap-2">
        {server.imported && !asking && <Button disabled={!off || detach.isPending} onClick={() => detach.mutate()}>Remove from panel</Button>}
        {asking && <Button onClick={() => setAsking(false)}>Keep it</Button>}
        <Button look={asking ? 'bad' : 'plain'} disabled={!off || remove.isPending} onClick={() => (asking ? remove.mutate() : setAsking(true))}>{asking ? 'Move to Trash' : 'Delete'}</Button>
      </div>
    </section>
  )
}

function Settings({ server, machine }: { server: ServerInfo; machine?: Machine }) {
  const [name, setName] = useState(server.name)
  const [min, setMin] = useState(server.minRam)
  const [max, setMax] = useState(server.maxRam)
  const limit = machine?.maxServerGb ?? server.maxRam
  const save = useMutation({ mutationFn: () => api.update(server.id, { name, minRam: min, maxRam: max }) })
  const changed = name.trim() !== server.name || min !== server.minRam || max !== server.maxRam
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate()
  }
  const revive = useMutation({ mutationFn: (on: boolean) => api.update(server.id, { revive: on }) })
  const slider = (label: string, value: number, set: (n: number) => void, help: string) => (
    <label className="block font-semibold">
      <span className="flex justify-between"><span>{label}</span><span>{value} GB</span></span>
      <input type="range" min={1} max={limit} value={value} onChange={(e) => set(Number(e.target.value))} className="min-h-11 w-full accent-play" />
      <span className="block font-normal text-dim">{help}</span>
    </label>
  )
  return (
    <form onSubmit={submit} className="flex max-w-3xl flex-col gap-8">
      <label className="font-semibold">
        Name in the panel
        <input className="field" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <Picture server={server} />
      <div className="grid gap-8 md:grid-cols-2 md:gap-12">
        {slider('Most memory it may use', max, (n) => { setMax(n); setMin(Math.min(min, n)) }, `4 GB suits a few friends, 6 to 8 GB suits mods. This laptop has ${machine?.totalGb ?? '?'} GB.`)}
        {slider('Memory at the start', min, (n) => { setMin(n); setMax(Math.max(max, n)) }, 'Can be lower. The server takes more when it needs it.')}
      </div>
      <label className="flex min-h-11 cursor-pointer items-center gap-4">
        <input type="checkbox" className="size-5.5 shrink-0 accent-play" checked={server.revive} disabled={revive.isPending} onChange={(e) => revive.mutate(e.target.checked)} />
        <span><span className="font-medium">Start it again after a crash</span><span className="block text-[15px] text-dim">After more than 3 crashes in 15 minutes it stays off.</span></span>
      </label>
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-soft">
        <dt className="text-dim">Folder</dt><dd className="font-mono text-[15px] wrap-anywhere">{server.folder}</dd>
        <dt className="text-dim">Java</dt><dd>{server.java}</dd>
        <dt className="text-dim">Port</dt><dd>{server.port}</dd>
      </dl>
      <Problem>{save.error?.message ?? revive.error?.message}</Problem>
      <div className="flex flex-wrap items-center gap-4">
        <Button type="submit" look="play" disabled={!changed || save.isPending}>Save</Button>
        <p aria-live="polite" className="text-soft">{save.isSuccess && !changed ? 'Saved. ' : ''}Memory changes apply the next time the server starts.</p>
      </div>
      <CopyBox server={server} />
      <WorldBox server={server} />
      <NewWorld server={server} />
      <Delete server={server} />
    </form>
  )
}

/** How the server is doing, with buttons for time and weather */
function OnNow({ server }: { server: ServerInfo }) {
  const health = useQuery({ queryKey: ['health', server.id], queryFn: () => api.health(server.id), refetchInterval: 15_000 }).data?.health
  const [did, setDid] = useState('')
  const send = useMutation({ mutationFn: ([command]: readonly [string, string]) => api.command(server.id, hasPlugins(server.type) ? `minecraft:${command}` : command), onSuccess: (_, [, text]) => setDid(text), onError: () => setDid('') })
  const quick = [
    ['Day', 'time set day', 'It is day now.'], ['Night', 'time set night', 'It is night now.'],
    ['Clear', 'weather clear', 'The sky is clear.'], ['Rain', 'weather rain', 'It rains now.'], ['Storm', 'weather thunder', 'A storm has started.'],
  ] as const
  return (
    <div className="flex flex-wrap items-center gap-x-8 gap-y-3 bg-side px-5 py-3">
      <p className="wrap-anywhere"><strong>{server.online.length}</strong> of {server.maxPlayers ?? '?'} playing{server.online.length > 0 && <span className="text-soft">: {server.online.map((p) => p.name).join(', ')}</span>}</p>
      {health && <p className={health.tps >= 19 ? 'text-good' : health.tps >= 15 ? 'text-play' : 'text-bad-ink'}>{health.tps >= 19 ? 'Full speed' : health.tps >= 15 ? 'A little slow' : 'Too slow'}, {health.tps} TPS{health.ms !== null && <span className="text-dim"> ({health.ms} ms)</span>}</p>}
      <div className="flex flex-wrap items-center gap-1">
        {quick.map(([name, command, text]) => <button key={name} type="button" disabled={send.isPending} onClick={() => send.mutate([command, text])} className="min-h-11 bg-raised px-4 hover:bg-edge">{name}</button>)}
        <span aria-live="polite" className="ml-2 text-soft">{send.error ? send.error.message : did}</span>
      </div>
    </div>
  )
}

export function ServerPage({ server, machine }: { server: ServerInfo; machine?: Machine }) {
  const [tab, setTab] = useState<'Console' | 'Players' | 'Map' | 'Mods' | 'Plugins' | 'Datapacks' | 'Backups' | 'Configs' | 'Tools' | 'Settings'>('Console')
  const [sure, setSure] = useState(false)
  const act = useMutation({ mutationFn: (a: Parameters<typeof api.act>[1]) => api.act(server.id, a) })
  const remove = useMutation({ mutationFn: () => api.remove(server.id) })
  const { status } = server
  const on = status === 'running'
  const busy = status === 'starting' || status === 'stopping' || status === 'installing'
  useEffect(() => setSure(false), [status])
  useEffect(() => act.reset(), [status])

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center gap-x-10 gap-y-5 px-5 pt-8 pb-6 md:px-10">
        <div className="min-w-0 flex-[1_1_18rem]">
          <h1 className="font-head text-4xl font-bold wrap-anywhere md:text-[44px] md:leading-tight">{server.name}</h1>
          <p aria-live="polite" className="mt-1 text-lg text-soft">{statusText(server)}</p>
        </div>
        {on && <Address server={server} machine={machine} />}
        {status === 'failed' ? (
          <div className="flex flex-wrap gap-2">
            <Button look="play" className="min-h-16 px-8 font-head text-2xl" onClick={() => act.mutate('retry')}>Try again</Button>
            <Button className="min-h-16" onClick={() => remove.mutate()} disabled={remove.isPending}>Move to Trash</Button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {on && <Button className="min-h-16" onClick={() => act.mutate('restart')} disabled={act.isPending}>Restart</Button>}
            <Button
              look={on ? 'plain' : 'play'} disabled={busy || act.isPending || (!!server.job && !on)} onClick={() => act.mutate(on ? 'stop' : 'start')}
              className="min-h-16 min-w-48 font-head text-[28px] font-bold"
            >
              {on ? 'Stop' : status === 'installing' ? 'Installing' : status === 'starting' ? 'Starting' : status === 'stopping' ? 'Stopping' : 'Play'}
            </Button>
          </div>
        )}
      </header>

      <div className="flex flex-col gap-5 px-5 md:px-10">
        {server.progress !== null && busy && <div className="pb-2"><BlockBar value={server.progress} label={server.phase} /></div>}
        {server.job && <div className="pb-2"><BlockBar value={server.job.progress ?? 0} label={server.job.text} /></div>}
        {on && <OnNow server={server} />}
        <Problem>{act.error?.message ?? remove.error?.message ?? (status === 'stopped' ? null : server.problem)}</Problem>
        {server.problem && status === 'stopped' && <CrashBox server={server} />}
        {server.crashed && (on || (status === 'stopped' && !server.problem)) && <PastCrashBox server={server} />}
        {server.problem?.includes('datapack') && server.status === 'stopped' && (server.type === 'vanilla' || server.type === 'paper') && (
          <div className="flex flex-wrap items-center gap-4">
            <Button disabled={act.isPending} onClick={() => act.mutate('safe')}>Start in safe mode</Button>
            <p className="flex-[1_1_16rem] text-dim">Only if nothing else helps. It starts without any datapacks, so places they added can be missing. A backup is made first.</p>
          </div>
        )}
        {status === 'starting' && !server.stuck && (
          <p className="text-dim">The first start makes the world, so it can take a few minutes. If Windows Firewall asks on the laptop, allow Java on private networks.</p>
        )}
        {server.stuck && (
          <div className="flex flex-wrap items-center gap-4 bg-side p-5">
            <p className="flex-[1_1_18rem] text-soft">
              {sure ? 'Force stop now? The world may lose the last few minutes.' : 'Stopping is taking a while. A big world can need several minutes to save.'}
            </p>
            {sure && <Button onClick={() => setSure(false)}>Keep waiting</Button>}
            <Button look={sure ? 'bad' : 'plain'} onClick={() => (sure ? act.mutate('kill') : setSure(true))}>{sure ? 'Yes, force stop' : 'Force stop'}</Button>
          </div>
        )}
      </div>

      {status !== 'failed' && status !== 'installing' && (
        <>
          <div className="mt-5 flex gap-1 overflow-x-auto border-b-2 border-raised px-5 md:px-10">
            {(['Console', 'Players', 'Map', 'Mods', 'Plugins', 'Datapacks', 'Backups', 'Configs', 'Tools', 'Settings'] as const).filter((t) => (t === 'Mods' ? server.type !== 'vanilla' : t !== 'Plugins' || server.type === 'arclight')).map((t) => (
              <button key={t} type="button" aria-pressed={tab === t} onClick={() => setTab(t)} className={`min-h-12 px-5 font-semibold ${tab === t ? 'bg-raised' : 'text-dim'}`}>
                {t === 'Mods' && server.type === 'paper' ? 'Plugins' : t}
              </button>
            ))}
          </div>
          <div className="flex min-h-0 flex-1 flex-col px-5 py-6 md:px-10">
            {tab === 'Console' ? <Console server={server} /> : tab === 'Mods' ? <ModsTab key="mods" server={server} /> : tab === 'Plugins' ? <ModsTab key="plugins" server={server} both /> : tab === 'Backups' ? <BackupsTab server={server} /> : tab === 'Players' ? <PlayersTab server={server} machine={machine} /> : tab === 'Map' ? <MapTab server={server} /> : tab === 'Tools' ? <ToolsTab server={server} /> : tab === 'Datapacks' ? <DatapacksTab server={server} /> : tab === 'Configs' ? <ConfigsTab server={server} /> : <Settings server={server} machine={machine} />}
          </div>
        </>
      )}
    </main>
  )
}
