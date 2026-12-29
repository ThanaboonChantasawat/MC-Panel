import type { Machine, NewServer, ServerInfo, ServerType, Session } from '../../shared/types.ts'

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError('The panel is not answering. Check that it is still open on the laptop.', 0)
  }
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(data?.message ?? 'The panel sent an answer that could not be read.', res.status)
  return data as T
}

export const api = {
  session: () => call<Session>('GET', '/api/session'),
  setup: (b: { password: string; folder: string }) => call('POST', '/api/setup', b),
  login: (password: string) => call('POST', '/api/login', { password }),
  logout: () => call('POST', '/api/logout'),
  machine: () => call<Machine>('GET', '/api/machine'),
  versions: (type: ServerType) => call<string[]>('GET', `/api/versions/${type}`),
  create: (b: NewServer) => call<ServerInfo>('POST', '/api/servers', b),
  update: (id: string, b: { name?: string; minRam?: number; maxRam?: number }) => call<ServerInfo>('PATCH', `/api/servers/${id}`, b),
  remove: (id: string) => call('DELETE', `/api/servers/${id}`),
  act: (id: string, action: 'start' | 'stop' | 'restart' | 'kill' | 'retry') => call('POST', `/api/servers/${id}/${action}`),
  command: (id: string, command: string) => call('POST', `/api/servers/${id}/command`, { command }),
}
