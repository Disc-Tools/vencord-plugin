# Disc-Tools Vencord Plugin (MVP)

Right-click any user in Discord, or open their profile and click the **⋯** menu → **Disc-Tools** →

- **Username History** — recorded username changes (Premium)
- **Account Checker** — 0–100 score + factors, same scoring as the website
- **User Lookup** — account details, avatar/banner links
- Safety flags and compromised-account warnings show at the top of every view

The plugin runs on your PC inside your Discord client. It only talks to
disc-tools.de, using your own Disc-Tools API key. Nobody else can see
that you're using it.

By Kebab — https://disc-tools.de

Download + install instructions for Windows, macOS and Linux:
https://disc-tools.de/download/vencord-plugin/

## Requirements

- Discord **desktop app** (or Vesktop) with Vencord built from source.
  Custom plugins can't be installed into the normal Vencord installer
  build, and the web version can't make the API requests.
- A Disc-Tools **API key** — create one at
  https://developers.disc-tools.de (Premium required; the key is shown
  once, so copy it immediately).
- The Disc-Tools server must have the plugin API enabled
  (see `server-patch/SERVER-PATCH.md` — server-side, done by Kebab).

## Install

1. Clone and build Vencord from source (needs Node 22+ and pnpm):

   ```sh
   git clone https://github.com/Vendicated/Vencord
   cd Vencord
   pnpm install --frozen-lockfile
   ```

2. Copy the `discTools` folder from this repo/zip into
   `Vencord/src/userplugins/` so you have:

   ```
   Vencord/src/userplugins/discTools/index.tsx
   Vencord/src/userplugins/discTools/native.ts
   ```

3. Build and inject:

   ```sh
   pnpm build
   pnpm inject
   ```

   Pick your Discord install in the installer, then fully restart Discord.

4. In Discord: **Settings → Vencord → Plugins**, search **DiscTools**,
   enable it, open its settings (gear icon) and paste your API key
   (`dt_…`) into **API Key**. Leave **Base URL** as
   `https://disc-tools.de` unless told otherwise.

5. Right-click any user, or open their profile and click the **⋯** menu → **Disc-Tools** → pick a tool.

## Updating

The plugin checks for updates at most once a day and shows one
notification when a new version is available (toggle: **Check for
updates** in the plugin settings). It can't update itself — Vencord
userplugins are compiled in and can't be hot-swapped — so updating is
one rebuild:

1. Download the new zip (or `git pull` if you cloned this repo).
2. Replace the `discTools` folder in `Vencord/src/userplugins/` with
   the new one.
3. `pnpm build` in the Vencord folder, then restart Discord.
   No re-inject needed, and your settings/API key survive.

## Notes / troubleshooting

- **"No API key set"** — paste your key in the plugin settings (step 4).
- **"API key rejected"** — key is wrong/expired, or it has an IP
  allowlist that doesn't include your current IP. Create a fresh key
  at developers.disc-tools.de (leave the IP allowlist empty unless you
  have a static IP).
- **"Premium required" / "Free limit reached"** — username history is
  Premium-only; lookups are 3 free total, then Premium (€4.99/month or
  €4.99 single month, PayPal or card) at https://dash.disc-tools.de/premium
- **"Not found" for every user** — the server plugin API isn't enabled
  yet.
- **Rate limited** — wait a minute; the API allows ~10 lookups/minute.
- Your API key is stored in your local Vencord settings on your PC and
  is only sent to disc-tools.de. Don't share it — anyone with the key
  can use your Premium lookups.

## Files

- `discTools/index.tsx` — context menu, modal UI, account-checker scoring
- `discTools/native.ts` — Electron main-process request helper
  (bypasses Discord CSP + API CORS; desktop only)
- `server-patch/` — the server-side API addition this plugin needs,
  with deployment notes
