import type { Area, Order } from './area.ts'

export const SERVER_TYPES = ['vanilla', 'paper', 'fabric', 'forge', 'neoforge', 'arclight'] as const
export type ServerType = (typeof SERVER_TYPES)[number]
/** Arclight runs on top of a mod loader. Its build says which, like "neoforge-1.0.1" */
export type Loader = Exclude<ServerType, 'arclight'>
export const loaderOf = (s: { type: ServerType; build?: string | null }): Loader =>
  s.type !== 'arclight' ? s.type : (['fabric', 'forge'] as const).find((l) => s.build?.startsWith(l)) ?? 'neoforge'
/** These have their own help and reload commands, so Minecraft's need the long name */
export const hasPlugins = (type: ServerType) => type === 'paper' || type === 'arclight'

export type Status = 'installing' | 'failed' | 'stopped' | 'starting' | 'running' | 'stopping'

export interface ServerInfo {
  id: string
  name: string
  type: ServerType
  /** Whose mods it loads. The same as the type, except for Arclight */
  loader: Loader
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
  /** Something the panel is doing with the files, such as a backup */
  job: { text: string; progress: number | null } | null
  online: OnlinePlayer[]
  maxPlayers: number
  /** When it last crashed, until the owner has seen it */
  crashed: string | null
  /** Start it again by itself after a crash */
  revive: boolean
  /** Its folder was there before the panel, so it can also be taken off the list without touching the files */
  imported: boolean
}

export interface Machine {
  totalGb: number
  usedGb: number
  /** Most memory one server may be given */
  maxServerGb: number
  addresses: string[]
  /** How busy the processor is, in percent. null until it was measured twice */
  cpu: number | null
  /** The drive that holds the servers */
  disk: { freeGb: number; totalGb: number } | null
  power: Power
}
export interface Power {
  /** Windows was asked not to sleep, which only happens while a server is on */
  awake: boolean
  /** null when there is no battery, or while no server is on */
  battery: { plugged: boolean; percent: number } | null
}
/** The second copy of the newest backups */
export interface CopyInfo {
  folder: string | null
  sameDrive: boolean
  last: { at: string; server: string; made: string } | null
  problem: string | null
  working: boolean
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

export interface BackupInfo {
  id: string
  made: string
  /** aside: what a restore moved out of the way */
  kind: 'user' | 'scheduled' | 'change' | 'aside'
  name: string
  what: 'world' | 'all'
  size: number
  note: string | null
  copied: string | null
  /** False when the files were moved or deleted by hand */
  there: boolean
}
export interface BackupPlan {
  /** Hours between backups while the server is on, or 0 for never */
  every: number
  keep: number
}
export interface Backups extends BackupPlan {
  list: BackupInfo[]
  /** Played since the newest full backup, so a restore would lose something */
  freeBytes: number
}

export interface TrashInfo {
  id: string
  name: string
  type: ServerType
  version: string
  at: string
  size: number
  folder: string
}

export interface NewServer {
  name: string
  type: ServerType
  version: string
  seed?: string
  eula: boolean
  /** A Server Pack that was sent before */
  upload?: string
  /** The exact loader build that pack was made with. For Arclight, the mod loader to use */
  build?: string
  /** Modrinth names of the starter mods to add */
  starter?: string[]
}

export interface PackFacts {
  /** The folder inside the zip that is the server */
  root: string
  mods: number
  /** Null when the pack does not say, so the owner has to pick */
  type: ServerType | null
  version: string | null
  build: string | null
  world: boolean
}
export interface PackUpload extends PackFacts {
  id: string
  name: string
}
/** A world that was sent, compared with the server it is meant for */
export interface WorldUpload {
  id: string
  name: string
  version: string | null
  /** The world was last opened with an older version, and opening it here converts it for good */
  older: boolean
  /** Mods the world was made with that this server does not have or has turned off */
  missing: string[]
  /** This server has a world that will be set aside */
  replaces: boolean
}

export interface ConfigEntry {
  id: string
  section: string
  key: string
  label: string | null
  help: string | null
  kind: 'switch' | 'number' | 'text' | 'choice'
  /** Empty for secrets, which are never sent to the browser */
  value: string | number | boolean
  secret: boolean
  min?: number
  max?: number
  options?: string[]
}
export type ConfigWhen = 'now' | 'maybe' | 'restart'
export interface ConfigItem {
  /** Name of the mod or plugin it belongs to, when the panel can tell */
  mod: string | null
  file: string
  format: string
  /** Changes are waiting for the server to stop */
  held: boolean
  when: ConfigWhen
}
export interface ConfigFile extends ConfigItem {
  text: string
  /** Of the file on disk, to notice when something else changed it */
  hash: string
  entries: (ConfigEntry & { when: ConfigWhen })[] | null
  problem: string | null
  undo: boolean
}
/** A file with something that was searched for */
export interface ConfigFound {
  file: string
  mod: string | null
  /** The file or its mod is called what was searched for, so its settings are not listed one by one */
  named: boolean
  hits: ConfigHit[]
}
export interface ConfigHit {
  id: string | null
  name: string
  section: string
  value: string
}

export interface DatapackInfo {
  file: string
  name: string
  description: string
  on: boolean
  when: 'now' | 'restart'
  /** Changes the land or adds dimensions, so taking it away can damage the world */
  world: boolean
  /** Whether it is made for this Minecraft version. null when that is not known */
  fits: boolean | null
  /** Changed while the server was on, and only used after a restart */
  waits: boolean
}

/** A datapack in the server folder but outside the world, where the game does not look */
export interface LooseDatapack {
  file: string
  /** The folder it is in, from the server folder */
  from: string
  /** Why it cannot be used. null when it can */
  problem: string | null
}

export interface FoundMod {
  id: string
  slug: string
  name: string
  description: string
  downloads: number
  /** Whether it does anything on a server */
  onServer: boolean
  /** What Modrinth says about players' own games: required, optional or unsupported */
  inGame: string
  installed: boolean
}
export interface StarterMod {
  slug: string
  /** What the mod calls itself inside its file */
  id: string
  name: string
  why: string
  ticked: boolean
  /** There is a build for this exact loader and version */
  available: boolean
}
export interface FriendMod {
  file: string
  name: string
  include: boolean
  /** Why the panel chose so */
  why: string
}

/** A mod that is on, but that the server can probably do without */
export interface UnneededMod {
  file: string
  name: string
  /** client: only for the players' own game. maybe: the server can run without it */
  kind: 'client' | 'maybe'
  ticked: boolean
  why: string
}
export interface Unneeded {
  mods: UnneededMod[]
  /** Would be in the list, but another mod that stays needs it */
  kept: { name: string; by: string }[]
  /** Names of mods nothing is known about */
  unknown: string[]
  /** Modrinth could not be reached, so only the files themselves were read */
  offline: boolean
}

export interface Suggestion {
  /** Empty when it only says what to type here */
  text: string
  hint: string
}
/** Making land ahead of time with Chunky */
export interface LandJob extends Area {
  dim: string
  order: Order
  /** Wait while someone is playing */
  calm: boolean
  /** Turn the server off when it is done */
  off: boolean
  /** calm and space: it waits for players to leave, or for free space on the drive */
  state: 'run' | 'pause' | 'calm' | 'space' | 'done'
  percent: number
  /** Time left, as Chunky tells it */
  left: string | null
  rate: number | null
}
export interface LandRegion {
  x: number
  z: number
  /** One bit for each of the 1024 chunks, base64 */
  saved: string
  /** Changes when there is a new picture. null when there is none yet */
  picture: number | null
}
export interface Land {
  /** Send this back to get only what changed since */
  now: number
  dims: { id: string; name: string }[]
  dim: string
  regions: LandRegion[]
  spawn: [number, number] | null
  /** The world border, when someone made it small enough to fill */
  border: { x: number; z: number; radius: number } | null
  players: { name: string; x: number; z: number }[]
  job: LandJob | null
  /** Whether Chunky is there. null when this server cannot have it */
  chunky: boolean | null
  freeGb: number | null
  /** Pictures still to be drawn */
  drawing: number
}
export interface ModUpdate {
  file: string
  name: string
  from: string
  to: string
  /** Modrinth's ID of the new version */
  version: string
}
/** Trying mod updates in a copy of the server */
export interface Trial {
  state: 'working' | 'good' | 'bad'
  text: string
  updates: ModUpdate[]
  /** The copy, while it exists */
  copy: string | null
  /** Errors in the copy's log that the start wrote */
  errors: string[]
  at: string
  /** The updates are on the real server now */
  applied: boolean
}
export interface Template {
  id: string
  name: string
  type: ServerType
  version: string
}
export interface PresetRow {
  key: string
  name: string
  why: string
  from: string
  to: string
  value: string
  same: boolean
}
export interface Preset {
  id: string
  name: string
  why: string
  rows: PresetRow[]
}
export interface Advice {
  text: string
  bad: boolean
}
export interface Slow {
  at: string
  tps: number | null
  ms: number | null
  /** Percent of the memory it may use */
  memory: number | null
  /** Percent of the whole processor, by all programs */
  cpu: number | null
  /** How much of the time the main thread had work */
  busy: number
  view: number
  /** Share of the work */
  mods: { name: string; percent: number }[]
  advice: Advice[]
}
export interface Check {
  name: string
  state: 'good' | 'warn' | 'bad'
  text: string
}
export interface SpaceInfo {
  rows: { name: string; size: number; about: string | null }[]
  free: number | null
}
export interface ToolsInfo {
  presets: Preset[]
  /** When the settings before the last change can be put back */
  undo: { at: string; name: string } | null
  slow: { running: boolean; error: string | null; now: Slow | null; before: Slow | null }
}
export interface Crash {
  problem: string
  during: 'starting' | 'playing'
  detail: string | null
  /** sure: the log names it. Otherwise only its code was running */
  suspects: { file: string; name: string; sure: boolean }[]
  missing: { id: string; by: string; project: string | null; name: string }[]
  /** A better amount of memory */
  memory: number | null
  /** The backup from before the last change, when it has not worked since */
  undo: { id: string; name: string; made: string } | null
  report: string | null
  log: string[]
}
/** What was found right after a crash, kept because the server may be on again by now */
export interface PastCrash {
  at: string
  crash: Crash
}
/** The address itself is never sent back, because anyone who has it can write to the channel */
export interface AlertInfo {
  on: boolean
  /** When a message last arrived */
  last: string | null
  problem: string | null
}
export interface StartupInfo {
  /** False when this is not Windows */
  can: boolean
  on: boolean
  file: string | null
}
export interface Health {
  /** 20 is full speed */
  tps: number
  /** How long one step takes. Above 50 the server falls behind */
  ms: number | null
}
export interface Item {
  id: string
  name: string
  count: number
  slot: number
  /** The mod it comes from */
  from: string | null
  enchanted: boolean
  /** The name a player gave it */
  called: string | null
  /** How many items are inside, for shulker boxes */
  holds: number
}
export interface PlayerInfo {
  uuid: string
  name: string
  online: boolean
  op: boolean
  invited: boolean
  /** The reason, when banned */
  banned: string | null
  seen: string | null
}
export interface Players {
  inviteOnly: boolean
  checksAccounts: boolean
  players: PlayerInfo[]
}
export interface PlayerDetails {
  health: number | null
  food: number | null
  level: number | null
  mode: string | null
  place: string
  pos: [number, number, number] | null
  items: Item[]
  ender: Item[]
  stats: { hours: number; deaths: number; mobs: number }
  /** When this was true. null when the player never joined */
  at: string | null
}
export interface PlayerPoint {
  backup: string
  made: string
  name: string
  items: Item[]
  ender: Item[]
  level: number | null
  health: number | null
}
export interface OnlinePlayer {
  name: string
  uuid: string
}

export interface FolderList {
  folder: string
  parent: string | null
  folders: { name: string; path: string; server: boolean }[]
}
export interface FoundServer {
  folder: string
  name: string
  type: ServerType
  version: string
  build: string | null
  mods: number
  eula: boolean
}

export const MAX_PACK_BYTES = 8 * 1024 ** 3

export const MAX_MOD_BYTES = 512 * 1024 * 1024

/** A text about this server to paste into an AI chat */
export interface Report {
  text: string
  /** How many different errors are in it */
  errors: number
  crashed: boolean
}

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

/** What deleting a mod would do */
export interface ModLeaving {
  /** Names of mods that are on and cannot run without it */
  neededBy: string[]
  /** It seems to add blocks, which would vanish from the world */
  blocks: boolean
}

export interface ModAdded {
  name: string
  /** Other versions of the same mod that were turned off to make room */
  turnedOff: string[]
  /** The file does not say what it is. It may be a library */
  unknown: boolean
  clientOnly: boolean
}
