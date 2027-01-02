import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { MAX_MOD_BYTES, type ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { DropBox } from './drop.tsx'
import { bytes } from './format.ts'
import { FindOnModrinth, Suggested } from './Modrinth.tsx'
import { UnneededMods } from './Unneeded.tsx'
import { matches, Problem, SearchBox } from './ui.tsx'

interface Upload {
  key: number
  file: string
  /** 0 to 100 while sending, then the outcome */
  percent: number
  state: 'waiting' | 'sending' | 'added' | 'failed'
  text: string
}

let nextKey = 0

/** both: this is the plugins folder of a server that has mods too */
export function ModsTab({ server, both = false }: { server: ServerInfo; both?: boolean }) {
  const client = useQueryClient()
  const plugins = both || server.type === 'paper'
  const word = plugins ? 'plugin' : 'mod'
  const off = server.status === 'stopped'
  const key = ['mods', server.id, both]
  const mods = useQuery({ queryKey: key, queryFn: () => api.mods(server.id, both) })
  const [uploads, setUploads] = useState<Upload[]>([])
  const [note, setNote] = useState('')
  const [search, setSearch] = useState('')
  const line = useRef<Promise<void>>(Promise.resolve())

  const refresh = () => client.invalidateQueries({ queryKey: key })
  const flip = useMutation({
    mutationFn: (m: { file: string; name: string; on: boolean }) => api.setMod(server.id, both, m.file, m.on),
    onSuccess: (r, m) => setNote(r.turnedOff.length ? `${m.name} is on. ${r.turnedOff.join(', ')} was turned off, because it is the same ${word}.` : ''),
    onSettled: refresh,
  })

  const add = (files: File[]) => {
    const jobs = files.map((file) => ({ file, up: { key: nextKey++, file: file.name, percent: 0, state: 'waiting', text: 'Waiting' } as Upload }))
    setUploads((now) => [...now.filter((u) => u.state !== 'added'), ...jobs.map((j) => j.up)])
    for (const { file, up } of jobs) {
      const change = (next: Partial<Upload>) => setUploads((now) => now.map((u) => (u.key === up.key ? { ...u, ...next } : u)))
      // One at a time, so two versions of the same mod dropped together are noticed
      line.current = line.current.then(async () => {
        // Said before sending, so a big Server Pack is not uploaded only to be refused
        if (/\.zip$/i.test(file.name)) return change({ state: 'failed', text: 'This is a .zip. Only .jar files can be added here for now.' })
        if (file.size > MAX_MOD_BYTES) return change({ state: 'failed', text: `This file is larger than ${MAX_MOD_BYTES / 1024 ** 2} MB, so it was not added.` })
        change({ state: 'sending', text: 'Sending' })
        try {
          const r = await api.addMod(server.id, both, file, (percent) => change({ percent, text: percent < 100 ? `${percent}%` : 'Checking' }))
          const more = [
            r.turnedOff.length > 0 && `${r.turnedOff.join(', ')} was turned off, because it is the same ${word}.`,
            r.clientOnly && 'It is made only for the players’ own game, so the server may not need it.',
            r.unknown && 'It does not say what it is, so it may be a library for other mods.',
          ].filter(Boolean)
          change({ state: 'added', text: ['Added.', ...more].join(' ') })
        } catch (e) {
          change({ state: 'failed', text: (e as Error).message })
        }
        await refresh()
      })
    }
  }

  const shown = (mods.data ?? []).filter((m) => matches(search, m.name, m.file))

  return (
    <div className="flex flex-col gap-6">
      <DropBox
        title={off ? 'Drop .jar files here' : `Stop the server to change ${word}s`} help={off ? 'They are used the next time the server starts.' : 'It keeps these files open while it is on.'}
        accept=".jar" many disabled={!off} onFiles={(files) => (off ? add(files) : setNote('Stop the server first, then drop the files again.'))}
      />

      {uploads.length > 0 && (
        <ul aria-live="polite" className="flex flex-col gap-2 bg-side p-5">
          {uploads.map((u) => (
            <li key={u.key} className="wrap-anywhere">
              <span className="font-semibold">{u.file}</span>{' '}
              <span className={u.state === 'failed' ? 'text-bad-ink' : u.state === 'added' ? 'text-good' : 'text-dim'}>{u.text}</span>
            </li>
          ))}
        </ul>
      )}
      <Problem>{flip.error?.message ?? mods.error?.message}</Problem>
      <p aria-live="polite" className="text-soft empty:hidden">{note}</p>

      {mods.data?.length === 0 && <p className="text-dim">No {word}s yet.</p>}
      {!!mods.data?.length && (
        <section aria-label={plugins ? 'Plugins' : 'Mods'}>
          <SearchBox label={`Search these ${word}s`} value={search} onChange={setSearch} />
          <p aria-live="polite" className="pt-3 pb-2 text-dim">{search.trim() && `${shown.length} found. `}{mods.data.filter((m) => m.on).length} on, {mods.data.filter((m) => !m.on).length} off</p>
          <ul>
            {shown.map((m) => (
              <li key={m.file} className="flex items-center gap-4 border-b border-raised py-2.5">
                <span className="min-w-0 flex-1 wrap-anywhere">
                  <span className={`font-medium ${m.on ? '' : 'text-dim'}`}>{m.name}</span>
                  <span className="block text-[15px] text-dim">{[m.version, bytes(m.size)].filter(Boolean).join(', ')}</span>
                  {m.madeFor && <span className="block text-[15px] text-bad-ink">Made for {m.madeFor}, so it will not load here</span>}
                  {m.clientOnly && <span className="block text-[15px] text-dim">Only for the players’ own game</span>}
                </span>
                <button
                  type="button" role="switch" aria-checked={m.on} aria-label={m.name} disabled={!off || flip.isPending}
                  onClick={() => flip.mutate({ file: m.file, name: m.name, on: !m.on })}
                  className={`min-h-11 w-18 shrink-0 font-semibold disabled:cursor-not-allowed disabled:opacity-60 ${m.on ? 'bg-good text-good-ink' : 'bg-raised'}`}
                >
                  {m.on ? 'On' : 'Off'}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!plugins && !!mods.data?.some((m) => m.on) && <UnneededMods server={server} />}
      {mods.data && !both && <Suggested server={server} installed={mods.data.map((m) => m.name)} />}
      <FindOnModrinth server={server} what={both ? 'plugin' : 'mod'} word={word} />
      <p className="text-dim">
        {plugins
          ? 'Players do not need to install plugins. A backup is made before the first change after playing, so you can go back.'
          : 'Most mods must also be in each player’s own game, in the same version. Turning off a mod that adds blocks or items removes them from the world. A backup is made before the first change after playing, so you can go back.'}
      </p>
    </div>
  )
}
