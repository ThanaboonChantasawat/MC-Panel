import { useMutation, useQuery } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api } from './api.ts'
import { TYPE_NAMES } from './ServerPage.tsx'
import { Button, Problem } from './ui.tsx'

/** Walks through the laptop's folders to find a server that is already there */
export function ImportServer({ onMade, onBack }: { onMade: (id: string) => void; onBack: () => void }) {
  const [at, setAt] = useState('')
  const [typed, setTyped] = useState('')
  const [picked, setPicked] = useState('')
  const [name, setName] = useState('')
  const [eula, setEula] = useState(false)
  const list = useQuery({ queryKey: ['folders', at], queryFn: () => api.folders(at) })
  const found = useQuery({ queryKey: ['found', picked], queryFn: () => api.found(picked), enabled: !!picked })
  const add = useMutation({ mutationFn: () => api.importServer({ folder: picked, name: name || found.data!.name, eula }), onSuccess: (s) => onMade(s.id) })
  const open = (e: FormEvent) => {
    e.preventDefault()
    setAt(typed.trim())
  }
  const go = (p: string) => { setAt(p); setTyped(p) }
  const f = found.data
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-5 py-8 md:px-10">
      <div>
        <button type="button" onClick={onBack} className="min-h-11 text-play underline">Back to New server</button>
        <h1 className="font-head text-4xl font-bold md:text-5xl">Add a server you already have</h1>
        <p className="mt-2 text-soft">Pick its folder on the laptop. The files stay where they are.</p>
      </div>
      {picked ? (
        <section className="flex flex-col gap-5 bg-side p-6">
          <p className="font-mono text-[15px] wrap-anywhere text-soft">{picked}</p>
          {found.isPending && <p className="text-dim">Looking inside the folder</p>}
          <Problem>{found.error?.message ?? add.error?.message}</Problem>
          {f && (
            <>
              <p className="text-lg">{TYPE_NAMES[f.type]}{f.build ? ` ${f.build}` : ''} for Minecraft {f.version}{f.mods > 0 && `, with ${f.mods} mods`}</p>
              <label className="font-semibold">Name in the panel<input className="field" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder={f.name} /></label>
              {!f.eula && (
                <label className="flex gap-3">
                  <input type="checkbox" className="mt-0.5 size-5.5 shrink-0 accent-play" checked={eula} onChange={(e) => setEula(e.target.checked)} />
                  <span>I have read and accept the <a href="https://aka.ms/MinecraftEULA" target="_blank" rel="noreferrer" className="text-play underline">Minecraft EULA</a></span>
                </label>
              )}
              <p className="text-dim">Close the server first if it is running outside the panel.</p>
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => { setPicked(''); add.reset() }}>Pick another folder</Button>
            {f && <Button look="play" disabled={add.isPending || (!f.eula && !eula)} onClick={() => add.mutate()}>Add this server</Button>}
          </div>
        </section>
      ) : (
        <>
          <form onSubmit={open} className="flex flex-wrap items-end gap-3">
            <label className="flex-[1_1_16rem] font-semibold">Folder<input className="field font-mono" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="D:\minecraft" /></label>
            <Button type="submit">Open</Button>
            <Button look="play" disabled={!at} onClick={() => setPicked(at)}>Use this folder</Button>
          </form>
          <Problem>{list.error?.message}</Problem>
          <ul>
            {list.data && list.data.parent !== null && (
              <li className="border-b border-raised"><button type="button" className="min-h-12 w-full text-left text-play" onClick={() => go(list.data.parent!)}>Up one folder</button></li>
            )}
            {list.data?.folders.map((d) => (
              <li key={d.path} className="flex items-center gap-4 border-b border-raised">
                <button type="button" className="min-h-12 min-w-0 flex-1 text-left wrap-anywhere" onClick={() => go(d.path)}>{d.name}</button>
                {d.server && <Button look="play" className="my-1" onClick={() => setPicked(d.path)}>Pick this server</Button>}
              </li>
            ))}
            {list.data?.folders.length === 0 && <li className="py-3 text-dim">No folders in here.</li>}
          </ul>
        </>
      )}
    </main>
  )
}
