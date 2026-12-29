import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent, type ReactNode } from 'react'
import type { Item, Machine, PlayerInfo, ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { when } from './format.ts'
import { FriendsGuide } from './Friends.tsx'
import { Button, Problem } from './ui.tsx'

const MODES = ['survival', 'creative', 'adventure', 'spectator']
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

function Items({ items, empty }: { items: Item[]; empty: string }) {
  if (!items.length) return <p className="text-dim">{empty}</p>
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(13rem,100%),1fr))] gap-1">
      {items.map((i, n) => (
        <li key={n} className="flex min-h-12 items-center justify-between gap-3 bg-well px-3 py-2">
          <span className="min-w-0 wrap-anywhere">
            <span className={i.enchanted ? 'text-good' : ''}>{i.called ? `"${i.called}"` : i.name}</span>
            {(i.called || i.from || i.enchanted || i.holds > 0) && <span className="block text-sm text-dim">{[i.called && i.name, i.from, i.enchanted && 'enchanted', i.holds > 0 && `${i.holds} items inside`].filter(Boolean).join(', ')}</span>}
          </span>
          <span className="shrink-0 text-dim">{i.count}</span>
        </li>
      ))}
    </ul>
  )
}

const Fact = ({ name, children }: { name: string; children: ReactNode }) => <div><dt className="text-sm text-dim">{name}</dt><dd className="font-medium">{children}</dd></div>

function LostItems({ server, player }: { server: ServerInfo; player: PlayerInfo }) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState<string | null>(null)
  const points = useQuery({ queryKey: ['points', server.id, player.uuid], queryFn: () => api.playerPoints(server.id, player.uuid), enabled: open })
  const give = useMutation({
    mutationFn: () => api.giveBack(server.id, player.uuid, picked!),
    onSuccess: () => { setPicked(null); setOpen(false); void client.invalidateQueries({ queryKey: ['player', server.id, player.uuid] }) },
  })
  const p = points.data?.find((x) => x.backup === picked)
  return (
    <section className="flex flex-col gap-3 border-t border-raised pt-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">Get lost items back</h3>
        {!open && <Button disabled={player.online} onClick={() => { give.reset(); setOpen(true) }}>Look in backups</Button>}
      </div>
      {player.online && <p className="text-dim">Only while they are not on the server.</p>}
      {give.isSuccess && !open && <p aria-live="polite" className="text-good">Done. {player.name} has the items from that backup the next time they join.</p>}
      <Problem>{points.error?.message ?? give.error?.message}</Problem>
      {open && points.isPending && <p className="text-dim">Looking through the backups</p>}
      {open && points.data?.length === 0 && <p className="text-dim">No backup has anything of {player.name} yet.</p>}
      {open && !!points.data?.length && (
        <div className="flex flex-wrap gap-2">
          {points.data.map((x) => (
            <button key={x.backup} type="button" aria-pressed={x.backup === picked} onClick={() => setPicked(x.backup)} className="min-h-14 bg-raised px-4 py-2 text-left aria-pressed:bg-play aria-pressed:text-page">
              <span className="block font-medium">{when(x.made)}</span><span className="block text-sm">{x.items.length} stacks, level {x.level ?? 0}</span>
            </button>
          ))}
        </div>
      )}
      {p && (
        <div className="flex flex-col gap-4 bg-side p-4">
          <p className="font-medium">Carried then, {p.name === 'Automatic' ? 'in the automatic backup' : `in "${p.name}"`}</p>
          <Items items={p.items} empty="Nothing" />
          {p.ender.length > 0 && <><p className="font-medium">In the ender chest</p><Items items={p.ender} empty="" /></>}
          <p className="text-soft">This replaces everything {player.name} has now, also their place in the world, level and health. Items that still lie on the ground or in a grave can end up doubled. Backpacks and other things that mods keep elsewhere may not come back.</p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => { setPicked(null); setOpen(false) }}>Cancel</Button>
            <Button look="play" disabled={give.isPending || !!server.job} onClick={() => give.mutate()}>Give these back</Button>
          </div>
        </div>
      )}
    </section>
  )
}

function Player({ server, player: p, others }: { server: ServerInfo; player: PlayerInfo; others: PlayerInfo[] }) {
  const client = useQueryClient()
  const [asking, setAsking] = useState(false)
  const [reason, setReason] = useState('')
  const data = useQuery({ queryKey: ['player', server.id, p.uuid, p.online], queryFn: () => api.player(server.id, p.uuid), refetchInterval: p.online ? 10_000 : false })
  const act = useMutation({
    mutationFn: ({ what, more }: { what: string; more?: string }) => api.playerAct(server.id, p.uuid, what, more),
    onSettled: () => { setAsking(false); void client.invalidateQueries({ queryKey: ['players', server.id] }); void client.invalidateQueries({ queryKey: ['player', server.id, p.uuid] }) },
  })
  const d = data.data
  const change = server.status === 'stopped' || server.status === 'running'
  const flag = (on: boolean, yes: string, no: string, what: [string, string]) => (
    <Button look={on ? 'good' : 'plain'} aria-pressed={on} disabled={!change || act.isPending} onClick={() => act.mutate({ what: on ? what[1] : what[0] })}>{on ? yes : no}</Button>
  )
  return (
    <section aria-label={p.name} className="flex min-w-0 flex-[2_1_22rem] flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-head text-2xl font-bold wrap-anywhere">{p.name}</h2>
          <p className={p.online ? 'text-good' : 'text-dim'}>{p.online ? (d?.pos ? `${d.place}, ${d.pos.join(' ')}` : 'Playing now') : p.seen ? `Last seen ${when(p.seen)}` : 'Has not joined yet'}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {flag(p.op, 'Operator', 'Make operator', ['op', 'deop'])}
          {flag(p.invited, 'Invited', 'Invite', ['invite', 'uninvite'])}
        </div>
      </div>
      <Problem>{act.error?.message ?? data.error?.message}</Problem>
      {p.banned && <div className="flex flex-wrap items-center gap-4 bg-side p-4"><p className="flex-1 text-bad-ink">Banned: {p.banned}</p><Button disabled={!change || act.isPending} onClick={() => act.mutate({ what: 'unban' })}>Let them back in</Button></div>}
      {d?.at && (
        <dl className="flex flex-wrap gap-x-10 gap-y-3 bg-side p-5">
          {d.health !== null && <Fact name="Health">{d.health} of 20</Fact>}
          {d.food !== null && <Fact name="Food">{d.food} of 20</Fact>}
          {d.level !== null && <Fact name="Level">{d.level}</Fact>}
          <Fact name="Played">{d.stats.hours} h</Fact>
          <Fact name="Deaths">{d.stats.deaths}</Fact>
          <Fact name="Mobs killed">{d.stats.mobs}</Fact>
        </dl>
      )}
      {p.online && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-2 text-soft">Game mode</span>
            {MODES.map((m) => <button key={m} type="button" aria-pressed={d?.mode === m} disabled={act.isPending} onClick={() => act.mutate({ what: 'mode', more: m })} className="min-h-11 bg-raised px-4 aria-pressed:bg-good aria-pressed:text-good-ink">{cap(m)}</button>)}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-2 text-soft">Take them to</span>
            <Button disabled={act.isPending} onClick={() => act.mutate({ what: 'tp', more: 'spawn' })}>World start</Button>
            {others.map((o) => <Button key={o.uuid} disabled={act.isPending} onClick={() => act.mutate({ what: 'tp', more: o.uuid })}>{o.name}</Button>)}
          </div>
        </div>
      )}
      {d?.at && (
        <div className="flex flex-col gap-3">
          <h3 className="font-semibold">{p.online ? 'Carrying' : 'Carried when they left'}</h3>
          <Items items={d.items} empty="Nothing" />
          {d.ender.length > 0 && <><h3 className="font-semibold">In the ender chest</h3><Items items={d.ender} empty="" /></>}
        </div>
      )}
      {(p.seen || p.online) && <LostItems server={server} player={p} />}
      {!p.banned && (
        <section className="flex flex-wrap items-center gap-2 border-t border-raised pt-5">
          {asking ? (
            <form className="flex w-full flex-wrap items-end gap-3 bg-side p-4" onSubmit={(e) => { e.preventDefault(); act.mutate({ what: 'ban', more: reason }) }}>
              <label className="flex-[1_1_14rem] font-semibold">Reason, which {p.name} can see<input className="field" maxLength={100} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Optional" /></label>
              <Button onClick={() => setAsking(false)}>Cancel</Button>
              <Button type="submit" look="bad" disabled={act.isPending}>Ban {p.name}</Button>
            </form>
          ) : (
            <>
              {p.online && <Button disabled={act.isPending} onClick={() => act.mutate({ what: 'kick' })}>Kick</Button>}
              <Button disabled={!change} onClick={() => setAsking(true)}>Ban</Button>
            </>
          )}
        </section>
      )}
    </section>
  )
}

export function PlayersTab({ server, machine }: { server: ServerInfo; machine?: Machine }) {
  const client = useQueryClient()
  const who = server.online.map((o) => o.uuid).join()
  const data = useQuery({ queryKey: ['players', server.id, server.status, who], queryFn: () => api.players(server.id), placeholderData: (old) => old })
  const [show, setShow] = useState<'Everyone' | 'Invited' | 'Banned'>('Everyone')
  const [picked, setPicked] = useState<string | null>(null)
  const [name, setName] = useState('')
  const refresh = () => client.invalidateQueries({ queryKey: ['players', server.id] })
  const invite = useMutation({ mutationFn: () => api.invite(server.id, name), onSuccess: () => { setName(''); setShow('Invited') }, onSettled: refresh })
  const only = useMutation({ mutationFn: (on: boolean) => api.inviteOnly(server.id, on), onSettled: refresh })
  const d = data.data
  const all = d?.players ?? []
  const list = all.filter((p) => (show === 'Everyone' ? !p.banned : show === 'Invited' ? p.invited : p.banned))
  const current = list.find((p) => p.uuid === picked) ?? list[0]
  const steady = server.status === 'stopped' || server.status === 'running'
  const submit = (e: FormEvent) => {
    e.preventDefault()
    invite.mutate()
  }
  return (
    <div className="flex flex-col gap-8">
      {d && (
        <div className="flex flex-wrap items-center gap-4 bg-side p-5">
          <p className="flex-[1_1_16rem]">{d.inviteOnly ? 'Only invited players and operators can join.' : <span className="text-play">Anyone who knows the address can join.</span>}</p>
          <Button look={d.inviteOnly ? 'plain' : 'play'} disabled={!steady || only.isPending} onClick={() => only.mutate(!d.inviteOnly)}>{d.inviteOnly ? 'Let anyone join' : 'Only let invited players in'}</Button>
        </div>
      )}
      <Problem>{data.error?.message ?? only.error?.message}</Problem>
      <div className="flex flex-wrap gap-x-10 gap-y-8">
        <div className="flex flex-[1_1_15rem] flex-col gap-4 self-start">
          <div className="flex gap-1">
            {(['Everyone', 'Invited', 'Banned'] as const).map((t) => <button key={t} type="button" aria-pressed={show === t} onClick={() => setShow(t)} className="min-h-11 px-4 font-semibold text-dim aria-pressed:bg-raised aria-pressed:text-ink">{t}</button>)}
          </div>
          <ul className="flex max-h-96 flex-col overflow-y-auto">
            {list.map((p) => (
              <li key={p.uuid}>
                <button type="button" aria-pressed={p.uuid === current?.uuid} onClick={() => setPicked(p.uuid)} className="flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left aria-pressed:bg-raised">
                  <span aria-hidden="true" className={`size-3 shrink-0 ${p.online ? 'bg-good' : p.banned ? 'bg-bad' : 'bg-edge'}`} />
                  <span className="min-w-0"><span className="block truncate font-medium">{p.name}</span><span className="block text-sm text-dim">{p.banned ? 'Banned' : p.online ? 'Playing now' : p.seen ? 'Offline' : 'Has not joined yet'}{p.op && ', operator'}</span></span>
                </button>
              </li>
            ))}
            {d && !list.length && <li className="py-3 text-dim">Nobody here.</li>}
          </ul>
          <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
            <label className="flex-[1_1_9rem] font-semibold">Invite by player name<input className="field" maxLength={16} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} /></label>
            <Button type="submit" disabled={!name.trim() || !steady || invite.isPending}>Invite</Button>
          </form>
          <Problem>{invite.error?.message}</Problem>
          <p aria-live="polite" className="text-soft empty:hidden">{invite.data?.text}</p>
        </div>
        {current && <Player key={current.uuid} server={server} player={current} others={all.filter((o) => o.online && o.uuid !== current.uuid)} />}
      </div>
      <FriendsGuide server={server} machine={machine} inviteOnly={d?.inviteOnly ?? true} checksAccounts={d?.checksAccounts ?? true} />
    </div>
  )
}
