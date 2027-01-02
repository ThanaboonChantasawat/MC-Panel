import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useDeferredValue, useEffect, useState } from 'react'
import type { ConfigFile, ConfigFound, ConfigItem, ConfigWhen, ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { Button, Problem } from './ui.tsx'

const WHEN: Record<ConfigWhen, string> = { now: 'Applies now', maybe: 'May apply now', restart: 'Needs restart' }
type Value = string | number | boolean

const group = (file: string) =>
  file === 'server.properties' || !file.includes('/') ? 'Server' : file.startsWith('plugins/') ? 'Plugins' : /\/serverconfig\//.test(file) ? 'This world' : file.startsWith('kubejs/') ? 'KubeJS' : 'Mods'
const title = (file: string) => (file === 'server.properties' ? 'Minecraft server' : file.split('/').at(-1)!.replace(/\.[a-z0-9]+$/i, ''))
const spaced = (key: string) => {
  const s = key.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[-_.]+/g, ' ').toLowerCase()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/** Folders between the top one and the file */
const folders = (file: string) => file.split('/').slice(1, -1).join('/')
/** Whose file it is, unless its own name says so already */
const owner = (f: { file: string; mod: string | null }) => {
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  return f.mod && plain(f.mod) !== plain(title(f.file)) ? f.mod : folders(f.file)
}

type Entry = NonNullable<ConfigFile['entries']>[number]

function Field({ entry: e, value, onChange }: { entry: Entry; value: Value | undefined; onChange: (v: Value | undefined) => void }) {
  const now = value ?? e.value
  const box = 'min-h-11 w-full border-2 border-edge bg-well px-3'
  const id = `f-${e.id}`
  if (e.kind === 'switch') {
    return (
      <button id={id} type="button" role="switch" aria-checked={now === true} onClick={() => onChange(!now)} className={`min-h-11 w-18 font-semibold ${now ? 'bg-good text-good-ink' : 'bg-raised'}`}>
        {now ? 'On' : 'Off'}
      </button>
    )
  }
  if (e.kind === 'choice') return <select id={id} className={box} value={String(now)} onChange={(x) => onChange(x.target.value)}>{e.options!.map((o) => <option key={o}>{o}</option>)}</select>
  if (e.kind === 'number') {
    return <input id={id} className={box} type="number" step="any" min={e.min} max={e.max} value={Number.isNaN(now) ? '' : String(now)} onChange={(x) => onChange(x.target.value === '' ? NaN : Number(x.target.value))} />
  }
  return <input id={id} className={box} type={e.secret ? 'password' : 'text'} autoComplete="off" value={String(now)} placeholder={e.secret ? 'Hidden. Type to replace it' : ''} onChange={(x) => onChange(e.secret && x.target.value === '' ? undefined : x.target.value)} />
}

function Editor({ server, item, focus }: { server: ServerInfo; item: ConfigItem; focus: string | null }) {
  const client = useQueryClient()
  const [asText, setAsText] = useState(false)
  const key = ['config', server.id, item.file, asText]
  const data = useQuery({ queryKey: key, queryFn: () => api.config(server.id, item.file, asText), refetchOnWindowFocus: false })
  const [edits, setEdits] = useState<Record<string, Value>>({})
  const [text, setText] = useState<string | null>(null)
  const [find, setFind] = useState('')
  const [note, setNote] = useState('')
  const on = server.status !== 'stopped'
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ['config', server.id, item.file] })
    void client.invalidateQueries({ queryKey: ['configs', server.id] })
  }
  // Waiting changes are written when the server stops
  useEffect(() => void refresh(), [on])

  const save = useMutation({
    mutationFn: () => api.saveConfig(server.id, item.file, text !== null ? { hash: data.data!.hash, text } : { hash: data.data!.hash, changes: Object.entries(edits).map(([id, value]) => ({ id, value })) }),
    onSuccess: async (r) => {
      setNote(!on ? 'Saved. It is used the next time the server starts.' : r.waits ? 'Saved. It is written once the server stops, and used after a restart.' : item.when === 'maybe' ? 'Saved. The mod decides whether it uses this now or after a restart.' : 'Saved, and used right away.')
      setEdits({})
      setText(null)
      await refresh()
    },
  })
  const undo = useMutation({ mutationFn: () => api.undoConfig(server.id, item.file), onSuccess: async () => { setNote('Put back the version from before.'); setEdits({}); setText(null); await refresh() } })
  const restart = useMutation({ mutationFn: () => api.act(server.id, 'restart') })
  const d = data.data
  const list = d?.entries ?? []
  const words = find.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = list.filter((e) => words.every((w) => `${e.label ?? ''} ${spaced(e.key)} ${e.key} ${e.section} ${e.help ?? ''}`.toLowerCase().includes(w)))
  const changed = text !== null ? text !== d?.text : Object.keys(edits).length > 0
  const bad = Object.values(edits).some((v) => typeof v === 'number' && Number.isNaN(v))
  const form = !!d?.entries && !asText

  useEffect(() => {
    if (focus && d) document.getElementById(`f-${focus}`)?.scrollIntoView({ block: 'center' })
  }, [focus, !!d])

  return (
    <section aria-label={item.file} className="flex min-w-0 flex-[3_1_24rem] flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-head text-2xl font-bold wrap-anywhere">{title(item.file)}</h2>
          {item.mod && <p className="text-soft">From {item.mod}</p>}
          <p className="font-mono text-sm text-dim wrap-anywhere">{item.file}</p>
        </div>
        {d && (d.entries || asText) && d.format !== 'text' && !d.problem && (
          <div className="flex gap-1">
            {(['Form', 'Text'] as const).map((m) => (
              <button key={m} type="button" aria-pressed={(m === 'Text') === asText} disabled={changed} onClick={() => setAsText(m === 'Text')} className="min-h-11 px-4 font-semibold text-dim disabled:cursor-not-allowed aria-pressed:bg-raised aria-pressed:text-ink">{m}</button>
            ))}
          </div>
        )}
      </div>
      <Problem>{data.error?.message ?? d?.problem}</Problem>
      {d?.held && (
        <div className="flex flex-wrap items-center gap-4 bg-side p-4">
          <p className="flex-[1_1_16rem] text-play">Changes to this file are waiting for the server to stop.</p>
          {server.status === 'running' && <Button disabled={restart.isPending} onClick={() => restart.mutate()}>Restart now</Button>}
        </div>
      )}
      {form && (
        <>
          {list.length > 12 && <input type="search" aria-label="Search this file" placeholder="Search this file" className="field mt-0" value={find} onChange={(e) => setFind(e.target.value)} />}
          <ul>
            {shown.slice(0, 400).map((e, i) => (
              <li key={e.id}>
                {e.section && e.section !== shown[i - 1]?.section && <h3 className="pt-5 pb-1 font-semibold text-dim">{e.section.split(' / ').map(spaced).join(' / ')}</h3>}
                <div className="flex flex-wrap items-center gap-x-8 gap-y-2 border-b border-raised py-3">
                  <label htmlFor={`f-${e.id}`} className="min-w-0 flex-[2_1_16rem] wrap-anywhere">
                    <span className="font-medium">{e.label ?? spaced(e.key)}</span>
                    {e.help && <span className="block text-[15px] text-dim">{e.help}</span>}
                    {e.kind === 'number' && (e.min !== undefined || e.max !== undefined) && <span className="block text-[15px] text-dim">{e.min !== undefined && e.max !== undefined ? `${e.min} to ${e.max}` : e.min !== undefined ? `${e.min} or more` : `${e.max} or less`}</span>}
                  </label>
                  <span className="flex flex-[1_1_12rem] items-center gap-4">
                    <Field entry={e} value={edits[e.id]} onChange={(v) => { setNote(''); setEdits((now) => { const { [e.id]: _, ...rest } = now; return v === undefined || v === e.value ? rest : { ...rest, [e.id]: v } }) }} />
                  </span>
                  <span className="w-28 text-right text-sm text-dim">
                    {e.id in edits ? <button type="button" className="min-h-11 text-play underline" onClick={() => setEdits(({ [e.id]: _, ...rest }) => rest)}>Undo</button> : on ? WHEN[e.when] : ''}
                  </span>
                </div>
              </li>
            ))}
          </ul>
          {shown.length === 0 && <p className="text-dim">{list.length ? 'Nothing matches that search. Try a shorter word.' : 'This file has no simple settings. Open it as text.'}</p>}
        </>
      )}
      {d && !form && <textarea aria-label={`Text of ${item.file}`} spellCheck={false} className="min-h-[28rem] w-full border-2 border-edge bg-well p-4 font-mono text-sm leading-relaxed" value={text ?? d.text} onChange={(e) => { setNote(''); setText(e.target.value) }} />}
      <Problem>{save.error?.message ?? undo.error?.message ?? restart.error?.message}</Problem>
      {d && (
        <div className="sticky bottom-0 flex flex-wrap items-center gap-3 border-t border-raised bg-page py-4">
          <Button look="play" disabled={!changed || bad || save.isPending} onClick={() => save.mutate()}>{text === null && Object.keys(edits).length > 1 ? `Save ${Object.keys(edits).length} changes` : 'Save'}</Button>
          {changed && <Button onClick={() => { setEdits({}); setText(null); save.reset() }}>Cancel</Button>}
          {!changed && (d.undo || d.held) && <Button disabled={undo.isPending} onClick={() => undo.mutate()}>{d.held ? 'Drop waiting changes' : 'Undo last save'}</Button>}
          <p aria-live="polite" className="flex-[1_1_14rem] text-soft">{note}</p>
        </div>
      )}
    </section>
  )
}

/** The settings that were found in one file, under the name of its mod */
function Found({ found: f, open }: { found: ConfigFound; open: (file: string, focus: string | null) => void }) {
  return (
    <section aria-label={f.mod ?? title(f.file)}>
      <button type="button" className="min-h-11 w-full bg-side px-4 py-2 text-left" onClick={() => open(f.file, null)}>
        <span className="block font-semibold wrap-anywhere">{f.mod ?? title(f.file)}</span>
        <span className="block font-mono text-sm text-dim wrap-anywhere">{f.file}</span>
      </button>
      <ul>
        {f.hits.map((h, i) => (
          <li key={i}>
            <button type="button" className="flex min-h-14 w-full flex-wrap items-center gap-x-6 border-b border-raised px-4 py-2 text-left" onClick={() => open(f.file, h.id)}>
              <span className="min-w-0 flex-[2_1_14rem] wrap-anywhere"><span className="font-medium">{h.id ? spaced(h.name) : h.name}</span>{h.section && <span className="block text-sm text-dim">{h.section.split(' / ').map(spaced).join(' / ')}</span>}</span>
              <span className="text-soft wrap-anywhere">{h.value}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function ConfigsTab({ server }: { server: ServerInfo }) {
  const files = useQuery({ queryKey: ['configs', server.id], queryFn: () => api.configs(server.id) })
  const [picked, setPicked] = useState<{ file: string; focus: string | null }>({ file: 'server.properties', focus: null })
  const [q, setQ] = useState('')
  const late = useDeferredValue(q.trim())
  const hits = useQuery({ queryKey: ['config-search', server.id, late], queryFn: () => api.searchConfigs(server.id, late), enabled: late.length > 1 })
  const list = files.data ?? []
  const named = (hits.data ?? []).filter((f) => f.named)
  const inside = (hits.data ?? []).filter((f) => !f.named)
  const open = (file: string, focus: string | null) => { setPicked({ file, focus }); setQ('') }
  const settings = <div className="flex flex-col gap-6">{inside.map((f) => <Found key={f.file} found={f} open={open} />)}</div>
  const item = list.find((f) => f.file === picked.file) ?? list[0]
  const groups = [...new Set(['Server', 'This world', 'Mods', 'Plugins', 'KubeJS'])].map((g) => [g, list.filter((f) => group(f.file) === g)] as const).filter(([, l]) => l.length)

  return (
    <div className="flex flex-col gap-6">
      <input type="search" aria-label="Search every file" placeholder="Search for a mod or a setting, such as waystones, or waystones cooldown" className="field mt-0" value={q} onChange={(e) => setQ(e.target.value)} />
      <Problem>{files.error?.message ?? hits.error?.message}</Problem>
      {late.length > 1 ? (
        <div role="region" aria-label="Search results" className="flex flex-col gap-6">
          {hits.isPending && <p className="text-dim">Searching</p>}
          {hits.data?.length === 0 && <p className="text-dim">Nothing matches that search. Try a shorter word.</p>}
          {named.length > 0 && (
            <ul className="flex flex-col gap-2">
              {named.map((f) => (
                <li key={f.file}>
                  <button type="button" className="min-h-14 w-full bg-raised px-4 py-2 text-left" onClick={() => open(f.file, null)}>
                    <span className="block font-semibold wrap-anywhere">{f.mod && owner(f) === f.mod ? `${f.mod}: ${title(f.file)}` : title(f.file)}</span>
                    <span className="block font-mono text-sm text-dim wrap-anywhere">{f.file}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {inside.length > 0 && (named.length ? (
            <details key={late}>
              <summary className="flex min-h-11 cursor-pointer items-center text-soft underline">Also mentioned in {inside.length} other {inside.length === 1 ? 'file' : 'files'}</summary>
              <div className="pt-3">{settings}</div>
            </details>
          ) : settings)}
        </div>
      ) : (
        <div className="flex flex-wrap gap-x-10 gap-y-8">
          <nav aria-label="Settings files" className="max-h-72 flex-[1_1_14rem] self-start overflow-y-auto bg-side p-3 lg:max-h-[70vh]">
            {list.length === 0 && <p className="p-2 text-dim">{files.isPending ? 'Looking for files' : 'Start the server once, and its settings show up here.'}</p>}
            {groups.map(([g, l]) => (
              <div key={g}>
                <h2 className="px-2 pt-3 pb-1 text-sm font-semibold text-dim">{g}</h2>
                {l.map((f) => (
                  <button key={f.file} type="button" aria-pressed={f.file === item?.file} onClick={() => setPicked({ file: f.file, focus: null })} className="flex min-h-11 w-full items-center justify-between gap-2 px-2 py-1.5 text-left aria-pressed:bg-raised">
                    <span className="min-w-0"><span className="block truncate">{title(f.file)}</span>{owner(f) && <span className="block truncate text-xs text-dim">{owner(f)}</span>}</span>
                    {f.held && <span className="shrink-0 text-sm text-play">Waiting</span>}
                  </button>
                ))}
              </div>
            ))}
          </nav>
          {item && <Editor key={item.file} server={server} item={item} focus={picked.focus} />}
        </div>
      )}
    </div>
  )
}
