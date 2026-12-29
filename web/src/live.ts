import { useEffect, useState } from 'react'
import type { LogLine, ServerInfo } from '../../shared/types.ts'

/** The list of servers, kept up to date by the panel. null until the first answer */
export function useServers(): { servers: ServerInfo[] | null; connected: boolean } {
  const [servers, setServers] = useState<ServerInfo[] | null>(null)
  const [connected, setConnected] = useState(true)
  useEffect(() => {
    const live = new EventSource('/api/events')
    live.onopen = () => setConnected(true)
    live.onerror = () => {
      setConnected(false)
      // The browser gives up for good when the session has ended; asking again then shows the login page
      if (live.readyState === EventSource.CLOSED) setTimeout(() => location.reload(), 3000)
    }
    live.addEventListener('all', (e) => setServers(JSON.parse(e.data)))
    live.addEventListener('server', (e) => {
      const next: ServerInfo = JSON.parse(e.data)
      setServers((now) => (now?.some((s) => s.id === next.id) ? now.map((s) => (s.id === next.id ? next : s)) : [...(now ?? []), next]))
    })
    live.addEventListener('gone', (e) => {
      const id = JSON.parse(e.data)
      setServers((now) => now?.filter((s) => s.id !== id) ?? null)
    })
    return () => live.close()
  }, [])
  return { servers, connected }
}

const KEEP = 1000

export function useConsole(id: string): LogLine[] {
  const [lines, setLines] = useState<LogLine[]>([])
  useEffect(() => {
    setLines([])
    const live = new EventSource(`/api/servers/${id}/console`)
    let waiting: LogLine[] = []
    let frame = 0
    // A starting server prints hundreds of lines a second, so they are shown in groups
    const show = () => {
      frame = 0
      const batch = waiting
      waiting = []
      setLines((now) => [...now, ...batch].slice(-KEEP))
    }
    live.addEventListener('history', (e) => {
      waiting = []
      setLines(JSON.parse(e.data))
    })
    live.addEventListener('line', (e) => {
      waiting.push(JSON.parse(e.data))
      frame ||= window.setTimeout(show, 60)
    })
    return () => {
      clearTimeout(frame)
      live.close()
    }
  }, [id])
  return lines
}
