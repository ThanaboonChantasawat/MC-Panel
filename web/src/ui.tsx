import type { ButtonHTMLAttributes, ReactNode } from 'react'

const LOOKS = {
  play: 'bg-play text-page',
  good: 'bg-good text-good-ink',
  plain: 'bg-raised text-ink',
  bad: 'bg-bad text-white',
}

export function Button({ look = 'plain', className = '', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { look?: keyof typeof LOOKS }) {
  return (
    <button
      type="button"
      {...rest}
      className={`min-h-12 px-5 font-semibold disabled:cursor-not-allowed disabled:bg-busy disabled:text-dim ${LOOKS[look]} ${className}`}
    />
  )
}

/** Narrows a list on this page as you type */
export function SearchBox({ label, value, onChange }: { label: string; value: string; onChange: (text: string) => void }) {
  return <input type="search" className="field max-w-md" aria-label={label} placeholder={label} value={value} onChange={(e) => onChange(e.target.value)} />
}
/** Every word must be somewhere in the name or the file name. "fast item" finds FastItemFrames */
export const matches = (search: string, ...texts: string[]) => search.toLowerCase().split(/\s+/).every((w) => texts.some((t) => t.toLowerCase().includes(w)))

export function Problem({ children }: { children: ReactNode }) {
  return children ? (
    <p role="alert" className="border-2 border-bad bg-well px-4 py-3 text-bad-ink">
      {children}
    </p>
  ) : null
}

const BLOCKS = 24
export function BlockBar({ value, label }: { value: number; label: string }) {
  return (
    <div role="progressbar" aria-label={label} aria-valuenow={value} aria-valuemin={0} aria-valuemax={100} className="grid grid-cols-24 gap-1">
      {Array.from({ length: BLOCKS }, (_, i) => (
        <div key={i} className={`h-5 ${i < Math.round((value / 100) * BLOCKS) ? 'bg-play' : 'bg-raised'}`} />
      ))}
    </div>
  )
}

/** Copying needs a secure page, which http on a home network is not, so there is an older way to fall back on */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {}
  }
  const box = document.createElement('textarea')
  box.value = text
  box.style.position = 'fixed'
  box.style.opacity = '0'
  document.body.append(box)
  box.select()
  const ok = document.execCommand('copy')
  box.remove()
  return ok
}
