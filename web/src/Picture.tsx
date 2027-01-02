import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef } from 'react'
import type { ServerInfo } from '../../shared/types.ts'
import { api } from './api.ts'
import { Button, Problem } from './ui.tsx'

/** Cuts the middle out of any picture and makes it the one size the game takes */
async function fit(file: File): Promise<Blob> {
  const from = await createImageBitmap(file).catch(() => {
    throw new Error('This file could not be opened as a picture. Use a .png, .jpg or .webp.')
  })
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 64
  const side = Math.min(from.width, from.height)
  const draw = canvas.getContext('2d')!
  // Small pixel art stays sharp when it is made larger
  draw.imageSmoothingEnabled = side > 64
  draw.imageSmoothingQuality = 'high'
  draw.drawImage(from, (from.width - side) / 2, (from.height - side) / 2, side, side, 0, 0, 64, 64)
  from.close()
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('This picture could not be made smaller. Try another one.'))), 'image/png'))
}

/** The picture beside the server in everyone's server list */
export function Picture({ server }: { server: ServerInfo }) {
  const client = useQueryClient()
  const picker = useRef<HTMLInputElement>(null)
  const key = ['icon', server.id]
  const icon = useQuery({ queryKey: key, queryFn: () => api.icon(server.id) })
  const change = useMutation({
    mutationFn: async (file: File | null) => (file ? api.setIcon(server.id, await fit(file)) : api.removeIcon(server.id)),
    onSuccess: (r) => client.setQueryData(key, r),
  })
  const image = icon.data?.image
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-semibold">Picture in the server list</h2>
      <div className="flex flex-wrap items-center gap-5">
        {image ? <img src={image} alt="The picture now" width={64} height={64} className="size-16" /> : <span className="flex size-16 items-center justify-center border-2 border-dashed border-edge text-sm text-dim">None</span>}
        <p className="min-w-0 flex-[1_1_14rem] text-dim">Any picture works. The middle is cut out and made to fit.</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={change.isPending} onClick={() => picker.current?.click()}>{image ? 'Change picture' : 'Choose picture'}</Button>
          {image && <Button type="button" disabled={change.isPending} onClick={() => change.mutate(null)}>Remove</Button>}
        </div>
      </div>
      <input
        ref={picker} type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif" aria-label="Picture for the server"
        onChange={(e) => { const file = e.target.files?.[0]; if (file) change.mutate(file); e.target.value = '' }}
      />
      <Problem>{change.error?.message ?? icon.error?.message}</Problem>
      {change.isSuccess && <p aria-live="polite" className="text-good">{change.variables ? 'Saved.' : 'Removed.'} {server.status === 'stopped' ? 'Players see it the next time the server starts.' : 'Restart the server to show it to players.'}</p>}
    </section>
  )
}
