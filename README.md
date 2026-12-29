# MC-Panel

A website for your own Minecraft servers. It runs on the laptop that hosts them, and you use it from any device at home.

**Now:** make Forge, Paper, Vanilla and Fabric servers, get the right Java automatically, start, stop, restart, live console, memory settings.
The plan for the rest is in [CLAUDE.md](CLAUDE.md).

## Start it on Windows

1. Install the LTS version of [Node.js](https://nodejs.org) on the laptop.
2. Double-click `start.bat`. The first time takes a few minutes.
3. The setup page opens. Choose a password and a folder for the servers, such as `D:\minecraft`.
4. On your PC or phone, open the address shown in the window, such as `http://192.168.1.50:3000`.

If Windows Firewall asks, allow **Node.js** and **Java** on **private** networks.

## Add mods to a Forge server

Until mods can be dragged onto the page, stop the server and copy the `.jar` files into the `mods` folder inside the server's folder
(shown under Settings). The folder appears after the first start. Everyone who joins needs the same Forge version and mods.

## Close it

Press `Ctrl+C` in the window, then wait until it says it is done. Closing the window with X gives servers only a few seconds to save.

## Keep it safe

- Do not open port 3000 on your router. This website is for your home network only.
- Backups come in Phase 2. Until then, use test worlds, not the one you care about.
- The panel's password and Java are in `data/`, which is never uploaded to GitHub.

## For developers

```
npm install
npm run dev:server   # panel on port 3000
npm run dev:web      # website with live reload on port 5173
npm test             # the server tests need a JDK (any recent version), and are skipped without one
```
