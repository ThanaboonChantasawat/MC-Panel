import { useMutation, useQuery } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { MAX_PACK_BYTES, type PackUpload, type ServerType } from '../../shared/types.ts'
import { api } from './api.ts'
import { Templates } from './CopyBox.tsx'
import { DropBox } from './drop.tsx'
import { BlockBar, Button, Problem } from './ui.tsx'

const TYPES: { type: ServerType; name: string; why: string; friends: string }[] = [
  { type: 'forge', name: 'Forge', why: 'Big mods and modpacks', friends: 'Friends need Forge and the same mods in their own game.' },
  { type: 'neoforge', name: 'NeoForge', why: 'Newer mods and modpacks', friends: 'Friends need NeoForge and the same mods in their own game.' },
  { type: 'paper', name: 'Paper', why: 'Plugins, runs smoothly', friends: 'Friends join with the normal game. Nothing to install.' },
  { type: 'vanilla', name: 'Vanilla', why: 'The plain game', friends: 'Friends join with the normal game. Nothing to install.' },
  { type: 'fabric', name: 'Fabric', why: 'Light mods', friends: 'Friends join with the normal game until you add mods with new blocks or items.' },
  { type: 'arclight', name: 'Arclight', why: 'Mods and plugins together. Experimental', friends: 'Friends need the same mod loader and mods. Some mods and plugins do not get along here, so try it out before you build something big.' },
]

export function NewServer({ onMade, onBack, onImport }: { onMade: (id: string) => void; onImport: () => void; onBack?: () => void }) {
  const [type, setType] = useState<ServerType>('forge')
  const [under, setUnder] = useState<'neoforge' | 'fabric'>('neoforge')
  const [name, setName] = useState('')
  const [picked, setPicked] = useState('')
  const [seed, setSeed] = useState('')
  const [eula, setEula] = useState(false)
  const [pack, setPack] = useState<PackUpload | null>(null)
  const [sent, setSent] = useState(0)
  const send = useMutation({
    mutationFn: async (files: File[]) => {
      const [file] = files
      if (files.length !== 1 || !file || !/\.(zip|rar)$/i.test(file.name)) throw new Error('Drop one Server Pack, as a .zip or .rar. Single mods can be added after the server is made.')
      if (file.size > MAX_PACK_BYTES) throw new Error('This file is larger than 8 GB, so it cannot be used.')
      setSent(0)
      return api.sendPack(file, setSent)
    },
    onSuccess: (p) => {
      setPack(p)
      if (!name.trim()) setName(p.name)
      if (p.type) setType(p.type)
      else if (type === 'arclight') setType('forge')
      if (p.version) setPicked(p.version)
    },
  })
  const versions = useQuery({ queryKey: ['versions', type], queryFn: () => api.versions(type), staleTime: 600_000 })
  const about = TYPES.find((t) => t.type === type)!
  // A pack that names its loader is installed with exactly that one
  const fixed = !!pack?.type && !!pack.version
  const version = fixed ? pack.version! : versions.data?.includes(picked) ? picked : (versions.data?.[0] ?? '')

  const starter = useQuery({ queryKey: ['starter', type, under, version], queryFn: () => api.starter(type, version, under), enabled: !!version && !pack && type !== 'vanilla', staleTime: 600_000, retry: false })
  const [flipped, setFlipped] = useState<Set<string>>(new Set())
  const ticked = pack ? [] : (starter.data ?? []).filter((s) => s.available && s.ticked !== flipped.has(s.slug)).map((s) => s.slug)

  const make = useMutation({
    mutationFn: () => api.create({ name, type, version, seed: pack ? '' : seed, eula, starter: ticked, ...(type === 'arclight' && { build: under }), ...(pack && { upload: pack.id, ...(fixed && pack.build && { build: pack.build }) }) }),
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
        <button type="button" onClick={onImport} className="mt-1 min-h-11 text-play underline">Add a server that is already on the laptop</button>
      </div>
      <Templates onMade={onMade} />
      {pack ? (
        <section aria-label="Server Pack" className="flex flex-wrap items-center gap-x-8 gap-y-4 bg-side p-6">
          <div className="min-w-0 flex-[1_1_18rem]">
            <h2 className="text-xl font-semibold wrap-anywhere">{pack.name}</h2>
            <p className="text-soft">
              {fixed ? `${about.name}${pack.build ? ` ${pack.build}` : ''} for Minecraft ${pack.version}, with ${pack.mods} mods.` : `It has ${pack.mods} mods but does not say what it was made for. Pick the type and version below. They are on the pack's download page.`}
              {pack.world && ' It brings its own world.'}
            </p>
          </div>
          <Button onClick={() => { setPack(null); send.reset() }}>Do not use this pack</Button>
        </section>
      ) : send.isPending ? (
        <div className="flex flex-col gap-2">
          <p aria-live="polite" className="text-soft">{sent < 100 ? `Sending the Server Pack, ${sent}%` : 'Looking inside the pack. A big .rar can take a few minutes'}</p>
          <BlockBar value={sent} label="Sending the Server Pack" />
        </div>
      ) : (
        <DropBox title="Have a modpack? Drop its Server Pack here" help="On CurseForge it is under Files, as Server Pack. Or make an empty server below." accept=".zip,.rar" onFiles={send.mutate} />
      )}
      <Problem>{send.error?.message}</Problem>
      <div className="flex flex-wrap gap-x-14 gap-y-10">
        <div className="flex min-w-0 flex-[3_1_22rem] flex-col gap-8">
          <fieldset>
            <legend className="mb-3 text-xl font-semibold">What will you play?</legend>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(9rem,100%),1fr))] gap-2">
              {TYPES.map((t) => (
                <label key={t.type} className="flex min-h-24 cursor-pointer flex-col gap-1 bg-raised px-4 py-4 has-checked:bg-play has-checked:text-page has-disabled:cursor-not-allowed has-disabled:text-dim has-focus-visible:outline-3 has-focus-visible:outline-offset-2 has-focus-visible:outline-good">
                  <input type="radio" name="type" className="sr-only" checked={type === t.type} disabled={(fixed && t.type !== type) || (!!pack && t.type === 'arclight')} onChange={() => setType(t.type)} />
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
              <select className="field" value={version} onChange={(e) => setPicked(e.target.value)} disabled={fixed || !versions.data}>
                {versions.isPending && !fixed && <option>Loading versions</option>}
                {fixed ? <option>{version}</option> : versions.data?.map((v) => <option key={v}>{v}</option>)}
              </select>
            </label>
            {type === 'arclight' && <label className="font-semibold">
              Mod loader
              <select className="field" value={under} onChange={(e) => setUnder(e.target.value as typeof under)}>
                <option value="neoforge">NeoForge</option>
                <option value="fabric">Fabric</option>
              </select>
            </label>}
            {!pack && <label className="font-semibold">
              World seed, optional
              <input className="field" maxLength={100} value={seed} onChange={(e) => setSeed(e.target.value)} placeholder="Random" />
            </label>}
          </div>
          {versions.error && !fixed && (
            <div className="flex flex-col items-start gap-3">
              <Problem>{versions.error.message}</Problem>
              <Button onClick={() => versions.refetch()}>Load versions again</Button>
            </div>
          )}
          {!pack && type !== 'vanilla' && (
            <fieldset>
              <legend className="mb-1 text-xl font-semibold">Start with these {type === 'paper' ? 'plugins' : 'mods'}?</legend>
              <p className="mb-3 text-soft">They come from Modrinth. Friends do not need them{type === 'fabric' ? ', except Fabric API' : ''}.</p>
              {starter.isFetching && <p className="text-dim">Checking which ones fit</p>}
              {starter.error && <p className="text-dim">Modrinth could not be reached. The server can still be made, and these can be added later.</p>}
              {starter.data?.map((s) => (
                <label key={s.slug} className={`flex min-h-12 items-center gap-4 border-b border-raised py-2 ${s.available ? 'cursor-pointer' : 'text-dim'}`}>
                  <input
                    type="checkbox" className="size-5.5 shrink-0 accent-play" disabled={!s.available} checked={s.available && s.ticked !== flipped.has(s.slug)}
                    onChange={() => setFlipped((now) => { const next = new Set(now); if (!next.delete(s.slug)) next.add(s.slug); return next })}
                  />
                  <span><span className="font-medium">{s.name}</span><span className="block text-[15px] text-dim">{s.available ? s.why : `No version for ${version} yet`}</span></span>
                </label>
              ))}
            </fieldset>
          )}
        </div>
        <aside className="flex flex-[1_1_18rem] flex-col gap-5 self-start bg-side p-6">
          <h2 className="text-xl font-semibold">What happens next</h2>
          <ol className="flex list-decimal flex-col gap-2 pl-5 text-soft">
            <li>{about.name} {version} is downloaded</li>
            <li>The right Java is added if the laptop doesn't have it</li>
            {pack && <li>The pack is unpacked. Its own scripts are never run</li>}
            {(type === 'forge' || type === 'neoforge' || type === 'arclight') && <li>{about.name} is installed, which takes a minute or two</li>}
            <li>Want datapacks that change the land? Add them under Datapacks now, before the world exists</li>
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
