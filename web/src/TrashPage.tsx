import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from './api.ts'
import { bytes, when } from './format.ts'
import { TYPE_NAMES } from './ServerPage.tsx'
import { Button, Problem } from './ui.tsx'

export function TrashPage({ onBack, onOpen }: { onBack: () => void; onOpen: (id: string) => void }) {
  const client = useQueryClient()
  const [asking, setAsking] = useState('')
  const list = useQuery({ queryKey: ['trash'], queryFn: api.trash })
  const refresh = () => client.invalidateQueries({ queryKey: ['trash'] })
  const back = useMutation({ mutationFn: api.putBack, onSuccess: (s) => onOpen(s.id), onSettled: refresh })
  const gone = useMutation({ mutationFn: api.deleteForever, onSettled: () => { setAsking(''); void refresh() } })
  const busy = back.isPending || gone.isPending
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-5 py-8 md:px-10">
      <div>
        <button type="button" onClick={onBack} className="min-h-11 text-play underline">Back to servers</button>
        <h1 className="font-head text-4xl font-bold md:text-5xl">Trash</h1>
        <p className="mt-2 text-soft">Servers stay here until you delete them. Nothing leaves by itself.</p>
      </div>
      <Problem>{list.error?.message ?? back.error?.message ?? gone.error?.message}</Problem>
      {list.isPending && <p className="text-dim">Looking at the sizes</p>}
      {list.data?.length === 0 && <p className="text-dim">Trash is empty.</p>}
      <ul>
        {list.data?.map((t) => (
          <li key={t.id} className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-raised py-4">
            <span className="min-w-0 flex-[1_1_16rem] wrap-anywhere">
              <span className="text-lg font-medium">{t.name}</span>
              <span className="block text-[15px] text-dim">{TYPE_NAMES[t.type]} {t.version}, {bytes(t.size)} with its backups. Moved here {when(t.at).toLowerCase()}</span>
              {asking === t.id && <span className="mt-1 block text-bad-ink">Delete "{t.name}", its world and all its backups ({bytes(t.size)}) forever? This cannot be undone.</span>}
            </span>
            <span className="flex flex-wrap gap-2">
              {asking === t.id ? (
                <>
                  <Button onClick={() => setAsking('')}>Keep it</Button>
                  <Button look="bad" disabled={busy} onClick={() => gone.mutate(t.id)}>{gone.isPending ? 'Deleting' : 'Yes, delete forever'}</Button>
                </>
              ) : (
                <>
                  <Button disabled={busy} onClick={() => setAsking(t.id)}>Delete forever</Button>
                  <Button look="play" disabled={busy} onClick={() => back.mutate(t.id)}>Put back</Button>
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
    </main>
  )
}
