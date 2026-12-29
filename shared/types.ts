export const SERVER_TYPES = ['vanilla', 'paper', 'fabric', 'forge'] as const
export type ServerType = (typeof SERVER_TYPES)[number]

export type Status = 'installing' | 'failed' | 'stopped' | 'starting' | 'running' | 'stopping'

export interface ServerInfo {
  id: string
  name: string
  type: ServerType
  version: string
  java: number
  minRam: number
  maxRam: number
  port: number
  folder: string
  status: Status
  /** What is happening right now, in plain words */
  phase: string
  /** 0 to 100 while installing or starting, otherwise null */
  progress: number | null
  /** Why the last install or run went wrong, or null */
  problem: string | null
  /** True when a stop is taking long enough to offer a force stop */
  stuck: boolean
  lastPlayed: string | null
}

export interface Machine {
  totalGb: number
  usedGb: number
  /** Most memory one server may be given */
  maxServerGb: number
  addresses: string[]
}

export interface Session {
  setUp: boolean
  loggedIn: boolean
  /** First-time setup is only possible from the machine the panel runs on */
  canSetUp: boolean
  defaultFolder: string | null
}

export interface LogLine {
  n: number
  text: string
  kind: 'out' | 'in' | 'panel'
}

export interface NewServer {
  name: string
  type: ServerType
  version: string
  seed?: string
  eula: boolean
}

export const MAX_MOD_BYTES = 512 * 1024 * 1024

export interface ModInfo {
  /** The name on disk, which ends in .disabled while the mod is off */
  file: string
  name: string
  version: string | null
  on: boolean
  size: number
  /** Made only for the players' own game, not for servers */
  clientOnly: boolean
  /** Set when it belongs to another kind of server and will not load here */
  madeFor: string | null
}

export interface ModAdded {
  name: string
  /** Other versions of the same mod that were turned off to make room */
  turnedOff: string[]
  /** The file does not say what it is. It may be a library */
  unknown: boolean
  clientOnly: boolean
}
