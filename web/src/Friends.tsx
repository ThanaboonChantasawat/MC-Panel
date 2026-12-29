import { useState, type ReactNode } from 'react'
import type { Machine, ServerInfo } from '../../shared/types.ts'
import { ForFriends } from './Modrinth.tsx'

const Steps = ({ children }: { children: ReactNode }) => <ol className="flex list-decimal flex-col gap-2 pl-5 text-soft">{children}</ol>
const Out = ({ to, children }: { to: string; children: ReactNode }) => <a href={to} target="_blank" rel="noreferrer" className="text-play underline">{children}</a>

/** Explains how friends join, at home and from outside */
export function FriendsGuide({ server, machine, inviteOnly, checksAccounts }: { server: ServerInfo; machine?: Machine; inviteOnly: boolean; checksAccounts: boolean }) {
  const [way, setWay] = useState<'home' | 'playit' | 'tailscale' | 'router'>('home')
  const port = server.port
  const address = `${machine?.addresses[0] ?? 'localhost'}:${port}`
  const modded = server.type === 'forge' || server.type === 'neoforge' || server.type === 'fabric'
  const ways = [['home', 'Same Wi-Fi'], ['playit', 'playit.gg'], ['tailscale', 'Tailscale'], ['router', 'Your router']] as const
  return (
    <section className="flex flex-col gap-5 border-t border-raised pt-7">
      <div>
        <h2 className="text-xl font-semibold">How friends join</h2>
        <p className="text-soft">They need Minecraft Java Edition {server.version}{modded ? ', the same mod loader and the same mods' : ''}.</p>
      </div>
      <div className="flex flex-wrap gap-1">
        {ways.map(([k, name]) => <button key={k} type="button" aria-pressed={way === k} onClick={() => setWay(k)} className="min-h-11 bg-side px-4 font-semibold text-dim aria-pressed:bg-raised aria-pressed:text-ink">{name}</button>)}
      </div>
      {way !== 'home' && !inviteOnly && <p className="bg-side p-4 text-bad-ink">Turn on "Only let invited players in" above before you open the server to the outside. Strangers look for open servers all day.</p>}
      {way !== 'home' && !checksAccounts && <p className="bg-side p-4 text-bad-ink">This server does not check accounts, so anyone could join under your name. Turn on "Check accounts with Mojang" under Configs first.</p>}
      {way === 'home' && (
        <Steps>
          <li>In the game: Multiplayer, Add Server, and type <strong className="font-mono text-ink">{address}</strong></li>
          <li>If it does not connect, allow Java for private networks when Windows asks, and set the home Wi-Fi to Private in Windows</li>
        </Steps>
      )}
      {way === 'playit' && (
        <>
          <p>Friends install nothing, and the router stays as it is. Everything goes through the playit.gg service, which can add some delay.</p>
          <Steps>
            <li>On the laptop, get the program from <Out to="https://playit.gg/download">playit.gg</Out> and make an account</li>
            <li>Add a tunnel of the type Minecraft Java, with local port <strong className="text-ink">{port}</strong></li>
            <li>Send friends the address that playit.gg shows. It stays the same</li>
          </Steps>
        </>
      )}
      {way === 'tailscale' && (
        <>
          <p>The most private way. Everyone installs a small free program, and only they can reach the laptop.</p>
          <Steps>
            <li>Install <Out to="https://tailscale.com/download">Tailscale</Out> on the laptop and sign in</li>
            <li>In its admin page, share only the laptop with your friends, not your whole network</li>
            <li>Friends install it too and accept the invitation</li>
            <li>They join with the laptop's Tailscale address, which starts with 100, followed by <strong className="text-ink">:{port}</strong></li>
          </Steps>
        </>
      )}
      {way === 'router' && (
        <>
          <p>The fastest, but it needs a public address from your internet provider and shows your home address to friends. Many providers in Thailand do not give one by default.</p>
          <Steps>
            <li>Open your router's page and find Port Forwarding</li>
            <li>Send TCP port <strong className="text-ink">{port}</strong> to <strong className="font-mono text-ink">{machine?.addresses[0] ?? 'the laptop'}</strong>. Never forward the port of this panel</li>
            <li>Friends join with your public address, followed by :{port}</li>
          </Steps>
        </>
      )}
      {way !== 'home' && <p className="text-dim">If compression was turned off for playing at home, set "Compress network data from" back to 256 under Configs.</p>}
      {modded && <ForFriends server={server} />}
    </section>
  )
}
