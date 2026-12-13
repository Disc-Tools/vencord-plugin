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

    if (!owner || owner.banned) return null;

    db.query(
        'UPDATE developer_api_tokens SET last_used_at = NOW() WHERE id = $1',
        [owner.token_id]
    ).catch(() => {});

    return { id: owner.user_id, isPremium: Boolean(owner.premium) };
}

async function pluginAuth(req, res, next) {
    try {
        const user = await resolveApiKey(req);
        if (!user) {
            return res.status(401).json({
                error: 'A valid API key is required.',
                reason: 'invalid_api_key'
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
                guildMember = {
                    nick: raw.nick || null,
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

module.exports = router;
