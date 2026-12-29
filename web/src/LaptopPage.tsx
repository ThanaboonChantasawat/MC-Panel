import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent, type ReactNode } from 'react'
import type { AlertInfo, CopyInfo, Machine } from '../../shared/types.ts'
import { api } from './api.ts'
import { when } from './format.ts'
import { Button, Problem } from './ui.tsx'

function Meter({ label, text, part, warn }: { label: string; text: string; part: number; warn?: boolean }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-between gap-4"><span className="font-medium">{label}</span><span className="text-soft">{text}</span></div>
      <div className="h-3 bg-raised"><div className={`h-3 ${warn ? 'bg-bad' : 'bg-good'}`} style={{ width: `${Math.min(100, Math.max(0, part * 100))}%` }} /></div>
    </div>
  )
}

export const Part = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="flex flex-col gap-4 border-t border-raised pt-7">
    <h2 className="text-xl font-semibold">{title}</h2>
    {children}
  </section>
)

function SecondCopy() {
  const client = useQueryClient()
  const info = useQuery({ queryKey: ['copies'], queryFn: api.copies, refetchInterval: (q) => (q.state.data?.working ? 1500 : 15_000) })
  const [folder, setFolder] = useState<string | null>(null)
  const put = (c: CopyInfo) => client.setQueryData(['copies'], c)
  const save = useMutation({ mutationFn: (f: string) => api.setCopies(f), onSuccess: (c) => { put(c); setFolder(null) } })
  const now = useMutation({ mutationFn: api.copyNow, onSuccess: put })
  const c = info.data
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate(folder ?? '')
  }
  return (
    <Part title="Second copy of backups">
      <p className="text-soft">If the laptop's drive breaks, its backups are gone too. The newest backup of each server is also copied here, right after it is made.</p>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <label className="flex-[1_1_18rem] font-semibold">Folder on another drive or computer
          <input className="field font-mono" value={folder ?? c?.folder ?? ''} onChange={(e) => setFolder(e.target.value)} placeholder="E:\ or \\MY-PC\Backups" />
        </label>
        <Button type="submit" look="play" disabled={folder === null || save.isPending}>{save.isPending ? 'Checking' : 'Save'}</Button>
      </form>
      <Problem>{save.error?.message ?? c?.problem ?? info.error?.message}</Problem>
      {c?.folder && (
        <div className="flex flex-wrap items-center gap-4">
          <p aria-live="polite" className="flex-[1_1_16rem]">
            {c.working ? 'Copying now.' : c.last ? <><span className="text-good">Last good copy {when(c.last.at)}</span>, of {c.last.server}. It was read back and matches.</> : 'Nothing copied yet. It starts with the next backup.'}
          </p>
          <Button disabled={c.working || now.isPending} onClick={() => now.mutate()}>Copy now</Button>
        </div>
      )}
      {c?.folder && c.sameDrive && <p className="text-play">This is on the same drive as the backups, so it does not help when that drive breaks.</p>}
    </Part>
  )
}

function DiscordAlerts() {
  const client = useQueryClient()
  const info = useQuery({ queryKey: ['alerts'], queryFn: api.alerts })
  const [address, setAddress] = useState('')
  const put = (a: AlertInfo) => { client.setQueryData(['alerts'], a); setAddress('') }
  const save = useMutation({ mutationFn: api.setAlerts, onSuccess: put })
  const test = useMutation({ mutationFn: api.testAlerts, onSuccess: put })
  const a = info.data
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate(address)
  }
  return (
    <Part title="Messages on Discord">
      <p className="text-soft">Writes to a channel of yours when a server crashes, a backup fails or the drive is nearly full.</p>
      {!a?.on && (
        <ol className="flex list-decimal flex-col gap-1 pl-5 text-soft">
          <li>In Discord, open the settings of a channel that only you can see, then Integrations, then Webhooks</li>
          <li>Make a new webhook and click "Copy Webhook URL"</li>
          <li>Paste it here. Do not give it to others, because anyone who has it can write to that channel</li>
        </ol>
      )}
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <label className="flex-[1_1_18rem] font-semibold">{a?.on ? 'Use another webhook' : 'Webhook URL'}
          <input type="password" autoComplete="off" className="field font-mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder={a?.on ? 'Saved, and not shown again' : 'https://discord.com/api/webhooks/'} />
        </label>
        <Button type="submit" look="play" disabled={!address.trim() || save.isPending}>Save</Button>
      </form>
      <Problem>{save.error?.message ?? test.error?.message ?? a?.problem ?? info.error?.message}</Problem>
      {a?.on && (
        <div className="flex flex-wrap items-center gap-3">
          <p aria-live="polite" className="flex-[1_1_14rem]">{a.last ? <span className="text-good">Last message sent {when(a.last)}.</span> : 'On. Send a test to see whether it arrives.'}</p>
          <Button disabled={test.isPending} onClick={() => test.mutate()}>{test.isPending ? 'Sending' : 'Send a test'}</Button>
          <Button disabled={save.isPending} onClick={() => save.mutate('')}>Turn off</Button>
        </div>
      )}
    </Part>
  )
}

function OpenAtStart() {
  const client = useQueryClient()
  const info = useQuery({ queryKey: ['startup'], queryFn: api.startup })
  const save = useMutation({ mutationFn: api.setStartup, onSuccess: (s) => client.setQueryData(['startup'], s) })
  if (!info.data?.can) return null
  return (
    <Part title="Open the panel with Windows">
      <label className="flex min-h-11 cursor-pointer items-center gap-4">
        <input type="checkbox" className="size-5.5 shrink-0 accent-play" checked={info.data.on} disabled={save.isPending} onChange={(e) => save.mutate(e.target.checked)} />
        <span><span className="font-medium">Open it when someone signs in to Windows</span><span className="block text-[15px] text-dim">After a restart, the laptop has to be signed in to first. Servers stay off until you press Play.</span></span>
      </label>
      {info.data.on && <p className="text-dim wrap-anywhere">It uses the file {info.data.file}</p>}
      <Problem>{save.error?.message}</Problem>
    </Part>
  )
}

export function LaptopPage({ machine: m, onBack }: { machine?: Machine; onBack: () => void }) {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-5 py-8 md:px-10">
      <div>
        <button type="button" onClick={onBack} className="min-h-11 text-play underline">Back to servers</button>
        <h1 className="font-head text-4xl font-bold md:text-5xl">This laptop</h1>
      </div>
      {m && (
        <section aria-label="Status" className="flex flex-col gap-5 bg-side p-6">
          <Meter label="Processor" text={m.cpu === null ? 'Measuring' : `${m.cpu}%`} part={(m.cpu ?? 0) / 100} warn={(m.cpu ?? 0) > 90} />
          <Meter label="Memory" text={`${m.usedGb} of ${m.totalGb} GB`} part={m.usedGb / m.totalGb} warn={m.usedGb / m.totalGb > 0.92} />
          {m.disk && <Meter label="Drive with the servers" text={`${m.disk.freeGb} GB free of ${m.disk.totalGb} GB`} part={1 - m.disk.freeGb / m.disk.totalGb} warn={m.disk.freeGb < 15} />}
          {m.power.battery && <Meter label="Battery" text={`${m.power.battery.percent}%, ${m.power.battery.plugged ? 'plugged in' : 'not plugged in'}`} part={m.power.battery.percent / 100} warn={!m.power.battery.plugged} />}
        </section>
      )}
      <SecondCopy />
      <DiscordAlerts />
      <OpenAtStart />
      <Part title="Staying awake">
        <p>{m?.power.awake ? <span className="text-good">The laptop stays awake now, because a server is on.</span> : 'While a server is on, the panel keeps the laptop from going to sleep. After that it sleeps as usual.'}</p>
        <div className="text-soft">
          <p>Closing the lid is a Windows setting that you change once:</p>
          <ol className="mt-2 flex list-decimal flex-col gap-1 pl-5">
            <li>Open Control Panel, then Hardware and Sound, then Power Options</li>
            <li>Click "Choose what closing the lid does"</li>
            <li>Set the lid to "Do nothing" under Plugged in, then save</li>
          </ol>
          <p className="mt-2">Leave room around the laptop, because it gets warmer with the lid closed.</p>
        </div>
      </Part>
    </main>
  )
}
