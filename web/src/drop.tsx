import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from './ui.tsx'

/**
 * Lets files be dropped anywhere on the page. A file dropped beside a box would otherwise make the browser leave this
 * page and open the file. Gives whether a file is being held over the page
 */
export function useDrop(onFiles: (files: File[]) => void): boolean {
  const [over, setOver] = useState(false)
  const drop = useRef(onFiles)
  drop.current = onFiles
  useEffect(() => {
    const files = (e: DragEvent) => e.dataTransfer?.types.includes('Files')
    const onOver = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      setOver(true)
    }
    const onLeave = (e: DragEvent) => !e.relatedTarget && setOver(false)
    const onDrop = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      setOver(false)
      drop.current([...(e.dataTransfer?.files ?? [])])
    }
    addEventListener('dragover', onOver)
    addEventListener('dragleave', onLeave)
    addEventListener('drop', onDrop)
    return () => {
      removeEventListener('dragover', onOver)
      removeEventListener('dragleave', onLeave)
      removeEventListener('drop', onDrop)
    }
  }, [])
  return over
}

export function DropBox({ title, help, accept, many = false, disabled = false, onFiles, children }: {
  title: string
  help: ReactNode
  accept: string
  many?: boolean
  disabled?: boolean
  onFiles: (files: File[]) => void
  children?: ReactNode
}) {
  const over = useDrop(onFiles)
  const picker = useRef<HTMLInputElement>(null)
  return (
    <div className={`flex flex-wrap items-center justify-between gap-x-8 gap-y-4 border-2 border-dashed p-6 ${disabled ? 'border-edge' : 'border-good'} ${over && !disabled ? 'bg-raised' : ''}`}>
      <div className="min-w-0 flex-[1_1_18rem]">
        <strong className="text-xl font-semibold">{title}</strong>
        <p className="text-soft">{help}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {children}
        <Button disabled={disabled} onClick={() => picker.current?.click()}>{many ? 'Choose files' : 'Choose file'}</Button>
      </div>
      <input
        ref={picker} type="file" multiple={many} hidden accept={accept} aria-label="Files to add"
        onChange={(e) => { onFiles([...(e.target.files ?? [])]); e.target.value = '' }}
      />
    </div>
  )
}
