# MC-Panel

A website for your own Minecraft servers. It runs on the laptop that hosts them, and you use it from any device at home.

It makes Forge, NeoForge, Fabric, Paper, Vanilla and Arclight (experimental) servers with the right Java, takes Server Packs, mods, plugins,
datapacks and worlds by drag and drop, and has backups, players, a map, settings files and tools for finding out what is slow or broken.
What has been tried and what has not is in [CLAUDE.md](CLAUDE.md).

## Start it on Windows

1. Install the LTS version of [Node.js](https://nodejs.org) on the laptop.
2. Double-click `start.bat`. The first time takes a few minutes.
3. The setup page opens. Choose a password and a folder for the servers, such as `D:\minecraft`.
4. On your PC or phone, open the address shown in the window, such as `http://192.168.1.50:3000`.

If Windows Firewall asks, allow **Node.js** and **Java** on **private** networks. It asks once for each Java version the panel installs.

## Add mods

1. Stop the server and open its **Mods** tab (**Plugins** on Paper).
2. Drop the `.jar` files on the page, or press **Choose files**. Files made for another loader are refused, with the reason.
3. Press **Play**. If a mod needs another one that is missing, the page says which.

**Mods this server does not need**, lower on that tab, finds mods made only for the players' own game and turns them off together.

The On/Off button keeps a mod but stops the game from loading it. Turning off a mod that adds blocks or items removes them from the world.
A backup is made before the first change after playing, so you can go back. Everyone who joins needs the same loader version and most of the same mods.

## Useful on the laptop

The page **This laptop** has a second copy of backups on another drive, messages on Discord, and opening the panel when you sign in to Windows.
A server that crashes starts again by itself, up to 3 times in 15 minutes. You can turn that off in its **Settings**.

## Close it

Press `Ctrl+C` in the window, then wait until it says it is done. Closing the window with X gives servers only a few seconds to save.

## Keep it safe

- Do not open port 3000 on your router. This website is for your home network only.
- Backups are in each server's **Backups** tab: made by hand, every 3 hours while the server is on, and before mods change.
  They are kept in `data/backups/` on this computer, so a broken drive takes them too, unless you set a **Second copy** on the page **This laptop**.
- The panel's password and Java are in `data/`, which is never uploaded to GitHub.

## For developers

```
npm install
npm run dev:server   # panel on port 3000
npm run dev:web      # website with live reload on port 5173
npm test             # the server tests need a JDK (any recent version), and are skipped without one
```
