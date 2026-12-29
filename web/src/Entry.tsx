import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent, type ReactNode } from 'react'
import type { Session } from '../../shared/types.ts'
import { api } from './api.ts'
import { Button, Problem } from './ui.tsx'

function Frame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-6 px-6 py-10">
      <div>
        <p className="font-head text-xl font-bold text-play">mc-panel</p>
        <h1 className="font-head text-4xl font-bold">{title}</h1>
      </div>
      {children}
    </main>
  )
}

export function Entry({ session }: { session: Session }) {
  const client = useQueryClient()
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [folder, setFolder] = useState(session.defaultFolder ?? '')
  const [mismatch, setMismatch] = useState(false)
  const first = !session.setUp

  const go = useMutation({
    mutationFn: () => (first ? api.setup({ password, folder }) : api.login(password)),
    onSuccess: () => client.invalidateQueries({ queryKey: ['session'] }),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const differ = first && password !== again
    setMismatch(differ)
    if (!differ) go.mutate()
  }

  if (first && !session.canSetUp) {
    return (
      <Frame title="Almost there">
        <p className="text-soft">Finish the first setup on the laptop itself. Open this address there:</p>
        <p className="bg-well px-4 py-3 font-mono">http://localhost:{location.port || '80'}</p>
      </Frame>
    )
  }

  return (
    <Frame title={first ? 'Set up the panel' : 'Welcome back'}>
      <form onSubmit={submit} className="flex flex-col gap-5">
        <label className="font-semibold">
          {first ? 'Choose a password' : 'Password'}
          <input
            className="field" type="password" required autoFocus value={password} onChange={(e) => setPassword(e.target.value)}
            minLength={first ? 8 : undefined} autoComplete={first ? 'new-password' : 'current-password'}
          />
        </label>
        {first && (
          <>
            <label className="font-semibold">
              Type it again
              <input className="field" type="password" required value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" />
            </label>
            <label className="font-semibold">
              Where to keep servers
              <input className="field font-mono" required value={folder} onChange={(e) => setFolder(e.target.value)} spellCheck={false} />
              <span className="mt-1 block text-[15px] font-normal text-dim">Worlds can get large, so pick a drive with space. An SSD loads land faster.</span>
            </label>
            <p className="text-soft">Anyone with this password controls your servers. Use at least 8 characters, and not one you use elsewhere.</p>
          </>
        )}
        <Problem>{mismatch ? 'The two passwords are not the same.' : go.error?.message}</Problem>
        <Button type="submit" look="play" disabled={go.isPending} className="min-h-14 font-head text-xl">
          {first ? 'Finish setup' : 'Log in'}
        </Button>
      </form>
    </Frame>
  )
}
