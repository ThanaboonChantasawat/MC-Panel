import type { Backups, ConfigFile, ConfigFound, ConfigItem, CopyInfo, DatapackInfo, Health, Check, AlertInfo, Crash, PastCrash, StartupInfo, Land, LandJob, PlayerDetails, PlayerPoint, Players, Report, Suggestion, FoundMod, FriendMod, LooseDatapack, StarterMod, FolderList, FoundServer, Machine, ModAdded, ModInfo, ModLeaving, NewServer, PackUpload, ServerInfo, SpaceInfo, Template, ToolsInfo, Trial, ModUpdate, ServerType, Session, TrashInfo, Unneeded, WorldUpload } from '../../shared/types.ts'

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

/** fetch cannot report how much was sent, so files go through the older request type */
function sendFile<T>(url: string, file: Blob, onPercent: (percent: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = new XMLHttpRequest()
    req.open('PUT', url)
    req.setRequestHeader('Content-Type', 'application/octet-stream')
    req.responseType = 'json'
    req.upload.onprogress = (e) => e.lengthComputable && onPercent(Math.floor((e.loaded / e.total) * 100))
    req.onload = () =>
      req.status < 300 ? resolve(req.response as T) : reject(new ApiError(req.response?.message ?? 'The panel could not take this file.', req.status))
    req.onerror = () => reject(new ApiError('The connection was lost while sending. Try again.', 0))
    req.send(file)
  })
}

export const api = {
  session: () => call<Session>('GET', '/api/session'),
  setup: (b: { password: string; folder: string }) => call('POST', '/api/setup', b),
  login: (password: string) => call('POST', '/api/login', { password }),
  logout: () => call('POST', '/api/logout'),
  alerts: () => call<AlertInfo>('GET', '/api/alerts'),
  setAlerts: (address: string) => call<AlertInfo>('PUT', '/api/alerts', { address }),
  testAlerts: () => call<AlertInfo>('POST', '/api/alerts'),
  startup: () => call<StartupInfo>('GET', '/api/startup'),
  setStartup: (on: boolean) => call<StartupInfo>('PUT', '/api/startup', { on }),
  copies: () => call<CopyInfo>('GET', '/api/copies'),
  setCopies: (folder: string) => call<CopyInfo>('PUT', '/api/copies', { folder }),
  copyNow: () => call<CopyInfo>('POST', '/api/copies'),
  machine: () => call<Machine>('GET', '/api/machine'),
  versions: (type: ServerType) => call<string[]>('GET', `/api/versions/${type}`),
  sendPack: (file: File, onPercent: (percent: number) => void) => sendFile<PackUpload>(`/api/uploads/${encodeURIComponent(file.name)}`, file, onPercent),
  create: (b: NewServer) => call<ServerInfo>('POST', '/api/servers', b),
  update: (id: string, b: { name?: string; minRam?: number; maxRam?: number; revive?: boolean }) => call<ServerInfo>('PATCH', `/api/servers/${id}`, b),
  remove: (id: string) => call('DELETE', `/api/servers/${id}`),
  act: (id: string, action: 'start' | 'stop' | 'restart' | 'kill' | 'retry' | 'safe') => call('POST', `/api/servers/${id}/${action}`),
  mods: (id: string, plugins = false) => call<ModInfo[]>('GET', `/api/servers/${id}/mods${plugins ? '?in=plugins' : ''}`),
  addMod: (id: string, plugins: boolean, file: File, onPercent: (percent: number) => void) =>
    sendFile<ModAdded>(`/api/servers/${id}/mods/${encodeURIComponent(file.name)}${plugins ? '?in=plugins' : ''}`, file, onPercent),
  setMod: (id: string, plugins: boolean, file: string, on: boolean) => call<{ turnedOff: string[] }>('PATCH', `/api/servers/${id}/mods/${encodeURIComponent(file)}${plugins ? '?in=plugins' : ''}`, { on }),
  modLeaving: (id: string, plugins: boolean, file: string) => call<ModLeaving>('GET', `/api/servers/${id}/mods/${encodeURIComponent(file)}/leaving${plugins ? '?in=plugins' : ''}`),
  removeMod: (id: string, plugins: boolean, file: string) => call('DELETE', `/api/servers/${id}/mods/${encodeURIComponent(file)}${plugins ? '?in=plugins' : ''}`),
  starter: (type: string, version: string, build = '') => call<StarterMod[]>('GET', `/api/starter/${type}/${version}?build=${build}`),
  suggested: (id: string) => call<StarterMod[]>('GET', `/api/servers/${id}/suggested`),
  findMods: (id: string, what: 'mod' | 'plugin' | 'datapack', q: string, offset: number, usable: boolean) => call<{ hits: FoundMod[]; total: number }>('GET', `/api/servers/${id}/modrinth?what=${what}&offset=${offset}${usable ? '&usable=1' : ''}&q=${encodeURIComponent(q)}`),
  installFound: (id: string, what: 'mod' | 'plugin' | 'datapack', project: string) => call<{ text: string }>('POST', `/api/servers/${id}/modrinth`, { what, project }),
  unneeded: (id: string) => call<Unneeded>('GET', `/api/servers/${id}/unneeded`),
  setMods: (id: string, files: string[], on: boolean) => call<{ files: string[] }>('POST', `/api/servers/${id}/unneeded`, { files, on }),
  friendMods: (id: string) => call<FriendMod[]>('GET', `/api/servers/${id}/friends`),
  suggest: (id: string, text: string) => call<Suggestion[]>('GET', `/api/servers/${id}/suggest?text=${encodeURIComponent(text)}`),
  tools: (id: string) => call<ToolsInfo>('GET', `/api/servers/${id}/tools`),
  tool: (id: string, what: 'slow' | 'undo' | 'apply', preset?: string, keys?: string[]) => call<{ text: string }>('POST', `/api/servers/${id}/tools`, { what, preset, keys }),
  connection: (id: string) => call<Check[]>('GET', `/api/servers/${id}/connection`),
  space: (id: string) => call<SpaceInfo>('GET', `/api/servers/${id}/space`),
  pastCrash: (id: string) => call<{ past: PastCrash | null }>('GET', `/api/servers/${id}/crashed`),
  seenCrash: (id: string) => call('DELETE', `/api/servers/${id}/crashed`),
  report: (id: string) => call<Report>('GET', `/api/servers/${id}/report`),
  crash: (id: string) => call<{ crash: Crash | null }>('GET', `/api/servers/${id}/crash`),
  trial: (id: string) => call<{ trial: Trial | null }>('GET', `/api/servers/${id}/updates`),
  updates: (id: string, what: 'look' | 'try' | 'apply') => call<{ updates: ModUpdate[]; unknown: number }>('POST', `/api/servers/${id}/updates`, { what }),
  copy: (id: string, name: string, world: boolean, as: 'server' | 'template' = 'server') => call<{ id: string | null }>('POST', `/api/servers/${id}/copy`, { name, world, as }),
  templates: () => call<Template[]>('GET', '/api/templates'),
  dropTemplate: (id: string) => call('DELETE', `/api/templates/${id}`),
  land: (id: string, dim: string, since: number) => call<Land>('GET', `/api/servers/${id}/land?dim=${encodeURIComponent(dim)}&since=${since}`),
  makeLand: (id: string, what: 'start' | 'pause' | 'resume' | 'cancel', area?: Pick<LandJob, 'dim' | 'x' | 'z' | 'radius' | 'radiusZ' | 'shape' | 'order' | 'calm' | 'off'>) => call('POST', `/api/servers/${id}/land`, { what, area }),
  health: (id: string) => call<{ health: Health | null }>('GET', `/api/servers/${id}/health`),
  players: (id: string) => call<Players>('GET', `/api/servers/${id}/players`),
  invite: (id: string, name: string) => call<{ text: string }>('POST', `/api/servers/${id}/players`, { name }),
  inviteOnly: (id: string, inviteOnly: boolean) => call('PUT', `/api/servers/${id}/players`, { inviteOnly }),
  player: (id: string, uuid: string) => call<PlayerDetails>('GET', `/api/servers/${id}/players/${uuid}`),
  playerAct: (id: string, uuid: string, what: string, more?: string) => call<{ text: string }>('POST', `/api/servers/${id}/players/${uuid}`, { what, more }),
  playerPoints: (id: string, uuid: string) => call<PlayerPoint[]>('GET', `/api/servers/${id}/players/${uuid}/points`),
  giveBack: (id: string, uuid: string, backup: string) => call('POST', `/api/servers/${id}/players/${uuid}/points`, { backup }),
  icon: (id: string) => call<{ image: string | null }>('GET', `/api/servers/${id}/icon`),
  setIcon: (id: string, picture: Blob) => sendFile<{ image: string | null }>(`/api/servers/${id}/icon`, picture, () => {}),
  removeIcon: (id: string) => call<{ image: string | null }>('DELETE', `/api/servers/${id}/icon`),
  datapacks: (id: string) => call<DatapackInfo[]>('GET', `/api/servers/${id}/datapacks`),
  looseDatapacks: (id: string) => call<LooseDatapack[]>('GET', `/api/servers/${id}/loose-datapacks`),
  addLooseDatapacks: (id: string) => call<{ added: string[] }>('POST', `/api/servers/${id}/loose-datapacks`),
  addDatapack: (id: string, file: File, onPercent: (percent: number) => void) => sendFile<{ text: string }>(`/api/servers/${id}/datapacks/${encodeURIComponent(file.name)}`, file, onPercent),
  setDatapack: (id: string, file: string, on: boolean) => call<{ text: string }>('PATCH', `/api/servers/${id}/datapacks/${encodeURIComponent(file)}`, { on }),
  removeDatapack: (id: string, file: string) => call('DELETE', `/api/servers/${id}/datapacks/${encodeURIComponent(file)}`),
  orderDatapacks: (id: string, order: string[]) => call('POST', `/api/servers/${id}/datapacks`, { order }),
  configs: (id: string) => call<ConfigItem[]>('GET', `/api/servers/${id}/configs`),
  searchConfigs: (id: string, q: string) => call<ConfigFound[]>('GET', `/api/servers/${id}/configs/search?q=${encodeURIComponent(q)}`),
  config: (id: string, file: string, text: boolean) => call<ConfigFile>('GET', `/api/servers/${id}/config?file=${encodeURIComponent(file)}${text ? '&text=1' : ''}`),
  saveConfig: (id: string, file: string, b: { hash: string; text?: string; changes?: { id: string; value: string | number | boolean }[] }) =>
    call<{ waits: boolean }>('PUT', `/api/servers/${id}/config?file=${encodeURIComponent(file)}`, b),
  undoConfig: (id: string, file: string) => call('POST', `/api/servers/${id}/config/undo?file=${encodeURIComponent(file)}`),
  folders: (at: string) => call<FolderList>('GET', `/api/folders?at=${encodeURIComponent(at)}`),
  found: (at: string) => call<FoundServer>('GET', `/api/found?at=${encodeURIComponent(at)}`),
  importServer: (b: { folder: string; name: string; eula: boolean }) => call<ServerInfo>('POST', '/api/import', b),
  detach: (id: string) => call('POST', `/api/servers/${id}/detach`),
  sendWorld: (id: string, file: File, onPercent: (percent: number) => void) => sendFile<WorldUpload>(`/api/servers/${id}/world/${encodeURIComponent(file.name)}`, file, onPercent),
  newWorld: (id: string, seed: string, datapacks: boolean) => call('POST', `/api/servers/${id}/new-world`, { seed, datapacks }),
  useWorld: (id: string, upload: string) => call('POST', `/api/servers/${id}/world`, { upload }),
  backups: (id: string) => call<Backups>('GET', `/api/servers/${id}/backups`),
  backUp: (id: string, name: string) => call('POST', `/api/servers/${id}/backups`, { name }),
  setBackupPlan: (id: string, plan: { every: number; keep: number }) => call('PUT', `/api/servers/${id}/backups`, plan),
  restore: (id: string, backup: string, what: 'world' | 'all') => call('PUT', `/api/servers/${id}/backups/${backup}/restore`, { what }),
  removeBackup: (id: string, backup: string) => call('DELETE', `/api/servers/${id}/backups/${backup}`),
  trash: () => call<TrashInfo[]>('GET', '/api/trash'),
  putBack: (id: string) => call<ServerInfo>('PUT', `/api/trash/${id}`),
  deleteForever: (id: string) => call('DELETE', `/api/trash/${id}`),
  command: (id: string, command: string) => call('POST', `/api/servers/${id}/command`, { command }),
}
