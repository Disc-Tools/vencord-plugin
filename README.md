# Disc-Tools Vencord Plugin

Right-click any user in Discord, or open their profile and click the **⋯** menu → **Disc-Tools** →

- **Username History** — recorded username changes (Premium)
- **Account Checker** — 0–100 score + factors, same scoring as the website
- **User Lookup** — account details, avatar/banner links
- Safety flags and compromised-account warnings show at the top of every view
- Right-click a server → **Disc-Tools** → **Server Lookup**
- Disc-Tools team only: right-click a message → **Disc-Tools** →
  **Mark author compromised** (uses the message's timestamp)

The plugin runs on your PC inside your Discord client. It only talks to
disc-tools.de, using your own Disc-Tools API key. Nobody else can see
that you're using it.

By Kebab — https://disc-tools.de

Download + install instructions for Windows, macOS and Linux:
https://disc-tools.de/download/vencord-plugin/

## Screenshots

![Username History in Discord](images/username-history.png)

<p>
  <img src="images/account-checker.png" alt="Account Checker with compromised-account and safety warnings in Discord" width="49%">
  <img src="images/user-lookup.png" alt="User Lookup in Discord" width="49%">
</p>

Names and IDs are blurred in these screenshots for privacy.

## Requirements

- Discord **desktop app** (or Vesktop) with Vencord built from source.
  Custom plugins can't be installed into the normal Vencord installer
  build, and the web version can't make the API requests.
- Disc-Tools **Premium** and an **API key** — create one at
  https://developers.disc-tools.de (the key is shown once, so copy it
  immediately; leave the IP allowlist empty unless you have a static IP).

## Install

1. Clone and build Vencord from source (needs Node 22+ and pnpm):

   ```sh
   git clone https://github.com/Vendicated/Vencord
   cd Vencord
   pnpm install --frozen-lockfile
   ```

2. Clone this plugin and copy the `discTools` folder into
   `Vencord/src/userplugins/`:

   ```sh
   git clone https://github.com/Disc-Tools/vencord-plugin
   cp -r vencord-plugin/discTools Vencord/src/userplugins/
   ```

   (On Windows, copy the folder in Explorer instead.) You should end up with:

   ```
   Vencord/src/userplugins/discTools/index.tsx
   Vencord/src/userplugins/discTools/native.ts
   ```

   Prefer a zip? The same files are on the
   [download page](https://disc-tools.de/download/vencord-plugin/).

3. Build and inject:

   ```sh
   cd Vencord
   pnpm build
   pnpm inject
   ```

   Pick your Discord install in the installer, then fully restart Discord.
   On **Vesktop** there's no inject step: set Developer Settings →
   Vencord Location to the `dist` folder instead.

4. In Discord: **Settings → Vencord → Plugins**, search **DiscTools**,
   enable it, open its settings (gear icon) and paste your API key
   (`dt_…`) into **API Key**. The server address is locked to
   `https://disc-tools.de` — your key can't be sent anywhere else.

5. Right-click any user, or open their profile and click the **⋯** menu → **Disc-Tools** → pick a tool.

## Updating

The plugin checks for updates at most once a day and shows one
notification when a new version is available (toggle: **Check for
updates** in the plugin settings). There's also a manual
**Check for updates** button in the plugin settings — when a newer
version exists it offers a **Copy update command** button with a
ready-to-paste download command for your OS. It can't update itself — Vencord
userplugins are compiled in and can't be hot-swapped — so updating is
one rebuild:

1. `git pull` in your `vencord-plugin` clone (or download the new zip).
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
- **Rate limited** — wait a minute; the API allows ~10 lookups/minute.
- Your API key is stored in your local Vencord settings on your PC and
  is only sent to disc-tools.de. Don't share it — anyone with the key
  can use your Premium lookups.

## Support

- Email: support@disc-tools.de
- Discord: https://discord.gg/rtRs8rhj5u

## Files

- `discTools/index.tsx` — context menu, modal UI, account-checker scoring
- `discTools/native.ts` — Electron main-process request helper
  (bypasses Discord CSP + API CORS; desktop only)
- `server-patch/` — the server-side API this plugin talks to, with
  deployment notes (already live on disc-tools.de)

## License

GPL-3.0 — see [LICENSE](LICENSE). Copyright (C) 2026 Kebab / Disc-Tools.

Not affiliated with Discord Inc. or the Vencord project. Client mods
are against Discord's Terms of Service — use at your own risk.
