// Disc-Tools plugin API (Vencord userplugin).
//
// Why this exists: the website endpoints (/api/user-lookup/:id,
// /api/username-history/:userId) only accept the website session cookie.
// Developer API keys (dt_...) only worked for the /api/v1 tools on
// developers.disc-tools.de. This router lets a developer API key call
// the user tools from outside the browser, applying exactly the same
// rules as the website:
//   - user lookup: Premium unlimited, otherwise 3 free total, shared
//     with the website via user_lookup_usage
//   - username history: Premium only, requester + target opt-out
//     respected, same as /api/username-history/:userId
//   - safety flags + compromised mark: same data as the public
//     /api/user-safety/:id endpoint
//   - developer no-Premium (beta/exempt) role: treated as Premium,
//     mirroring runDeveloperTool in routes/auth.js. Note key creation
//     itself is Premium-only (requireDeveloperPremium has no exempt
//     path), so exempt only matters if Premium lapses after a key was
//     created. Active developer restriction blocks also apply.
//
// Mount in index.js next to userSafetyRoutes:
//   const pluginRoutes = require('./routes/plugin');
//   app.use('/api', pluginRoutes);
//
// Also see SERVER-PATCH.md for the vpnCheck + rateLimiter tweaks.

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const { getClientIp } = require('../utils/clientIp');
const { discordFetch } = require('../utils/discord');
const developerRestrictions = require('../utils/developerRestrictions')(db);

// Same role as DEVELOPER_NO_PREMIUM_ROLE in routes/auth.js (also the
// beta role in index.js).
const DEVELOPER_NO_PREMIUM_ROLE = '1513630971679736078';

// Same team roles as /api/user-lookup/:id in index.js, so _guildMember
// has the same shape here.
const TEAM_ROLES = [
    { id: '1503064097040629891', name: 'Founder', priority: 1, color: '#5865F2' },
    { id: '1503064197704061109', name: 'Co-Founder', priority: 2, color: '#4752C4' },
    { id: '1548803044643176488', name: 'Manager', priority: 3, color: '#206694' },
    { id: '1503064289915965621', name: 'Sr. Admin', priority: 4, color: '#E74C3C' },
    { id: '1503064343837937795', name: 'Admin', priority: 5, color: '#E67E22' },
    { id: '1503064391564791899', name: 'Sr. Moderator', priority: 6, color: '#F1C40F' },
    { id: '1503064448267718760', name: 'Moderator', priority: 7, color: '#2ECC71' },
    { id: '1503064501573124276', name: 'Developer', priority: 8, color: '#1ABC9C' },
    { id: '1503064547966058626', name: 'Helper', priority: 9, color: '#3498DB' }
];

const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD_ID = process.env.GUILD_ID || '1502369884322136326';

const SAFETY_CATEGORIES = {
    swatting: 'Swatter',
    doxxing: 'Doxxer',
    ddos: 'DDoSer',
    sexual_offenses: 'Sexual Offender',
    harassment: 'Harassment',
    scam: 'Scammer',
    other: 'Safety Risk'
};

// Resolve a developer API key (Authorization: Bearer dt_...) to its
// owner, enforcing expiry, IP allowlist and bans the same way
// runDeveloperTool in routes/auth.js does.
async function resolveApiKey(req) {
    const match = /^Bearer (dt_[A-Za-z0-9_-]{43})$/i.exec(req.get('Authorization') || '');
    if (!match) return null;
    const digest = crypto.createHash('sha256').update(match[1]).digest('hex');
    const clientIP = getClientIp(req);

    const { rows: [owner] } = await db.query(`
        SELECT token.id::text AS token_id, token.user_id,
            EXISTS (
                SELECT 1 FROM premium_users
                WHERE user_id = token.user_id AND active = true
                    AND (expires_at IS NULL OR expires_at > NOW())
            ) AS premium,
            EXISTS (
                SELECT 1 FROM blocked_users WHERE blocked_users.user_id = token.user_id
            ) AS banned
        FROM developer_api_tokens AS token
        WHERE token_hash = $1 AND (expires_at IS NULL OR expires_at > NOW())
            AND CASE
                WHEN allowed_ips IS NULL THEN allowed_ip IS NULL OR allowed_ip = $2::inet
                ELSE cardinality(allowed_ips) = 0 OR $2::inet = ANY(allowed_ips)
            END
    `, [digest, clientIP === 'unknown' ? null : clientIP]);

    if (!owner) return null;
    if (owner.banned) return { banned: true };

    let exempt = false;
    if (!owner.premium && BOT_TOKEN) {
        try {
            const member = await discordFetch(
                `https://discord.com/api/v10/guilds/${GUILD_ID}/members/${owner.user_id}`,
                BOT_TOKEN, 'Bot '
            );
            exempt = (member.roles || []).includes(DEVELOPER_NO_PREMIUM_ROLE);
        } catch (err) {
            // Not a guild member = not exempt (mirrors runDeveloperTool).
            if (!(err.response && err.response.status === 404)) throw err;
        }
    }

    db.query(
        'UPDATE developer_api_tokens SET last_used_at = NOW() WHERE id = $1',
        [owner.token_id]
    ).catch(() => {});

    return {
        id: owner.user_id,
        tokenId: owner.token_id,
        isPremium: Boolean(owner.premium) || exempt,
        exempt
    };
}

async function pluginAuth(req, res, next) {
    res.set('Cache-Control', 'no-store');
    const started = performance.now();
    try {
        const user = await resolveApiKey(req);
        if (!user) {
            return res.status(401).json({
                error: 'A valid API key is required.',
                reason: 'invalid_api_key'
            });
        }
        if (user.banned) {
            res.set('X-Developer-Access-Block', 'banned');
            return res.status(403).json({
                error: 'Developer access has been banned.',
                code: 'DEVELOPER_BANNED'
            });
        }
        // Count authenticated plugin calls in the developer portal
        // usage/request logs, same table as the /api/v1 tools
        // (runDeveloperTool in routes/auth.js). Mirrors v1: invalid
        // keys and banned owners are not logged; everything after
        // auth is, including 400/403/429/5xx, with the final status.
        // Fire-and-forget so logging can never break the response.
        res.once('finish', () => {
            const endpoint = req.path.startsWith('/plugin/username-history/')
                ? 'GET /api/plugin/username-history/:id'
                : req.path === '/plugin/compromised' ? 'POST /api/plugin/compromised'
                : 'GET /api/plugin/user/:id';
            db.query(`
                INSERT INTO developer_api_requests (id, user_id, token_id, token_name, status, duration_ms, endpoint)
                SELECT $1, user_id, id, name, $2, $3, $4
                FROM developer_api_tokens
                WHERE id = $5 AND user_id = $6
            `, [
                crypto.randomUUID(),
                res.statusCode,
                Math.round(performance.now() - started),
                endpoint,
                user.tokenId,
                user.id
            ]).catch(err => {
                console.warn('[PLUGIN API] Could not record request:', err.code || 'database error');
            });
        });
        const retryAfter = await developerRestrictions.activeBlock(user.id, user.tokenId);
        if (retryAfter) {
            res.setHeader('Retry-After', String(retryAfter));
            return res.status(429).json({
                error: 'Too many requests',
                retryAfterSeconds: retryAfter
            });
        }
        req.pluginUser = user;
        next();
    } catch (err) {
        console.error('[PLUGIN API] Auth failed:', err.message);
        res.status(503).json({ error: 'The plugin API is temporarily unavailable.' });
    }
}

async function getSafety(targetUserId) {
    const result = await db.query(`
        SELECT category, created_at
        FROM user_safety_flags
        WHERE target_user_id = $1 AND resolved_at IS NULL
        ORDER BY created_at DESC
    `, [targetUserId]);
    let compromised = null;
    try {
        const compromisedResult = await db.query(`
            SELECT compromised_at, has_time
            FROM compromised_users
            WHERE user_id = $1
        `, [targetUserId]);
        if (compromisedResult.rows.length > 0) {
            compromised = {
                compromisedAt: compromisedResult.rows[0].compromised_at,
                hasTime: compromisedResult.rows[0].has_time !== false
            };
        }
    } catch (err) {
        console.error('[PLUGIN API] Compromised lookup failed:', err.message);
    }
    return {
        marked: result.rows.length > 0,
        flags: result.rows.map(row => ({
            category: row.category,
            label: SAFETY_CATEGORIES[row.category] || SAFETY_CATEGORIES.other,
            createdAt: row.created_at
        })),
        compromised
    };
}

// GET /api/plugin/version — public, no API key. The plugin checks this
// at most once a day and shows one notification when a newer version
// exists; it never downloads or runs remote code (updating = rebuild).
// Covered by the existing 'plugin' rate-limit tier (10/min/IP).
router.get('/plugin/version', (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({
        version: '1.3.0',
        downloadUrl: 'https://disc-tools.de/download/vencord-plugin/',
        notes: 'Locked to disc-tools.de, manual update check in settings, team can mark compromised from a message.'
    });
});

// GET /api/plugin/user/:id — user lookup + account-checker inputs +
// safety/compromised, in one call so the plugin doesn't burn multiple
// free lookups. Same free limit as the website (3 total, shared).
router.get('/plugin/user/:id', pluginAuth, async (req, res) => {
    try {
        const userId = req.params.id;
        if (!/^\d{17,20}$/.test(userId)) {
            return res.status(400).json({ error: 'Invalid User ID' });
        }
        const user = req.pluginUser;

        let used = 0;
        if (!user.isPremium) {
            const usage = await db.query(
                'SELECT COUNT(*) AS cnt FROM user_lookup_usage WHERE user_id = $1',
                [user.id]
            );
            used = parseInt(usage.rows[0]?.cnt, 10) || 0;
            if (used >= 3) {
                return res.status(403).json({
                    error: 'Free limit reached',
                    reason: 'free_limit_reached',
                    remaining: 0,
                    maxFree: 3,
                    used: 3
                });
            }
        }

        if (!BOT_TOKEN) {
            return res.status(503).json({ error: 'Bot token not configured' });
        }

        let discordUser;
        try {
            discordUser = await discordFetch(`https://discord.com/api/v10/users/${userId}`, BOT_TOKEN, 'Bot ');
        } catch (err) {
            const status = err.response ? err.response.status : 502;
            if (status === 404) return res.status(404).json({ error: 'User not found' });
            console.error('[PLUGIN API] Discord API error:', err.message);
            return res.status(502).json({ error: 'Failed to fetch user from Discord' });
        }

        if (!user.isPremium) {
            await db.query(
                'INSERT INTO user_lookup_usage (user_id) VALUES ($1)',
                [user.id]
            ).catch(err => console.error('[PLUGIN API] Usage insert failed:', err.message));
            used += 1;
        }

        let guildMember = null;
        try {
            const raw = await discordFetch(
                `https://discord.com/api/v10/guilds/${GUILD_ID}/members/${userId}`,
                BOT_TOKEN, 'Bot '
            );
            if (raw && raw.user) {
                const matchedRoles = (raw.roles || [])
                    .map(r => TEAM_ROLES.find(t => t.id === r))
                    .filter(Boolean)
                    .sort((a, b) => a.priority - b.priority);
                guildMember = {
                    nick: raw.nick || null,
                    role: matchedRoles.length > 0 ? matchedRoles[0] : null,
                    joinedAt: raw.joined_at || null
                };
            }
        } catch {
            guildMember = null;
        }

        const safety = await getSafety(userId).catch(() => ({
            marked: false, flags: [], compromised: null
        }));

        res.json({
            user: { ...discordUser, _guildMember: guildMember },
            safety,
            isPremium: user.isPremium,
            exempt: user.exempt,
            remaining: user.isPremium ? -1 : Math.max(0, 3 - used)
        });
    } catch (err) {
        console.error('[PLUGIN API] User lookup failed:', err.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// GET /api/plugin/username-history/:id — Premium only, same opt-out
// rules as the website endpoint.
router.get('/plugin/username-history/:id', pluginAuth, async (req, res) => {
    try {
        const userId = req.params.id;
        if (!/^\d{17,20}$/.test(userId)) {
            return res.status(400).json({ error: 'Invalid user ID' });
        }
        const user = req.pluginUser;

        const requesterOptout = await db.query(
            'SELECT 1 FROM username_history_optout WHERE user_id = $1',
            [user.id]
        );
        if (requesterOptout.rows.length > 0) {
            return res.status(403).json({
                error: 'Access denied',
                reason: 'optout',
                optedOut: true
            });
        }

        if (!user.isPremium) {
            return res.status(403).json({
                error: 'Access denied',
                reason: 'premium_required',
                isPremium: false
            });
        }

        const targetOptout = await db.query(
            'SELECT 1 FROM username_history_optout WHERE user_id = $1',
            [userId]
        );
        const safety = await getSafety(userId).catch(() => null);
        if (targetOptout.rows.length > 0) {
            return res.json({ history: [], optedOut: true, safety });
        }

        const result = await db.query(
            `SELECT old_username, new_username, changed_at
             FROM username_history
             WHERE user_id = $1
             ORDER BY changed_at DESC`,
            [userId]
        );

        res.json({ history: result.rows, optedOut: false, safety });
    } catch (err) {
        console.error('[PLUGIN API] Username history failed:', err.message);
        res.status(500).json({ error: 'Failed to fetch username history' });
    }
});

// POST /api/plugin/compromised — team only. Right-click a message in
// the plugin -> mark author compromised at that message's timestamp.
// Team check is server-side (guild roles), never trust the client.
router.post('/plugin/compromised', pluginAuth, async (req, res) => {
    try {
        const userId = String(req.body?.userId || '');
        const ts = new Date(req.body?.timestamp || '');
        if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Invalid User ID' });
        if (isNaN(ts.getTime()) || ts.getTime() > Date.now() + 86400000 || ts.getTime() < 1420070400000) {
            return res.status(400).json({ error: 'Invalid timestamp' });
        }
        if (!BOT_TOKEN) return res.status(503).json({ error: 'Bot token not configured' });
        let member;
        try {
            member = await discordFetch(`https://discord.com/api/v10/guilds/${GUILD_ID}/members/${req.pluginUser.id}`, BOT_TOKEN, 'Bot ');
        } catch {
            return res.status(403).json({ error: 'Team only', reason: 'team_only' });
        }
        const teamIds = TEAM_ROLES.map(r => r.id);
        if (!(member.roles || []).some(r => teamIds.includes(r))) {
            return res.status(403).json({ error: 'Team only', reason: 'team_only' });
        }
        await db.query(`
            INSERT INTO compromised_users (user_id, compromised_at, has_time, marked_by, marked_at, updated_at)
            VALUES ($1, $2, TRUE, $3, NOW(), NOW())
            ON CONFLICT (user_id) DO UPDATE SET compromised_at = EXCLUDED.compromised_at, has_time = TRUE,
                marked_by = EXCLUDED.marked_by, marked_at = NOW(), updated_at = NOW()
        `, [userId, ts.toISOString(), req.pluginUser.id]);
        res.json({ ok: true, userId, compromisedAt: ts.toISOString() });
    } catch (err) {
        console.error('[PLUGIN API] Compromised mark failed:', err.message);
        res.status(500).json({ error: 'Failed to mark compromised' });
    }
});

module.exports = router;

