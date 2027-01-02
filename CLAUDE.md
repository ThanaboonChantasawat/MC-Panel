# mc-panel

A local web panel for running Minecraft (Java Edition) servers on a laptop, controlled from a PC or phone at home.
Goal: no switching between machines, no typing commands, no copying files across by hand.

## Environment

- Server machine: **Windows** laptop, i5 11th gen, 16 GB RAM, RTX 3060
- Accessed from: a browser on the PC or phone, on the same LAN
- User: the owner only, playing alone or with friends
- UI language: English

## Status

All three phases are written. Forge is what the owner cares about most. What is left is trying it on the laptop, and the "Later" list.
The automated tests use stand-ins for the download sites, Discord and the Minecraft server, and also run on Windows.
Tried for real on 29 and 30 December 2026 on the owner's Windows 11 PC (32 GB, not the laptop), in a folder with Thai letters and a space:
every type installs, starts, is backed up while on, stops, is restored and starts again (Vanilla, Fabric, NeoForge and Paper 1.21.1, Forge
1.20.1, Arclight 1.21.1 on NeoForge and Fabric). Also map, tools, mod updates in a copy, players with a stand-in player, and a Java ended from outside.
Forge silently skips a Fabric jar, so the panel refuses wrong-loader files itself. Mods can only be changed while the server is off.
On 2 January 2027 `start.bat` and the New server page opened on the owner's laptop (Windows 10, 16 GB, about 11 GB used before any server).
The same day a COBBLEVERSE server (Fabric 1.21.1) ran there, and the game on the PC saw it in its server list.
**Not tried yet:** a real player joining, a Server Pack from CurseForge, dragging with a real mouse, opening with
Windows, closing the window with Ctrl+C or X while a server is on, a real Discord webhook, a second drive, and battery readings.
**Known gap:** a download that crawls but never fully stops does not time out and cannot be cancelled. Trying IPv6 first avoids the one
slow route seen so far. If an install crawls on the laptop, check whether it has working IPv6 first.

## Read first

- `docs/api-notes.md`: download sources, Java versions, world folder layout, letting friends in
- `docs/design/`: the proposed screens as HTML source. Use them for layout, wording, colors and behavior, then build
  them properly in React. Names and mods shown there are sample data

## Stack

- TypeScript everywhere, single repo
- Web: Vite + React + Tailwind + TanStack Query. Small shared components are in `web/src/ui.tsx`
- Backend: Node.js + Fastify, which also serves the built web app. One program on port 3000
- Live console: SSE for output, plain POST for commands
- Database: SQLite through Node's built-in `node:sqlite`, so nothing has to be compiled on Windows
- Server code is TypeScript that Node runs directly: only syntax that can be erased (no enums or constructor properties)

```
mc-panel/
├─ web/       web app
├─ server/    backend
├─ shared/    shared types
├─ docs/      API notes and screen designs
├─ data/      database, backups, Java (in .gitignore)
└─ CLAUDE.md
```

Minecraft server folders live outside the repo in a configurable location, e.g. `D:\minecraft\`.

## Roadmap

Work one phase at a time. At the end of a phase, stop and let the owner try it before starting the next.

### Phase 1: Create a server and play on it

- [x] First-time password setup, and login
- [x] Create a new server from the web: Vanilla, Paper, Fabric (pick a version; the panel downloads and installs it)
- [x] Get the right Java for that Minecraft version automatically, kept inside the panel's own `data/` folder
- [x] A screen where the user accepts the Minecraft EULA themselves
- [x] One big **Play** button: start, show progress, and when ready show the address with a copy button
- [x] Stop / restart / force stop
- [x] Live console with command input
- [x] Min/max RAM per server

**Done when:** a server can be created from the PC and joined without touching the laptop.

### Phase 2: Drag and drop, and backups

- [x] Drag a Server Pack (.zip) from the PC onto the page and unpack it as a new server (`server/packs.ts`). Tried with a pack made
  from real mods, not yet with one downloaded from CurseForge
- [x] The Server Pack may also be a .rar. It is packed again as a .zip in a worker (`server/rar.ts`), so nothing else has to know about .rar
- [x] Find mods the server does not need, from what the files and Modrinth say, and turn them off together (`unneededMods` in `server/addons.ts`).
  Ticked only when sure. Never one that a mod that stays needs, and not ticked when it adds blocks
- [x] Drag .jar files onto the page to install mods/plugins; enable/disable or delete each one (`server/mods.ts`)
- [x] Datapacks: drag a .zip, turn on/off, change the order, delete while the server is off (`server/datapacks.ts`). They have their own tab instead of being beside mods.
  A Server Pack may keep them outside the world: those are put in the world while installing, or from a button for older servers
- [x] Forge (the panel runs the installer)
- [x] NeoForge, the same way as Forge (`server/installer.ts`)
- [x] World backups: manual, scheduled, keep the latest N
- [x] Automatic backup of world + mods + config before any mod, plugin or version change, with one-click undo
- [x] "Save this point": a named backup made from the phone while playing
- [x] Restore a world from a backup (`server/backups.ts`). Checked for real on Paper 1.21.1, Forge 1.20.1 and 26.4.1
- [x] Edit `server.properties` and mod/plugin config files, as a form or as text, with search across all files (see below) (`server/configs.ts`,
  `server/formats.ts`). Live changes only through commands (difficulty, invite list) and Forge's own file watching. **Left out:** the
  Management Protocol of 1.21.9+, and plugin reload commands
- [x] "Make zip for friends": the mods friends must install, leaving out server-only ones
- [x] A page that explains how to let friends in from outside, under Players (`web/src/Friends.tsx`)
- [x] Command suggestions in the console, including commands from mods and plugins (`server/commands.ts`)
- [x] Starter mods/plugins added when a server is created, chosen by server type (`server/starter-mods.json`)
- [x] Delete a server: move it to Trash, put it back, or delete it forever
- [x] Start over with a new world in the same server, under Settings (`newWorld` in `server/manager.ts`). The old world is set aside and listed
  under Backups. Datapacks are copied along if wanted, and `serverconfig` always. Checked for real on Paper and Fabric 1.21.1 and Forge 1.20.1
- [x] Import an existing server by choosing its folder
- [x] Bring in a single-player or Essential world: drag the world folder as a .zip, fit it to the server type and version, and list the
  mods it needs that are missing. Work on a copy
- [x] Second copy of the newest backup on another machine or drive (a shared folder on the PC, or an external drive). Check that the copy
  is complete, and show clearly when the last good copy was made (`server/copies.ts`). Copies follow the newest backup of each server
- [x] Keep the laptop awake while a server is on, and warn when it runs on battery. Closing the lid must be set in Windows: explain how (`server/awake.ts`)

**Done when:** a Server Pack downloaded from CurseForge can be dragged in and played, and a restore has been tested successfully.
Only move the real world in after this phase.

### Phase 3: Convenience

- [x] Search and install mods/plugins/datapacks from Modrinth, including required dependencies (`server/modrinth.ts`, `server/addons.ts`)
- [x] Explain crashes: read the log and crash report, say which mod is the problem, and offer a fix or undo
- [x] Copy for AI: a button in the Console that copies the errors and facts about the server for any AI chat (`server/report.ts`). The panel sends
  nothing itself. IP addresses, passwords and chat are left out, and it asks for an answer in Thai
- [x] Clone a server, and save one as a template for new servers
- [x] Tools page: best settings, find what's slow, try mod updates in a copy, check the connection, disk space (see below)
- [x] Map page: pre-generate with Chunky from buttons, and watch the land fill in (see below) (`server/land.ts`, `server/land-worker.ts`)
- [x] Machine status (CPU, RAM, disk), TPS and online players
- [x] Players page: who is on, invite, operator, game mode, teleport, kick, ban, items, lost items back (see below) (`server/players.ts`)
- [x] Picture in the server list, under Settings. The page cuts any picture to 64 by 64 (`server/icon.ts`)
- [x] Quick buttons (time, weather)
- [x] Arclight as an extra server type (mods + plugins together), labelled "Experimental". Minecraft 1.21.1 on NeoForge or Fabric. Its Forge
  build for 1.21.1 does not start. **Left out:** switching an existing server; make a new one and bring the world in
- [x] Discord webhook alerts: server crashed, backup failed, disk nearly full (`server/alerts.ts`). The webhook URL is a secret: never send it back
  to the page or write it in a log. Checked against a stand-in only, never against Discord itself
- [x] Restart a server after a crash, at most 3 times in 15 minutes, and open the panel when someone signs in to Windows (`server/startup.ts`).
  Before that sign-in nothing runs. Servers do not start by themselves with the panel

### Later

Live map (BlueMap/Dynmap), Discord, auto-stop when empty, Wake-on-LAN, player stats

### Out of scope

- CurseForge API: files are downloaded on the PC and dragged onto the page instead
- Exposing the panel to the internet, or supporting multiple users

## Rules that must not be broken

### World data

- Develop and test against **test servers only**. Never point at the real world
- Never permanently delete a world. Before a restore, always move the current world aside first. Restore only while the server is stopped
- Backup while running: `save-off` → `save-all flush` → wait for the save to finish → copy → `save-on`.
  Always send `save-on`, even if the copy fails
- Always take a backup before switching an existing server to Arclight, and keep the original server files
- Deleting a server moves its whole folder to a `_trash` folder on the same drive. Only a stopped server can be deleted.
  Its backups are kept with it. Nothing leaves Trash by itself. "Delete forever" shows the name and size and asks again
- An imported server's folder belongs to the owner: also offer "Remove from panel", which leaves the files alone
- Before any move or delete, check that the resolved path is a server folder the panel knows, never a drive root or parent
- Skip `session.lock`; it is locked on Windows
- World folders changed in Minecraft 26.1: one folder for everything. Older Paper worlds use three. Back up and restore
  all of them together (see `docs/api-notes.md`)
- Moving a world to a newer Minecraft version cannot be reversed. Force a backup first, and never open a world with an
  older version than it was last used with
- Automatic cleanup may delete only scheduled backups, never ones the user made or ones made before a change

### Controlling Java

- Run `java` directly, not through a `.bat`, and never use `shell: true`
- Stop a server by sending `stop` to stdin, then wait. Force stop only when it hangs or the user asks
- Before the backend exits, shut the game servers down cleanly
- Before starting a server, check that its port is free, in case an old Java process is still running
- Modern Forge/NeoForge has no directly runnable jar; use `win_args.txt` under `libraries/`
- Fabric: `server.jar` in the folder is the vanilla one; run Fabric's own jar
- Arclight: loads both `mods/` and `plugins/`, so show both in the UI. Start with Minecraft 1.21.1 and
  offer only the loader/version combinations its official releases list. The first run without an accepted EULA installs the rest and stops,
  so the panel does that while installing. Its loader is in `row.build`: use `loaderOf()` and `hasPlugins()` instead of comparing types
- Folders the panel creates use plain English letters, because Java may fail to open others. The shown name can be in Thai.
  The main folder may still hold spaces or Thai letters

### Settings and config files

- Find files under `config/`, `plugins/*/`, `defaultconfigs/`, `kubejs/config/` and `<world>/serverconfig/`. Never offer files outside
  the server folder. Skip binaries, very large files and anything holding secrets the owner did not open
- `server.properties`: known keys get a friendly label, help text and limits. Unknown keys still appear, under their own name
- Mod configs become forms automatically: true/false is a switch, numbers and text are fields, and comments in the file are the help text.
  Forge/NeoForge TOML comments often state `Range:` and `Allowed Values:`; use them for limits and dropdowns
- Start with `.properties`, `.toml`, `.json`, `.json5` and `.yml`. Anything else, or anything that fails to parse, opens as text
- Change only the edited value in the original text. Keep comments, order and unknown keys; never rewrite the file from parsed data
- Check that the result still parses before saving, and keep the previous copy so one file can be undone alone
- Apply without a restart when it can be done, and label every setting "Applies now", "May apply now" or "Needs restart":
  - `server.properties`: never expect a running server to reread it. Minecraft 1.21.9+ can change many settings live through the
    Management Protocol (`minecraft:serversettings/<name>/set`: view and simulation distance, max players, difficulty, MOTD, allow flight,
    allowlist, spawn protection and more). Older versions: only what has a command, such as `difficulty` and `whitelist on`
  - The live change may not be saved to the file, so check, and write the file too. Keep the management port on localhost with its secret
  - Forge/NeoForge TOML: these loaders watch the files and reload them, but each mod decides whether it uses the new value.
    Look for the reload line in the log and say "May apply now". Some NeoForge 1.21.1 builds hang on stop after a live reload
    (NeoForge issue 1626): test the installed version, and hold the change until restart if it hangs
  - Paper plugins: use the plugin's own reload command if it has one. Never run `/reload`
  - Fabric and everything else: assume a restart unless the mod documents a reload command
- For "Needs restart", a running server may overwrite its files when it stops. Hold the change and write it after the server stops,
  before the next start. Offer "Restart now", with a warning in chat if players are online
- If a file changed on disk since it was opened, say so instead of overwriting it

### Tools and best settings

- Three presets: At home, Friends online, Heavy modpack. Show current value, suggested value and the reason, let each be unticked,
  back up first, then apply together with one-click undo. The numbers in the design are starting points, not measurements:
  keep them in one data file, vary them by server type, version and free memory, and adjust them after testing on the laptop
- Never suggest memory that leaves Windows less than about 4 GB. Never suggest `online-mode=false`
- Compression off is for LAN only. Turn it back on (`256`) when friends join over the internet
- Speed mods, offered in this order. Check on Modrinth that a build exists for the exact loader and version:
  - Always: Lithium (game logic), FerriteCore (memory), spark (finding lag), Chunky (land made ahead)
  - Slow chunks: C2ME (now has separate Fabric and NeoForge builds; label NeoForge "Experimental"), ScalableLux (lighting)
  - Big modpacks: ModernFix (start time and memory). Many mobs: ServerCore, with a warning that some options change gameplay
  - Not together: Moonrise with C2ME or ScalableLux/Starlight
  - Forge 1.20.1 and older need other builds or ports, so look them up instead of assuming
  - Skip any that the modpack already includes. Paper needs none: tune chunk rates in `paper-global.yml`
  - Back up first, add one at a time, and start the server between each
- Find what's slow: `spark profiler start --timeout 30 --save-to-file`, then read the saved file (`server/spark.ts`). Offer to install spark when
  missing. Never run `spark health`: newer versions upload that report, and anyone with the link can read it.
  spark does not see the network: check disk reads, Wi-Fi or cable, and view distance separately
- Try mod updates: clone, update the clone, start it on another port, look for errors, then stop it. Apply to the real server only
  after the owner agrees. Do not run both at once if memory is short
- Check the connection: is the port listening, is Java allowed in Windows Firewall on private networks, cable or Wi-Fi, version match.
  Explain a firewall fix instead of changing it silently
- Disk space: sizes of worlds, backups and Trash. Only suggest; the owner chooses what to remove
- Compare before and after with the same test, and offer undo if it got worse

### Datapacks

- They belong to a world, not a server: `<world>/datapacks/`. They work on every server type. Show them beside mods
- Accept a .zip or folder with `pack.mcmeta` at its top level. If it is one folder deeper, fix that. If the file is really a mod or a
  resource pack, say so. Compare the pack's format numbers with the server version and warn when they do not match
- Running server: `minecraft:reload`, then `datapack list`, `datapack enable "file/<name>" first|last|before|after`, `datapack disable`.
  Put quotes around names and check them. On Paper always write `minecraft:reload`; the plain `/reload` restarts plugins.
  Forge does not know the long name, so everywhere else it is plain `reload`
- After every change read the log. A broken pack can make the whole reload fail and keep the old data: say which pack, and switch it off
- Order matters: the last one loaded wins, so the top of our list is loaded last
- Enchantments, damage types and other dynamic registries need a real restart too: `/reload` looks fine but changes nothing. Inspect
  the pack's folders to decide between "Applies now" and "Needs restart"
- Packs that change land or add dimensions (look for `worldgen` or `dimension` in their data) also need one and affect only new land.
  Back up first, and warn before turning one off or removing it, because the world may then not open correctly
- Offer datapacks on the New server page too, since land packs are best added before the world exists
- If a server does not start because of a pack, offer a start in safe mode (`--safeMode` loads only the vanilla pack). Only on Vanilla
  and Paper: with mods it also leaves out their data. Forge never closes by itself after this failure, so the panel closes it

### Starter mods

Every new server gets a starter set. Ticked ones are installed unless the owner unticks them.

| Type | Ticked | Offered |
|---|---|---|
| Fabric | Fabric API, Lithium, FerriteCore, spark, Chunky | C2ME, ScalableLux |
| NeoForge | Lithium, FerriteCore, spark, Chunky | ModernFix, C2ME (Experimental) |
| Forge | FerriteCore, spark, Chunky | ModernFix |
| Paper | Chunky (newer Paper has spark built in) | LuckPerms, EssentialsX, CoreProtect |
| Arclight | spark, Chunky | none until tested |
| Vanilla | cannot load mods; suggest Fabric | |

- Keep the lists in one editable data file, so the owner can add their own
- Get files from Modrinth, for the exact loader and version, with required dependencies and hash check. If one has no build, skip it and
  say so; never stop the server from being created, and never use a file for another version. Some plugins may not be on Modrinth:
  then link to the official page and accept a dragged .jar
- Server Pack or imported server: compare by mod ID with what is already there. Show only what is missing, ticked off by default,
  because a pack may leave a mod out on purpose
- If the first start fails, retry without the starter set to learn whether it was the cause. The panel names the whole set, not the one mod

### Players

- Known players come from `usercache.json`, `whitelist.json`, `ops.json` and `banned-players.json`. Track who is online from the console,
  and confirm with `list` after the panel restarts. Use UUIDs as identity; names can change
- Offline details: player files (NBT, gzip) and stats JSON. Before 26.1 they are in `<world>/playerdata` and `<world>/stats`;
  from 26.1 in `<world>/players/data` and `<world>/players/stats`
- Files are out of date while someone plays. For online players ask the server with `data get entity <name> ...`, and hide it from the console
- Change things with commands while the server is on. While it is off, edit only the JSON lists, never the player files, except for a restore
- "Invite" is the whitelist. If the whitelist is off, say that anyone can join and offer to turn it on
- "Get lost items back": player offline only. Show the backup time and its items first. Keep the current file, then put back that one
  player's file from the backup. Position, level and health go back with it, and items still lying in the world could end up doubled.
  Some mods keep things elsewhere, such as backpacks or grave contents, so say what may be missing
- Player names go into commands: accept only `^[A-Za-z0-9_]{3,16}$` plus names the server itself reported (Bedrock names through Floodgate
  start with a dot). Never put other text into a command without checking it
- Ban and restore ask first. Items show names, not Minecraft textures

### Map and pre-generation

- Control Chunky through the console: `chunky world`, `shape`, `center`, `radius`, `pattern`, `start`, `pause`, `continue`, `cancel`.
  If Chunky is missing, offer to install it. Get percent, speed and time left from its progress messages
- Draw the map without any extra mod: each `.mca` region file begins with a 4096-byte table of 1024 entries, one per chunk.
  A non-zero entry means that chunk is saved. Read only that header, read-only, and only for files that changed
- The map can trail behind, because new chunks reach the disk when the server saves. Use Chunky's number for progress. Some saved
  chunks at the edges are only partly made, so do not promise that every colored chunk is finished
- One color for "saved" at once, then real land colors from chunk data, drawn in a worker and kept in `data/land/`. Chunks from before 1.18
  stay in one color. 26.4 stores blocks and `status` under other names than 1.21: look at real files when a new version comes
- Show players and spawn. "Pause while someone is playing" and "Turn off when done" are done by the panel
- Shapes, order and a second size are under "More choices" (`shared/area.ts`). Left out: `csv` and `world` patterns, `silent`, and `border`, which needs ChunkyBorder
- Check free disk space before starting and pause when it runs low
- Never offer `chunky trim` as a simple button: it deletes land. If added later, force a backup and show what will go
- For a full 3D view, link to or embed BlueMap when it is installed

### Console suggestions

- Read the commands from the running server instead of hardcoding them. After it is ready, send `help`, then
  `help <command>` for deeper levels, and parse the replies. Hide these requests and replies from the console view
- Paper replaces `help` with its own, so there it is `minecraft:help`. Plugins without real command trees only show `<args>`
- Cache per server. Refresh when the Minecraft version, mods or plugins change. The list in `docs/design` is sample data
- Fill in player names from who is online. Item and block names are not covered; a helper mod for that is a later idea

### Security

- Every API route requires login, except login itself and first-time password setup
- First-time setup works only from the laptop itself (localhost). Store the password hashed
- Uploads: validate file name and extension, limit size, and block zip entries that would escape the target folder
- Never run a `.bat`, `.ps1` or `.exe` that came inside a zip
- Downloads: use official sources, and verify the hash when one is provided
- Never commit `data/`, `.env` or any secret

## External sources

Endpoints are in `docs/api-notes.md`. They were researched, not called, so make one real request to each before building
on it. Paper's old v2 API is gone; use v3.

## Server performance

The owner has seen chunks load slower on a dedicated server than when hosting through Essential, so the panel should help here.

- Sensible default RAM, e.g. 4–6 GB
- Make `view-distance`, `simulation-distance` and `network-compression-threshold` easy to change
- Offer `sync-chunk-writes=false` as an option, with a warning that a power cut could corrupt the world

## Look and feel

- Dark, easy to read, works on a phone, tap targets at least 44px high
- Server status and the start/stop button visible on every page
- Confirm anything hard to undo, such as force stop or restore
- Error messages in plain English that say what happened and what to do next
- No Minecraft textures, fonts or logos

## How to work

- Before each phase, propose a short plan and wait for the owner to agree
- Test against a real server on Windows; a passing build is not enough
- Commit in small pieces, one feature at a time
- Talk to the owner in Thai; write code, comments and commits in English
