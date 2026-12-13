# Server patch for the Vencord plugin

**Status: DEPLOYED 2026-12-13** (prod-first, then pushed). disc-tools.de commit `b108b764631242f0a1e047d3a8eaf5c4b5ce1c79`. Deployed to both `/var/www/disc-tools.de/api` and the Disc-Tools API Pterodactyl volume; API restarted via Pterodactyl. No nginx change was needed (generic `/api/` location proxies to the API with headers intact).

Verified live 2026-12-13: no key / bad key / malformed key -> `401 {reason:"invalid_api_key"}` on both endpoints; synthetic Premium test key -> user lookup `200` (isPremium, remaining -1, guild role Founder) and username-history `200`; synthetic free key -> lookup `200` (remaining 2), history `403 premium_required`; invalid ID `400`; IP-allowlist mismatch `401`. Test keys/accounts were deleted afterwards. Site, `/api/auth/me` and `/api/announcements` stayed `200`.

Deviations from the original plan below, made after re-checking prod:
- vpnCheck skips **all** `/plugin/` paths after the IP-ban check, not only Bearer requests (a fake Bearer already bypassed it; keyless requests now get a clean 401 instead of a VPN 403, and the route still requires a valid key).
- The developer no-Premium (beta/exempt) role **is** replicated: exempt counts as Premium, mirroring `runDeveloperTool`. Key creation itself stays Premium-only (`requireDeveloperPremium` has no exempt path), so exempt only matters if Premium lapses after a key was created.
- Banned owners get `403 DEVELOPER_BANNED` and active developer restriction blocks get `429`, mirroring `runDeveloperTool`.
- `_guildMember` includes the team `role`, same shape as the website user lookup; responses send `Cache-Control: no-store`.
- One test request from the VPS egress IP got a Cloudflare "Just a moment" challenge (403 HTML) before succeeding on retry; if plugin users hit that, a Cloudflare WAF skip rule for `/api/plugin/*` may be worth adding.

## Why

Checked against prod (Disc-Tools API Pterodactyl volume, 2026-12-13):

| Endpoint | Auth today | Notes |
|---|---|---|
| `GET /api/username-history/:userId` | Website session cookie only | Premium only, requester + target opt-out. Live unauthenticated check: `403 {reason:"login_required"}` |
| `GET /api/user-lookup/:id` | Website session cookie only (`authMiddleware`) | Premium unlimited, else 3 free total (`user_lookup_usage`), shared with Account Checker. Live check: `401` |
| `GET /api/user-safety/:id` | Public, no auth | Returns safety flags + `compromised`. Still behind the VPN/hosting IP block for unauthenticated requests |
| Developer API keys (`dt_…`, Bearer) | Only `/api/v1/*` tools (link-cleaner, timestamp) on developers.disc-tools.de | Key creation + use are Premium-gated (or exempt role); optional IP allowlist; keys do **not** authorize the user tools above |
| CORS | Allowlist of disc-tools.de subdomains only | `discord.com` origin is blocked, which is why the plugin makes requests from Electron's main process (`native.ts`) instead of the renderer |

So an API key pasted into the plugin cannot call the existing endpoints.
The minimal fix is a small new router that accepts the developer API key,
resolves its owner, and applies the exact same Premium/free-limit/opt-out
rules as the website.

## Changes

### 1. New file: `api/routes/plugin.js`

Copy `plugin.js` from this folder into the API's `routes/` directory
(both the Pterodactyl volume copy that actually runs and the www/repo copy).

Endpoints:

- `GET /api/plugin/user/:id` — Discord user object (same shape as
  `/api/user-lookup/:id`, incl. `_guildMember`) + `safety`
  (flags + compromised) + `isPremium` + `remaining`.
  Free accounts: same shared 3-lookup limit, usage recorded in
  `user_lookup_usage` only after a successful Discord fetch.
- `GET /api/plugin/username-history/:id` — Premium only, same
  requester/target opt-out behaviour as the website, plus `safety`.

Auth: `Authorization: Bearer dt_…`, SHA-256 hash lookup in
`developer_api_tokens`, expiry + IP allowlist + `blocked_users` enforced
the same way as `runDeveloperTool` in `routes/auth.js`.
`last_used_at` is updated, and authenticated calls are logged to
`developer_api_requests` (with endpoint + final status) so they count
in the developer portal usage stats — added 2026-12-13, disc-tools.de
commit `0c6b4c1`.

Note: because creating a developer API key already requires Premium
(or the exempt role), in practice plugin users will be Premium. The
free-limit path still works if Premium later lapses while the key exists.

### 2. `api/index.js` — mount the router

Next to the other route mounts (around `app.use('/api', userSafetyRoutes);`):

```js
const pluginRoutes = require('./routes/plugin');
app.use('/api', pluginRoutes);
```

### 3. `api/middleware/vpnCheck.js` — let API-key requests skip the VPN check

Without this, plugin users on a VPN get `403 VPN/Proxy access restricted`
because they have no website session cookie. In `vpnMiddleware`, after the
IP-ban check and next to the session check, add:

```js
// Plugin API: a Bearer API key is authentication enough (the route
// itself validates the key); IP bans above still apply.
if (req.path.startsWith('/plugin/') && /^Bearer dt_/i.test(req.get('authorization') || '')) {
    return next();
}
```

### 4. Optional: `api/middleware/rateLimiter.js`

Add a path tier so plugin calls get the lookup limit (10/min/IP)
instead of the default 120/min:

```js
{ tier: 'plugin', paths: ['/api/plugin'], max: 10, window: 60 * 1000 },
```

### 5. Restart + verify

Restart the Disc-Tools API in Pterodactyl, then:

```sh
curl -i https://disc-tools.de/api/plugin/user/USER_ID
# expect 401 invalid_api_key

curl -i -H "Authorization: Bearer dt_YOUR_KEY" \
  https://disc-tools.de/api/plugin/user/USER_ID
# expect 200 { user: {...}, safety: {...}, isPremium: true, remaining: -1 }

curl -i -H "Authorization: Bearer dt_YOUR_KEY" \
  https://disc-tools.de/api/plugin/username-history/USER_ID
# expect 200 { history: [...], optedOut: false, safety: {...} }
```

No nginx change needed: `/api/plugin/...` falls under the existing
`/api` proxying (confirm the location isn't an allowlist of paths —
if it is, add `plugin`).

## Not done / open questions

- Deployed and pushed 2026-12-13 (see status at the top).
- Developer-portal usage stats count plugin calls since 2026-12-13 (`0c6b4c1`); earlier calls were not recorded.
- The exempt-role path is replicated (exempt = Premium). Key creation
  remains Premium-only, with no exempt path in the developer portal.
