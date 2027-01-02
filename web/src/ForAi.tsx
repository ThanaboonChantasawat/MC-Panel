import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import type { ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { Button, copyText, Problem } from './ui.tsx'

/** Copies what went wrong as one text for an AI chat. The panel itself sends nothing anywhere */
export function ForAi({ server }: { server: ServerInfo }) {
  const [text, setText] = useState('')
  const [copied, setCopied] = useState(false)
  const copy = async (t: string) => setCopied(await copyText(t))
  const make = useMutation({
    mutationFn: () => api.report(server.id),
    onSuccess: async (r) => {
      setText(r.text)
      await copy(r.text)
    },
  })
  const r = make.data
  return (
    <section aria-label="Copy for AI" className="flex flex-col gap-3 pb-4">
      <div className="flex flex-wrap items-center gap-4">
        <Button disabled={make.isPending} onClick={() => make.mutate()}>{make.isPending ? 'Reading the log' : 'Copy for AI'}</Button>
        <p aria-live="polite" className={`min-w-0 flex-[1_1_16rem] ${r && copied ? 'text-good' : 'text-dim'}`}>
          {!r ? 'Copies the errors and facts about this server, to paste into an AI chat.'
            : !copied ? "Not copied yet. Open the text below and press Copy."
            : `Copied, with ${r.crashed ? 'the crash and ' : ''}${r.errors ? `${r.errors} ${r.errors === 1 ? 'error' : 'errors'}` : 'no errors'}. Paste it into an AI chat.`}
        </p>
      </div>
      <Problem>{make.error?.message}</Problem>
      {r && (
        <details>
          <summary className="min-h-11 cursor-pointer py-2.5 text-soft">See or change what is copied</summary>
          <p className="pb-2 text-dim">IP addresses, passwords and chat are taken out. Names of players can still be in it.</p>
          <textarea aria-label="Text for the AI" className="field h-72 font-mono text-sm" value={text} onChange={(e) => { setText(e.target.value); setCopied(false) }} spellCheck={false} />
          <Button className="mt-3" onClick={() => copy(text)}>Copy</Button>
        </details>
      )}
    </section>
  )
}
