import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { MAX_MOD_BYTES, type ModInfo, type ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { DropBox } from './drop.tsx'
import { bytes } from './format.ts'
import { FindOnModrinth, Suggested } from './Modrinth.tsx'
import { UnneededMods } from './Unneeded.tsx'
import { Button, matches, Problem, SearchBox } from './ui.tsx'

interface Upload {
  key: number
  file: string
  /** 0 to 100 while sending, then the outcome */
  percent: number
  state: 'waiting' | 'sending' | 'added' | 'failed'
  text: string
}

const SHOW = { all: 'All', on: 'On', off: 'Off', client: 'Only for the players’ own game' }
type Show = keyof typeof SHOW
const fits = (show: Show, m: ModInfo) => show === 'all' || (show === 'client' ? m.clientOnly : m.on === (show === 'on'))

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

  const refresh = () => client.invalidateQueries({ queryKey: ['mods', server.id] })
  const flip = useMutation({
    mutationFn: (m: { file: string; name: string; on: boolean }) => api.setMod(server.id, both, m.file, m.on),
    onSuccess: (r, m) => setNote(r.turnedOff.length ? `${m.name} is on. ${r.turnedOff.join(', ')} was turned off, because it is the same ${word}.` : ''),
    onSettled: refresh,
  })

  const [asking, setAsking] = useState<string | null>(null)
  const leaving = useQuery({ queryKey: ['leaving', server.id, both, asking], queryFn: () => api.modLeaving(server.id, both, asking!), enabled: asking !== null, gcTime: 0, staleTime: 0 })
  const remove = useMutation({
    mutationFn: (m: { file: string; name: string }) => api.removeMod(server.id, both, m.file),
    onSuccess: (_, m) => setNote(`${m.name} was deleted.`),
    onSettled: () => { setAsking(null); void refresh() },
  })
  const busy = flip.isPending || remove.isPending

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

  const [picked, setPicked] = useState<Show>('all')
  const count = (s: Show) => (mods.data ?? []).filter((m) => fits(s, m)).length
  // A choice that has become empty is gone from the row of buttons
  const show = count(picked) ? picked : 'all'
  const shown = (mods.data ?? []).filter((m) => fits(show, m) && matches(search, m.name, m.file))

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
      <Problem>{flip.error?.message ?? remove.error?.message ?? mods.error?.message}</Problem>
      <p aria-live="polite" className="text-soft empty:hidden">{note}</p>

      {mods.data?.length === 0 && <p className="text-dim">No {word}s yet.</p>}
      {!!mods.data?.length && (
        <section aria-label={plugins ? 'Plugins' : 'Mods'}>
          <SearchBox label={`Search these ${word}s`} value={search} onChange={setSearch} />
          <div role="group" aria-label="Which to show" className="flex flex-wrap gap-2 pt-3 pb-2">
            {(Object.keys(SHOW) as Show[]).filter((s) => s === 'all' || count(s)).map((s) => (
              <button key={s} type="button" aria-pressed={show === s} onClick={() => setPicked(s)} className="min-h-11 bg-side px-4 font-semibold text-dim aria-pressed:bg-raised aria-pressed:text-ink">{SHOW[s]} ({count(s)})</button>
            ))}
          </div>
          <p aria-live="polite" className="pb-2 text-dim empty:hidden">{search.trim() && `${shown.length} found`}</p>
          <ul>
            {shown.map((m) => (
              <li key={m.file} className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-raised py-2.5">
                <span className="min-w-0 flex-1 wrap-anywhere">
                  <span className={`font-medium ${m.on ? '' : 'text-dim'}`}>{m.name}</span>
                  <span className="block text-[15px] text-dim">{[m.version, bytes(m.size)].filter(Boolean).join(', ')}</span>
                  {m.madeFor && <span className="block text-[15px] text-bad-ink">Made for {m.madeFor}, so it will not load here</span>}
                  {m.clientOnly && <span className="block text-[15px] text-dim">Only for the players’ own game</span>}
                </span>
                <Button aria-label={`Delete ${m.name}`} disabled={!off || busy} onClick={() => { setNote(''); flip.reset(); remove.reset(); setAsking(asking === m.file ? null : m.file) }}>Delete</Button>
                <button
                  type="button" role="switch" aria-checked={m.on} aria-label={m.name} disabled={!off || busy}
                  onClick={() => { remove.reset(); setAsking(null); flip.mutate({ file: m.file, name: m.name, on: !m.on }) }}
                  className={`min-h-11 w-18 shrink-0 font-semibold disabled:cursor-not-allowed disabled:opacity-60 ${m.on ? 'bg-good text-good-ink' : 'bg-raised'}`}
                >
                  {m.on ? 'On' : 'Off'}
                </button>
                {asking === m.file && (
                  <div role="group" aria-label={`Delete ${m.name}?`} className="flex basis-full flex-wrap items-center gap-3 bg-side p-4">
                    <div className="flex-[1_1_16rem]">
                      <p>Delete {m.name} from this server? To get it back, add the .jar again.</p>
                      {leaving.isFetching && <p className="text-dim">Checking what needs it</p>}
                      {!!leaving.data?.neededBy.length && <p className="text-bad-ink">{leaving.data.neededBy.join(', ')} cannot run without it, so the server may not start.</p>}
                      {leaving.data?.blocks && <p className="text-bad-ink">It seems to add blocks. They disappear from the world the next time the server starts.</p>}
                      {leaving.error && <p className="text-bad-ink">Could not check what needs it. {leaving.error.message}</p>}
                    </div>
                    <span className="flex flex-wrap gap-2">
                      <Button disabled={busy} onClick={() => setAsking(null)}>Cancel</Button>
                      <Button look="bad" disabled={!off || busy || leaving.isFetching} onClick={() => remove.mutate({ file: m.file, name: m.name })}>{remove.isPending ? 'Deleting' : 'Delete file'}</Button>
                    </span>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {!plugins && !!mods.data?.some((m) => m.on) && <UnneededMods server={server} />}
      {mods.data && !both && <Suggested server={server} />}
      <FindOnModrinth server={server} what={both ? 'plugin' : 'mod'} word={word} />
      <p className="text-dim">
        {plugins
          ? 'Players do not need to install plugins. A backup is made before the first change after playing, so you can go back.'
          : 'Most mods must also be in each player’s own game, in the same version. Turning off a mod that adds blocks or items removes them from the world. A backup is made before the first change after playing, so you can go back.'}
      </p>
    </div>
  )
}
