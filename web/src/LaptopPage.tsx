import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent, type ReactNode } from 'react'
import type { CopyInfo, Machine } from '../../shared/types.ts'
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
