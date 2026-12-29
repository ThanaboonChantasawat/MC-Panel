import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { Entry } from './Entry.tsx'
import { useServers } from './live.ts'
import { ImportServer } from './ImportServer.tsx'
import { LaptopPage } from './LaptopPage.tsx'
import { NewServer } from './NewServer.tsx'
import { ServerPage, TYPE_NAMES } from './ServerPage.tsx'
import { TrashPage } from './TrashPage.tsx'
import { Button } from './ui.tsx'

const dot = (s: ServerInfo) =>
  s.status === 'running' ? 'bg-good' : s.status === 'stopped' ? (s.problem ? 'bg-bad-ink' : 'bg-edge') : s.status === 'failed' ? 'bg-bad-ink' : 'bg-play'

/** The open page is kept in the address, so the back button and a reload work */
function useHash() {
  const read = () => location.hash.slice(1)
  const [hash, setHash] = useState(read)
  useEffect(() => {
    const on = () => setHash(read())
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  return [hash, (h: string) => (location.hash = h)] as const
}

function Home() {
  const client = useQueryClient()
  const { servers, connected } = useServers()
  const machine = useQuery({ queryKey: ['machine'], queryFn: api.machine, refetchInterval: 5000 }).data
  const [page, go] = useHash()

  if (!servers) return <p className="p-10 text-dim">{connected ? 'Loading' : 'The panel is not answering. Check that it is still open on the laptop.'}</p>
  const current = servers.find((s) => s.id === page) ?? servers[0]
  const trash = page === 'trash'
  const laptop = page === 'laptop'
  const making = !trash && !laptop && (page === 'new' || page === 'import' || !current)

  return (
    <div className="flex min-h-dvh flex-col lg:h-dvh lg:flex-row">
      <nav aria-label="Servers" className="flex shrink-0 flex-col gap-2 bg-side px-4 py-5 lg:w-68 lg:overflow-y-auto lg:py-6">
        <div className="flex items-center justify-between px-3 lg:pb-3">
          <span className="font-head text-2xl font-bold">mc-panel</span>
          <button type="button" className="min-h-11 text-dim underline" onClick={async () => { await api.logout(); await client.resetQueries() }}>Log out</button>
        </div>
        <div className="flex gap-2 overflow-x-auto p-1 lg:flex-col lg:overflow-visible lg:p-0">
          {servers.map((s) => (
            <button key={s.id} type="button" aria-current={!making && !trash && !laptop && s.id === current?.id ? 'page' : undefined} onClick={() => go(s.id)}
              className="flex min-h-16 shrink-0 items-center gap-3 px-3 py-2 text-left aria-[current]:bg-raised">
              <span className={`size-3.5 shrink-0 ${dot(s)}`} />
              <span className="min-w-0">
                <strong className="block max-w-48 truncate font-semibold">{s.name}</strong>
                <span className="block text-sm text-dim">{TYPE_NAMES[s.type]} {s.version}</span>
              </span>
            </button>
          ))}
          <button type="button" onClick={() => go('new')} className="flex min-h-12 shrink-0 items-center gap-3 px-3 font-semibold text-play">
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" stroke="currentColor" strokeWidth="2"><path d="M7 0v14M0 7h14" /></svg>
            New server
          </button>
          <button type="button" aria-current={trash ? 'page' : undefined} onClick={() => go('trash')} className="min-h-12 shrink-0 px-3 text-left text-dim aria-[current]:bg-raised">Trash</button>
          <button type="button" aria-current={laptop ? 'page' : undefined} onClick={() => go('laptop')} className="min-h-12 shrink-0 px-3 text-left text-dim aria-[current]:bg-raised">This laptop</button>
        </div>
        {machine && (
          <div className="mt-auto hidden flex-col gap-2 px-3 text-sm text-dim lg:flex">
            <div className="flex justify-between"><span>Laptop memory</span><span>{machine.usedGb} of {machine.totalGb} GB</span></div>
            <div className="h-2.5 bg-raised"><div className="h-2.5 bg-good" style={{ width: `${Math.min(100, (machine.usedGb / machine.totalGb) * 100)}%` }} /></div>
          </div>
        )}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col lg:overflow-y-auto">
        {!connected && <p role="alert" className="bg-bad px-5 py-3 md:px-10">Lost contact with the panel. Trying again.</p>}
        {machine?.power.battery && !machine.power.battery.plugged && (
          <p role="alert" className="bg-play px-5 py-3 text-page md:px-10">The laptop runs on battery, {machine.power.battery.percent}% left. Plug it in, or the servers stop when it is empty.</p>
        )}
        {trash ? (
          <TrashPage onBack={() => go(current?.id ?? '')} onOpen={go} />
        ) : laptop ? (
          <LaptopPage machine={machine} onBack={() => go(current?.id ?? '')} />
        ) : page === 'import' ? (
          <ImportServer onMade={go} onBack={() => go('new')} />
        ) : making ? (
          <NewServer onMade={go} onImport={() => go('import')} onBack={current && (() => go(current.id))} />
        ) : (
          <ServerPage key={current!.id} server={current!} machine={machine} />
        )}
      </div>
    </div>
  )
}

export function App() {
  const session = useQuery({ queryKey: ['session'], queryFn: api.session })
  if (session.isPending) return null
  if (session.error) {
    return (
      <main className="flex flex-col items-start gap-4 p-10">
        <p>{session.error.message}</p>
        <Button onClick={() => session.refetch()}>Try again</Button>
      </main>
    )
  }
  return session.data.loggedIn ? <Home /> : <Entry key={String(session.data.setUp)} session={session.data} />
}
