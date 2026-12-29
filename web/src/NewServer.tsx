import { useMutation, useQuery } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import type { ServerType } from '../../shared/types.ts'
import { api } from './api.ts'
import { Button, Problem } from './ui.tsx'

const TYPES: { type: ServerType; name: string; why: string; friends: string }[] = [
  { type: 'forge', name: 'Forge', why: 'Big mods and modpacks', friends: 'Friends need Forge and the same mods in their own game.' },
  { type: 'paper', name: 'Paper', why: 'Plugins, runs smoothly', friends: 'Friends join with the normal game. Nothing to install.' },
  { type: 'vanilla', name: 'Vanilla', why: 'The plain game', friends: 'Friends join with the normal game. Nothing to install.' },
  { type: 'fabric', name: 'Fabric', why: 'Light mods', friends: 'Friends join with the normal game until you add mods with new blocks or items.' },
]

export function NewServer({ onMade, onBack }: { onMade: (id: string) => void; onBack?: () => void }) {
  const [type, setType] = useState<ServerType>('forge')
  const [name, setName] = useState('')
  const [picked, setPicked] = useState('')
  const [seed, setSeed] = useState('')
  const [eula, setEula] = useState(false)
  const versions = useQuery({ queryKey: ['versions', type], queryFn: () => api.versions(type), staleTime: 600_000 })
  const about = TYPES.find((t) => t.type === type)!
  const version = versions.data?.includes(picked) ? picked : (versions.data?.[0] ?? '')

  const make = useMutation({
    mutationFn: () => api.create({ name, type, version, seed, eula }),
    onSuccess: (s) => onMade(s.id),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    make.mutate()
  }

  return (
    <form onSubmit={submit} className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-5 py-8 md:px-10">
      <div>
        {onBack && (
          <button type="button" onClick={onBack} className="min-h-11 text-play underline">
            Back to servers
          </button>
        )}
        <h1 className="font-head text-4xl font-bold md:text-5xl">New server</h1>
      </div>
      <div className="flex flex-wrap gap-x-14 gap-y-10">
        <div className="flex min-w-0 flex-[3_1_22rem] flex-col gap-8">
          <fieldset>
            <legend className="mb-3 text-xl font-semibold">What will you play?</legend>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(9rem,100%),1fr))] gap-2">
              {TYPES.map((t) => (
                <label key={t.type} className="flex min-h-24 cursor-pointer flex-col gap-1 bg-raised px-4 py-4 has-checked:bg-play has-checked:text-page has-focus-visible:outline-3 has-focus-visible:outline-offset-2 has-focus-visible:outline-good">
                  <input type="radio" name="type" className="sr-only" checked={type === t.type} onChange={() => setType(t.type)} />
                  <span className="font-head text-[22px] font-bold">{t.name}</span>
                  <span className="text-[15px]">{t.why}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(13rem,100%),1fr))] gap-5">
            <label className="font-semibold">
              Name
              <input className="field" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="Survival" />
            </label>
            <label className="font-semibold">
              Minecraft version
              <select className="field" value={version} onChange={(e) => setPicked(e.target.value)} disabled={!versions.data}>
                {versions.isPending && <option>Loading versions</option>}
                {versions.data?.map((v) => <option key={v}>{v}</option>)}
              </select>
            </label>
            <label className="font-semibold">
              World seed, optional
              <input className="field" maxLength={100} value={seed} onChange={(e) => setSeed(e.target.value)} placeholder="Random" />
            </label>
          </div>
          {versions.error && (
            <div className="flex flex-col items-start gap-3">
              <Problem>{versions.error.message}</Problem>
              <Button onClick={() => versions.refetch()}>Load versions again</Button>
            </div>
          )}
        </div>
        <aside className="flex flex-[1_1_18rem] flex-col gap-5 self-start bg-side p-6">
          <h2 className="text-xl font-semibold">What happens next</h2>
          <ol className="flex list-decimal flex-col gap-2 pl-5 text-soft">
            <li>{about.name} {version} is downloaded</li>
            <li>The right Java is added if the laptop doesn't have it</li>
            {type === 'forge' && <li>Forge is installed, which takes a minute or two</li>}
            <li>You press Play</li>
          </ol>
          <p className="text-soft">{about.friends}</p>
          <label className="flex gap-3">
            <input type="checkbox" className="mt-0.5 size-5.5 shrink-0 accent-play" checked={eula} onChange={(e) => setEula(e.target.checked)} />
            <span>
              I have read and accept the{' '}
              <a href="https://aka.ms/MinecraftEULA" target="_blank" rel="noreferrer" className="text-play underline">Minecraft EULA</a>
            </span>
          </label>
          <Problem>{make.error?.message}</Problem>
          <Button type="submit" look="play" disabled={!eula || !version || !name.trim() || make.isPending} className="min-h-14 font-head text-xl">
            {make.isPending ? 'Looking up files' : 'Create server'}
          </Button>
        </aside>
      </div>
    </form>
  )
}
