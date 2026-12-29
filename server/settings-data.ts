import type { ConfigEntry } from '../shared/types.ts'

type Known = Pick<ConfigEntry, 'kind'> & { label: string; help: string; min?: number; max?: number; options?: string[] }
const on = (label: string, help: string): Known => ({ kind: 'switch', label, help })
const num = (label: string, help: string, min: number, max: number): Known => ({ kind: 'number', label, help, min, max })
const text = (label: string, help: string): Known => ({ kind: 'text', label, help })
const pick = (label: string, help: string, options: string[]): Known => ({ kind: 'choice', label, help, options })

/** Friendly names for server.properties. Keys that are not here still show up under their own name */
export const SERVER_SETTINGS: Record<string, Known> = {
  'view-distance': num('View distance', 'How many chunks players see. Lower this first if chunks load slowly.', 3, 32),
  'simulation-distance': num('Simulation distance', 'How far around players mobs, farms and machines keep working. Lower is lighter.', 3, 32),
  motd: text('Message in the server list', 'Shown under the server name in the game.'),
  difficulty: pick('Difficulty', 'Peaceful removes monsters.', ['peaceful', 'easy', 'normal', 'hard']),
  gamemode: pick('Game mode for new players', 'Players who joined before keep theirs.', ['survival', 'creative', 'adventure', 'spectator']),
  'force-gamemode': on('Reset game mode on joining', 'Puts everyone back in the game mode above each time they join.'),
  hardcore: on('Hardcore', 'Players who die can only watch.'),
  pvp: on('Players can hurt each other', 'Newer versions use a game rule instead.'),
  'max-players': num('Most players at once', 'More players need more memory.', 1, 1000),
  'white-list': on('Only invited players may join', 'Turn this on before you let friends in from outside.'),
  'enforce-whitelist': on('Remove players who are no longer invited', 'Takes them off the server as soon as the list changes.'),
  'online-mode': on('Check accounts with Mojang', 'Keep this on. Without it anyone can join under any name, including yours.'),
  'enable-command-block': on('Command blocks', 'Some maps and modpacks need them.'),
  'spawn-protection': num('Protected area at spawn', 'Blocks around spawn that only operators can change. 0 turns it off.', 0, 1000),
  'allow-flight': on('Allow flying', 'Turn on for mods with flight, or the server removes players for flying.'),
  'allow-nether': on('The Nether', 'Whether players can go there.'),
  'spawn-monsters': on('Monsters', 'Whether monsters appear at night and in caves.'),
  'generate-structures': on('Villages and structures', 'Only affects land nobody has visited yet.'),
  'level-name': text('World folder', 'The folder of the world. Another name opens another world or makes a new one.'),
  'level-seed': text('World seed', 'Only used when a new world is made.'),
  'level-type': text('World type', 'Only used when a new world is made.'),
  'max-world-size': num('World border at most', 'In blocks from the center.', 1, 29999984),
  'network-compression-threshold': num('Compress network data from', 'In bytes. -1 turns it off, which can help at home. Use 256 when friends join over the internet.', -1, 65535),
  'sync-chunk-writes': on('Wait for the disk when saving', 'Off can load chunks faster, but a power cut may damage the world.'),
  'entity-broadcast-range-percentage': num('How far mobs and players are seen', 'In percent. Lower sends less data.', 10, 1000),
  'pause-when-empty-seconds': num('Pause when empty after', 'In seconds. 0 never pauses.', -1, 86400),
  'player-idle-timeout': num('Remove idle players after', 'In minutes. 0 never does.', 0, 1440),
  'op-permission-level': num('What operators may do', '4 is everything, including stopping the server.', 0, 4),
  'function-permission-level': num('What datapacks may do', '2 is normal.', 1, 4),
  'max-tick-time': num('Stop when one step takes longer than', 'In milliseconds. Heavy modpacks often use -1, which never stops it.', -1, 2147483647),
  'server-port': num('Port', 'Players type this after the address. Each server on this laptop needs its own.', 1, 65535),
  'server-ip': text('Bind to one address', 'Leave this empty, or players may not be able to join.'),
  'resource-pack': text('Resource pack link', 'A direct link that players are offered when they join.'),
  'require-resource-pack': on('Players must accept the resource pack', 'Players who refuse it cannot join.'),
  'hide-online-players': on('Hide who is online', 'Hides names in the server list.'),
  'enable-rcon': on('Remote console', 'The panel does not need it. Leave it off.'),
  'enable-query': on('Query', 'Lets other programs ask who is online. Usually off.'),
  'enforce-secure-profile': on('Signed chat only', 'Turn off if some players cannot chat.'),
}
