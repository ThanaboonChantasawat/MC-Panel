# API notes

Researched 29 December 2026 from docs and search results. **None of these endpoints were called while writing this.**
Make one real request to each before building on it. Items marked "verify" are the least certain.

Send this kind of User-Agent everywhere, with a real contact URL or email:

```
mc-panel/0.1.0 (https://github.com/<owner>/mc-panel)
```

## Java version per Minecraft version

| Minecraft | Java |
|---|---|
| 26.1 and later | 25 |
| 1.20.5 to 1.21.11 | 21 |
| 1.18 to 1.20.4 | 17 |

Do not hardcode this if it can be read: Mojang's per-version JSON has `javaVersion.majorVersion` (verify).
A 26.x server will not start on Java 21. Old Forge packs are picky, so give each server the exact version it wants.

Keep several Java versions side by side under `data/java/<major>/` and store the choice per server.
Do not touch the system-wide Java or PATH.

### Adoptium (Temurin)

- Latest build: `https://api.adoptium.net/v3/binary/latest/{major}/ga/windows/x64/{jdk|jre}/hotspot/normal/eclipse`
  (redirects to the file)
- To verify the download, get the matching release through `/v3/assets/...`, which includes checksums
- Docs: https://adoptium.net/installation/ci-scripts/

## Vanilla

- `https://piston-meta.mojang.com/mc/game/version_manifest_v2.json` (verify)
- Follow the version's `url`, then `downloads.server` for `url`, `sha1` and `size`

## Paper

- **Use v3 on `fill.papermc.io`.** The old `api.papermc.io/v2` has been shut down; many older examples still use it
- Versions: `GET https://fill.papermc.io/v3/projects/paper` (`versions` is an object grouped by version family)
- Builds: `GET https://fill.papermc.io/v3/projects/paper/versions/{version}/builds`
- Take the newest build with `channel == "STABLE"`. If there is none, say so instead of silently using another channel
- Download link: `downloads["server:default"].url`. Use it as given; do not build the URL yourself
- A generic User-Agent is rejected
- Docs: https://docs.papermc.io/misc/downloads-service/

## Fabric

- Game versions: `GET https://meta.fabricmc.net/v2/versions/game`
- Loaders for a version: `GET https://meta.fabricmc.net/v2/versions/loader/{game}`
- Installers: `GET https://meta.fabricmc.net/v2/versions/installer`
- Server launcher: `GET https://meta.fabricmc.net/v2/versions/loader/{game}/{loader}/{installer}/server/jar`
- The launcher downloads the remaining files on first run, so the first start needs internet
- Most mods also need Fabric API; offer it at creation

## NeoForge

- Versions: `https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml`
- Installer: `https://maven.neoforged.net/releases/net/neoforged/neoforge/{v}/neoforge-{v}-installer.jar`, with a `.sha256` beside it
- Install: `java -jar neoforge-{v}-installer.jar --installServer`, run inside the server folder
- Checked on 29 December 2026: from 26.1 builds have four numbers, such as `26.1.2.130` for Minecraft 26.1.2 and `26.2.0.95` for 26.2.
  Some Minecraft versions only have `-beta` builds, and those are not offered
- 21.1.x is for Minecraft 1.21.1. Minecraft 1.20.1 used the older `net/neoforged/forge` path
- Start with `@user_jvm_args.txt @libraries/net/neoforged/neoforge/{v}/win_args.txt nogui`
- Docs: https://docs.neoforged.net/user/docs/server

## Forge

- Recommended and latest builds: `https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json`
- Installer: `https://maven.minecraftforge.net/net/minecraftforge/forge/{mc}-{forge}/forge-{mc}-{forge}-installer.jar`
- `{mc}-{forge}-installer.jar.sha1` beside it holds the hash
- Checked on 29 December 2026 with 1.18.2, 1.20.1, 1.21.1 and 26.4.1: `--installServer` takes 30 to 60 seconds, exits with 0, and all of
  them start with `java @user_jvm_args.txt @libraries/net/minecraftforge/forge/{mc}-{forge}/win_args.txt nogui`.
  From 1.21.1 that file points to a `-shim.jar`; older ones list every library
- Forge's site sits behind Cloudflare. From Thailand its IPv4 route was seen crawling at about 10 KB/s while IPv6 was fast, so the panel
  tries IPv6 first (`server/download.ts`)
- Single downloads from Forge's site were seen arriving damaged. The installer then stops, but keeps the good files, so it is run again
- Some very old versions repeat the Minecraft version at the end of the file name

## Arclight (experimental)

Releases seen on https://github.com/IzzelAliz/Arclight/releases:

| Minecraft | Status | Loaders |
|---|---|---|
| 1.21.1 | Stable | Forge, NeoForge, Fabric |
| 1.21.11 | Pre-release | NeoForge, Fabric |
| 26.1.2 | Pre-release, Java 25 | NeoForge, Fabric, and Forge in the newest build |

Offer 1.21.1 only at first. Tried on 30 December 2026 with 1.0.1:

- NeoForge and Fabric install, start, make land with Chunky, load LuckPerms and stop
- Forge fails at every start: `Mixin [mixins.arclight.core.json:server.MinecraftServerMixin] ... FAILED during APPLY`. Not offered
- `java -jar arclight-....jar nogui`. The first run downloads about 200 MB, runs the loader's installer, and stops at the EULA with code 0
- Plain `help` and `reload` are Bukkit's. `minecraft:help` and `minecraft:reload` are the game's. The Nether and the End stay inside `world/`
- `https://api.github.com/repos/IzzelAliz/Arclight/releases` gives names and links, and a SHA-256 for files from mid-2025 on

## Modrinth

- Docs: https://docs.modrinth.com/api/ (base `https://api.modrinth.com/v2`)
- No key for reading. 300 requests per minute. A unique User-Agent is required
- Search: `/search` with `facets` for loader, game version and project type
- Files for a server: `/project/{id}/version` filtered by loader and game version (verify parameter names)
- Identify jars already in a folder by hash, and check for updates in bulk by hash
- Projects state whether client and server are `required`, `optional` or `unsupported` (verify). Use this for
  "Friends need this too" and for building the zip for friends
- Version files list hashes. Verify them after download

## World folders

This changed in 26.1. Backups and restores depend on it.

- **26.1 and later, every server type:** one folder. Nether and End are in `world/dimensions/minecraft/`
- **Before 26.1, Paper:** three folders, `world`, `world_nether` and `world_the_end`
- **Before 26.1, Vanilla, Fabric and Forge:** one folder, with `DIM-1` and `DIM1` inside

Player files moved too in 26.1: `playerdata` is now `players/data`, `stats` is `players/stats`, `advancements` is `players/advancements`.

Opening an old world in 26.1 or later converts it **permanently**. Force a backup before any version change, and
refuse to start a world on an older version than it was last opened with.

## Letting friends in from outside

The panel itself must never be exposed, only the game port.

| Option | Friends install something? | Notes |
|---|---|---|
| playit.gg | No | Fixed address, no router setup. Traffic goes through their service, so it can add delay |
| Tailscale | Yes, everyone | Private. Share only the server machine |
| Port forwarding | No | Needs router access and a public IP. Exposes the home IP |

Whichever is used, keep `online-mode=true` and turn the whitelist on.
