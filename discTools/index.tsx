/*
 * Vencord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Disc-Tools userplugin by Kebab (disc-tools.de).
 * Right-click a user, or open a user's profile and click the ⋯ menu,
 * -> Disc-Tools -> Username History / Account Checker / User Lookup.
 * Data comes from the Disc-Tools API; the request runs in Electron's main
 * process (native.ts) with the API key from the plugin settings.
 */

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import * as DataStore from "@api/DataStore";
import { showNotification } from "@api/Notifications";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import type { RenderModalProps, User } from "@vencord/discord-types";
import { Menu, Modal, openModal, useEffect, useState } from "@webpack/common";

const Native = VencordNative.pluginHelpers.DiscTools as PluginNative<typeof import("./native")>;

// Bump on every release; the server reports the latest version at
// GET /api/plugin/version and the plugin notifies once per new version
// (it never downloads or runs remote code — updating is a rebuild).
const PLUGIN_VERSION = "1.3.1";

const settings = definePluginSettings({
    apiKey: {
        type: OptionType.STRING,
        description: "Disc-Tools API key (starts with dt_). Create one at developers.disc-tools.de — Premium required.",
        default: ""
    },
    checkForUpdates: {
        type: OptionType.BOOLEAN,
        description: "Check for plugin updates (at most once a day) and show one notification when a new version is available.",
        default: true
    }
});

type View = "history" | "account" | "lookup";

interface SafetyFlag {
    category: string;
    label: string;
    createdAt: string;
}

interface SafetyInfo {
    marked: boolean;
    flags: SafetyFlag[];
    compromised: { compromisedAt: string; hasTime: boolean; } | null;
}

interface DiscordUser {
    id: string;
    username: string;
    global_name?: string | null;
    discriminator?: string;
    avatar?: string | null;
    banner?: string | null;
    bot?: boolean;
    public_flags?: number;
    premium_since?: string | null;
    avatar_decoration_data?: { asset?: string; } | null;
    display_name_styles?: { font_id?: number; } | null;
    clan?: { tag?: string; } | null;
    _guildMember?: { nick?: string | null; joinedAt?: string | null; } | null;
}

interface HistoryEntry {
    old_username: string;
    new_username: string;
    changed_at: string;
}

type LoadState =
    | { kind: "loading"; }
    | { kind: "error"; title: string; body: string; premium?: boolean; }
    | { kind: "user"; user: DiscordUser; safety: SafetyInfo; remaining: number; }
    | { kind: "history"; history: HistoryEntry[]; optedOut: boolean; safety: SafetyInfo | null; };

const DISCORD_EPOCH_MS = 1420070400000n;

function snowflakeDate(id: string): Date | null {
    try {
        return new Date(Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS));
    } catch {
        return null;
    }
}

function daysOld(id: string): number | null {
    const d = snowflakeDate(id);
    if (!d) return null;
    return Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
}

function fmtDate(value: string | Date | null | undefined): string {
    if (!value) return "Unknown";
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return "Unknown";
    return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

function avatarUrl(u: DiscordUser): string {
    if (!u.avatar) {
        let idx = 0;
        try { idx = Number((BigInt(u.id) >> 22n) % 6n); } catch { /* keep 0 */ }
        return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
    }
    const ext = u.avatar.startsWith("a_") ? "gif" : "webp";
    return `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.${ext}?size=256`;
}

function bannerUrl(u: DiscordUser): string | null {
    if (!u.banner) return null;
    const ext = u.banner.startsWith("a_") ? "gif" : "webp";
    return `https://cdn.discordapp.com/banners/${u.id}/${u.banner}.${ext}?size=1024`;
}

// Mirrors the scoring on disc-tools.de/tools/account-checker/ so the
// plugin and the website agree: value = 100 - (sum of "bad" points).
function computeScore(u: DiscordUser) {
    const factors: { label: string; points: number; type: "bad" | "good" | "neutral"; }[] = [];
    const days = daysOld(u.id);

    if (days != null) {
        if (days < 7) factors.push({ label: `Account is only ${days} day${days === 1 ? "" : "s"} old`, points: 35, type: "bad" });
        else if (days < 30) factors.push({ label: `Account is under a month old (${days} days)`, points: 25, type: "bad" });
        else if (days < 90) factors.push({ label: `Account is under 3 months old (${days} days)`, points: 15, type: "bad" });
        else if (days < 180) factors.push({ label: `Account is under 6 months old (${days} days)`, points: 8, type: "bad" });
        else if (days < 365) factors.push({ label: `Account is under a year old (${days} days)`, points: 4, type: "bad" });
        else factors.push({ label: `Account is ${days} days old`, points: 0, type: "good" });
    }

    if (!u.avatar) factors.push({ label: "Default avatar (no custom avatar set)", points: 15, type: "bad" });
    else factors.push({ label: "Has a custom avatar", points: 0, type: "good" });

    if (u.bot) {
        factors.push({ label: "Bot account", points: 0, type: "neutral" });
    } else if (!u.public_flags) {
        factors.push({ label: "No badges on the account", points: 10, type: "bad" });
    } else {
        factors.push({ label: "Has badges on the account", points: 0, type: "good" });
    }

    if (u.premium_since) factors.push({ label: "Boosting a server (invested in the account)", points: -15, type: "good" });
    if (u._guildMember) factors.push({ label: "Member of the Disc-Tools community", points: -10, type: "good" });
    if (u.avatar_decoration_data?.asset) factors.push({ label: "Has an avatar decoration", points: -5, type: "good" });
    if (u.display_name_styles?.font_id) factors.push({ label: "Custom display name styling", points: -5, type: "good" });
    if (u.clan?.tag) factors.push({ label: "Member of a clan", points: -5, type: "good" });

    const badSum = u.bot ? 0 : factors.filter(f => f.type === "bad").reduce((sum, f) => sum + f.points, 0);
    const value = Math.max(0, Math.min(100, 100 - badSum));
    const verdict =
        badSum <= 0 ? "Looks legit" :
        badSum <= 20 ? "Probably fine" :
        badSum <= 40 ? "Suspicious" :
        badSum <= 60 ? "Very suspicious" : "Very likely an alt";
    const color = value >= 80 ? "#23a55a" : value >= 60 ? "#f0b232" : value >= 40 ? "#f07c22" : "#ed4245";
    return { value, verdict, color, factors, days };
}

function errorState(status: number, data: any): LoadState {
    const reason = data?.reason;
    if (status === 401) {
        return {
            kind: "error",
            title: "API key rejected",
            body: "Your Disc-Tools API key is invalid, expired, or not allowed from this IP. Check the key in the plugin settings, or create a new one at developers.disc-tools.de."
        };
    }
    if (status === 403 && (reason === "premium_required" || data?.error === "Free limit reached")) {
        return {
            kind: "error",
            title: reason === "premium_required" ? "Premium required" : "Free limit reached",
            body: reason === "premium_required"
                ? "Username history is a Premium feature."
                : "You've used your 3 free lookups. Premium removes the limit.",
            premium: true
        };
    }
    if (status === 403 && reason === "optout") {
        return {
            kind: "error",
            title: "You opted out",
            body: "Your own account is opted out of username history, so you can't use this tool. You can change that on disc-tools.de."
        };
    }
    if (status === 403) {
        return { kind: "error", title: "Access denied", body: data?.detail || data?.error || "The server refused this request." };
    }
    if (status === 404) {
        return {
            kind: "error",
            title: "Not found",
            body: "Either this user doesn't exist, or the Disc-Tools server doesn't support the plugin API yet."
        };
    }
    if (status === 429) {
        return { kind: "error", title: "Rate limited", body: "Too many requests — wait a minute and try again." };
    }
    if (status === -1) {
        return { kind: "error", title: "Couldn't reach Disc-Tools", body: data?.error || "Network error. Check your connection and the base URL in the plugin settings." };
    }
    return { kind: "error", title: `Server error (${status})`, body: data?.error || "Something went wrong on the Disc-Tools server." };
}

async function load(view: View, userId: string): Promise<LoadState> {
    const apiKey = settings.store.apiKey.trim();
    if (!apiKey) {
        return {
            kind: "error",
            title: "No API key set",
            body: "Open Settings -> Vencord -> Plugins -> DiscTools and paste your Disc-Tools API key. You can create one at developers.disc-tools.de (Premium required).",
            premium: true
        };
    }
    if (IS_WEB) {
        return {
            kind: "error",
            title: "Desktop only",
            body: "The Disc-Tools plugin needs the Discord desktop app (or Vesktop) so requests can bypass Discord's content security policy."
        };
    }

    const baseUrl = "https://disc-tools.de";
    const path = view === "history"
        ? `api/plugin/username-history/${userId}`
        : `api/plugin/user/${userId}`;

    const { status, data } = await Native.discToolsRequest(baseUrl, path, apiKey);
    if (status !== 200) return errorState(status, data);

    if (view === "history") {
        return {
            kind: "history",
            history: Array.isArray(data.history) ? data.history : [],
            optedOut: Boolean(data.optedOut),
            safety: data.safety ?? null
        };
    }
    return {
        kind: "user",
        user: data.user,
        safety: data.safety ?? { marked: false, flags: [], compromised: null },
        remaining: typeof data.remaining === "number" ? data.remaining : -1
    };
}

const styles = {
    warning: {
        background: "rgba(237, 66, 69, 0.12)",
        border: "1px solid #ed4245",
        borderRadius: 8,
        padding: "10px 12px",
        marginBottom: 12
    } as const,
    row: {
        display: "flex",
        justifyContent: "space-between",
        gap: 16,
        padding: "4px 0"
    } as const,
    muted: { opacity: 0.7 } as const,
    link: { color: "#5865F2" } as const
};

function SafetyWarning({ safety }: { safety: SafetyInfo | null; }) {
    if (!safety || (!safety.marked && !safety.compromised)) return null;
    return (
        <div style={styles.warning}>
            {safety.compromised && (
                <Paragraph>
                    <strong>Compromised account.</strong>{" "}
                    Marked compromised {safety.compromised.hasTime ? "on" : "around"}{" "}
                    {fmtDate(safety.compromised.compromisedAt)}. Be careful with links or requests from this account.
                </Paragraph>
            )}
            {safety.marked && (
                <Paragraph>
                    <strong>Safety warning:</strong>{" "}
                    {safety.flags.map(f => f.label).join(", ")}.
                    Flagged by the Disc-Tools team.
                </Paragraph>
            )}
        </div>
    );
}

function UserHeader({ user }: { user: DiscordUser; }) {
    const display = user.global_name || user.username;
    const banner = bannerUrl(user);
    return (
        <div style={{ marginBottom: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <img src={avatarUrl(user)} alt="" width={56} height={56} style={{ borderRadius: "50%" }} />
                <div>
                    <Heading>{display}{user.bot ? " (Bot)" : ""}</Heading>
                    <Paragraph style={styles.muted}>
                        @{user.username}
                        {user.discriminator && user.discriminator !== "0" ? `#${user.discriminator}` : ""}
                        {" · "}{user.id}
                    </Paragraph>
                </div>
            </div>
            <Paragraph style={{ marginTop: 8 }}>
                <a style={styles.link} href={avatarUrl(user)} target="_blank" rel="noreferrer">Avatar</a>
                {banner && <>{" · "}<a style={styles.link} href={banner} target="_blank" rel="noreferrer">Banner</a></>}
                {" · "}
                <a style={styles.link} href={`https://disc-tools.de/tools/user-lookup/?userid=${user.id}`} target="_blank" rel="noreferrer">
                    Open on disc-tools.de
                </a>
            </Paragraph>
        </div>
    );
}

function LookupBody({ state }: { state: Extract<LoadState, { kind: "user"; }>; }) {
    const { user, remaining } = state;
    const created = snowflakeDate(user.id);
    const days = daysOld(user.id);
    const rows: [string, string][] = [
        ["Username", `@${user.username}`],
        ["Display name", user.global_name || "—"],
        ["User ID", user.id],
        ["Account created", created ? `${fmtDate(created)}${days != null ? ` (${days} days ago)` : ""}` : "Unknown"],
        ["Bot", user.bot ? "Yes" : "No"],
        ["Custom avatar", user.avatar ? "Yes" : "No (default)"],
        ["Banner", user.banner ? "Yes" : "No"],
        ["In Disc-Tools community", user._guildMember ? "Yes" : "No"]
    ];
    if (user._guildMember?.joinedAt) rows.push(["Joined community", fmtDate(user._guildMember.joinedAt)]);
    if (remaining >= 0) rows.push(["Free lookups left", String(remaining)]);

    return (
        <>
            <SafetyWarning safety={state.safety} />
            <UserHeader user={user} />
            {rows.map(([label, value]) => (
                <div key={label} style={styles.row}>
                    <Paragraph style={styles.muted}>{label}</Paragraph>
                    <Paragraph>{value}</Paragraph>
                </div>
            ))}
        </>
    );
}

function AccountBody({ state }: { state: Extract<LoadState, { kind: "user"; }>; }) {
    const score = computeScore(state.user);
    return (
        <>
            <SafetyWarning safety={state.safety} />
            <UserHeader user={state.user} />
            <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 8 }}>
                <span style={{ fontSize: 40, fontWeight: 700, color: score.color }}>{score.value}</span>
                <Paragraph style={styles.muted}>/ 100</Paragraph>
                <Heading>{score.verdict}</Heading>
            </div>
            <Paragraph style={{ ...styles.muted, marginBottom: 10 }}>
                Based on public signals. A low score means the account shows typical fake-account
                signs — not a guarantee.
            </Paragraph>
            {score.factors.map(f => (
                <div key={f.label} style={styles.row}>
                    <Paragraph>{f.label}</Paragraph>
                    <Paragraph style={{ color: f.points > 0 ? "#ed4245" : f.points < 0 ? "#23a55a" : undefined }}>
                        {f.points > 0 ? `-${f.points}` : f.points < 0 ? `+${-f.points}` : "0"}
                    </Paragraph>
                </div>
            ))}
        </>
    );
}

function HistoryBody({ state, target }: { state: Extract<LoadState, { kind: "history"; }>; target: User; }) {
    return (
        <>
            <SafetyWarning safety={state.safety} />
            <Paragraph style={{ marginBottom: 10 }}>
                Username history for <strong>@{target.username}</strong> ({target.id})
            </Paragraph>
            {state.optedOut ? (
                <Paragraph>This user opted out of username history tracking.</Paragraph>
            ) : state.history.length === 0 ? (
                <Paragraph>No username changes recorded for this user.</Paragraph>
            ) : (
                state.history.filter((entry, i, all) =>
                    all.findIndex(e => e.old_username === entry.old_username && e.new_username === entry.new_username
                        && String(e.changed_at).slice(0, 10) === String(entry.changed_at).slice(0, 10)) === i
                ).map((entry, i) => (
                    <div key={i} style={styles.row}>
                        <Paragraph>
                            {entry.old_username} → <strong>{entry.new_username}</strong>
                        </Paragraph>
                        <Paragraph style={styles.muted}>{fmtDate(entry.changed_at)}</Paragraph>
                    </div>
                ))
            )}
        </>
    );
}

const TITLES: Record<View, string> = {
    history: "Username History",
    account: "Account Checker",
    lookup: "User Lookup"
};

function DiscToolsModal({ view, target, modalProps }: { view: View; target: User; modalProps: RenderModalProps; }) {
    const [state, setState] = useState<LoadState>({ kind: "loading" });

    useEffect(() => {
        let cancelled = false;
        load(view, target.id)
            .then(result => { if (!cancelled) setState(result); })
            .catch(e => {
                if (!cancelled) {
                    setState({ kind: "error", title: "Something went wrong", body: String(e) });
                }
            });
        return () => { cancelled = true; };
    }, [view, target.id]);

    return (
        <Modal
            {...modalProps}
            title={`Disc-Tools — ${TITLES[view]}`}
            subtitle={`@${target.username}`}
            actions={[{ text: "Close", variant: "primary", onClick: modalProps.onClose }]}
        >
            {state.kind === "loading" && <Paragraph>Loading from disc-tools.de…</Paragraph>}
            {state.kind === "error" && (
                <>
                    <Heading>{state.title}</Heading>
                    <Paragraph style={{ marginTop: 6 }}>{state.body}</Paragraph>
                    {state.premium && (
                        <Paragraph style={{ marginTop: 10 }}>
                            Premium is €4.99/month (or €4.99 for a single month), pay with PayPal or card:{" "}
                            <a style={styles.link} href="https://dash.disc-tools.de/premium" target="_blank" rel="noreferrer">
                                dash.disc-tools.de/premium
                            </a>
                        </Paragraph>
                    )}
                </>
            )}
            {state.kind === "user" && view === "lookup" && <LookupBody state={state} />}
            {state.kind === "user" && view === "account" && <AccountBody state={state} />}
            {state.kind === "history" && <HistoryBody state={state} target={target} />}
        </Modal>
    );
}

function openDiscToolsModal(view: View, target: User) {
    openModal(modalProps => <DiscToolsModal view={view} target={target} modalProps={modalProps} />);
}

interface UserContextProps {
    user?: User;
    guildId?: string;
}

// Registered for the right-click user menu ("user-context") and both
// profile menus ("user-profile-overflow-menu" is the ⋯ menu on a user
// profile/popout, "user-profile-actions" is the profile actions menu),
// so Disc-Tools is reachable everywhere a user menu exists. Each navId
// is a distinct menu, so the submenu is never added twice to one menu.
const UserContextMenuPatch: NavContextMenuPatchCallback = (children, { user }: UserContextProps) => {
    if (!user?.id) return;

    children.push(
        <Menu.MenuGroup>
            <Menu.MenuItem id="vc-disc-tools" label="Disc-Tools">
                <Menu.MenuItem
                    id="vc-disc-tools-history"
                    label="Username History"
                    action={() => openDiscToolsModal("history", user)}
                />
                <Menu.MenuItem
                    id="vc-disc-tools-account"
                    label="Account Checker"
                    action={() => openDiscToolsModal("account", user)}
                />
                <Menu.MenuItem
                    id="vc-disc-tools-lookup"
                    label="User Lookup"
                    action={() => openDiscToolsModal("lookup", user)}
                />
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
};

// Right-click a message -> Disc-Tools -> Mark author compromised.
// Team only: the server checks the API key owner's guild roles and
// rejects everyone else. Timestamp = the message's own time.
async function markCompromised(authorId: string, username: string, timestamp: string) {
    const apiKey = settings.store.apiKey.trim();
    if (!apiKey || IS_WEB) {
        showNotification({ title: "Disc-Tools", body: "Set your API key in the plugin settings first." });
        return;
    }
    const { status, data } = await Native.discToolsRequest(
        "https://disc-tools.de", "api/plugin/compromised", apiKey,
        { userId: authorId, timestamp }
    );
    showNotification({
        title: "Disc-Tools",
        body: status === 200
            ? `@${username} marked compromised (${new Date(timestamp).toLocaleString()}).`
            : status === 403
                ? "Team only — your account can't mark accounts."
                : `Couldn't mark: ${data?.error || status}`
    });
}

interface MessageContextProps {
    message?: { author?: { id?: string; username?: string; }; timestamp?: string | Date; };
}

const MessageContextMenuPatch: NavContextMenuPatchCallback = (children, { message }: MessageContextProps) => {
    const author = message?.author;
    if (!author?.id || !message?.timestamp) return;
    const ts = new Date(message.timestamp).toISOString();
    children.push(
        <Menu.MenuGroup>
            <Menu.MenuItem id="vc-disc-tools-message" label="Disc-Tools">
                <Menu.MenuItem
                    id="vc-disc-tools-mark-compromised"
                    label="Mark author compromised"
                    action={() => void markCompromised(author.id!, author.username || author.id!, ts)}
                />
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
};

interface GuildContextProps {
    guild?: { id?: string; name?: string; };
}

// Right-click a server -> Disc-Tools -> Server Lookup (opens disc-tools.de
// with the server prefilled). No API key needed for the menu itself.
const GuildContextMenuPatch: NavContextMenuPatchCallback = (children, { guild }: GuildContextProps) => {
    if (!guild?.id) return;

    children.push(
        <Menu.MenuGroup>
            <Menu.MenuItem id="vc-disc-tools-guild" label="Disc-Tools">
                <Menu.MenuItem
                    id="vc-disc-tools-server-lookup"
                    label="Server Lookup"
                    action={() => VencordNative.native.openExternal(
                        `https://disc-tools.de/tools/server-lookup/?serverid=${guild.id}`
                    )}
                />
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
};

interface UpdateCheckState {
    lastCheck: number;
    lastNotifiedVersion: string;
}

function isNewerVersion(latest: string, current: string): boolean {
    const a = latest.split(".").map(Number);
    const b = current.split(".").map(Number);
    for (let i = 0; i < 3; i++) {
        if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    }
    return false;
}

// At most once per ~24h, fail silently, notify once per version.
// Only ever reads { version, downloadUrl } JSON — no remote code.
async function checkForUpdate() {
    try {
        if (IS_WEB || !settings.store.checkForUpdates) return;
        const state = await DataStore.get<UpdateCheckState>("DiscTools-update-check")
            ?? { lastCheck: 0, lastNotifiedVersion: "" };
        if (Date.now() - state.lastCheck < 24 * 60 * 60 * 1000) return;
        state.lastCheck = Date.now();
        await DataStore.set("DiscTools-update-check", state);

        const baseUrl = "https://disc-tools.de";
        const { status, data } = await Native.discToolsRequest(baseUrl, "api/plugin/version", "");
        const latest = typeof data?.version === "string" ? data.version : "";
        if (status !== 200 || !/^\d+\.\d+\.\d+$/.test(latest)) return;
        if (!isNewerVersion(latest, PLUGIN_VERSION) || state.lastNotifiedVersion === latest) return;

        state.lastNotifiedVersion = latest;
        await DataStore.set("DiscTools-update-check", state);
        const downloadUrl = typeof data.downloadUrl === "string" && data.downloadUrl.startsWith("https://disc-tools.de/")
            ? data.downloadUrl
            : "https://disc-tools.de/download/vencord-plugin/";
        showNotification({
            title: "Disc-Tools",
            body: `Disc-Tools plugin v${latest} available — update at disc-tools.de/download/vencord-plugin`,
            onClick: () => VencordNative.native.openExternal(downloadUrl)
        });
    } catch {
        // Update checks must never break the plugin.
    }
}

function updateCommand(): string {
    const zip = "https://disc-tools.de/static/downloads/disc-tools-vencord-plugin.zip";
    return navigator.platform.toLowerCase().includes("win")
        ? `Invoke-WebRequest ${zip} -OutFile $env:TEMP\\disc-tools-plugin.zip; Expand-Archive -Force $env:TEMP\\disc-tools-plugin.zip $env:TEMP\\disc-tools-plugin`
        : `curl -L ${zip} -o /tmp/disc-tools-plugin.zip && unzip -o /tmp/disc-tools-plugin.zip -d /tmp/disc-tools-plugin`;
}

function UpdateChecker() {
    const [status, setStatus] = useState(`Installed: v${PLUGIN_VERSION}`);
    const [latest, setLatest] = useState("");
    const [checking, setChecking] = useState(false);
    const [copied, setCopied] = useState(false);
    async function check() {
        setChecking(true);
        setCopied(false);
        setStatus("Checking…");
        try {
            const { status: code, data } = await Native.discToolsRequest("https://disc-tools.de", "api/plugin/version", "");
            const v = typeof data?.version === "string" ? data.version : "";
            if (code !== 200 || !v) { setStatus("Couldn't check for updates."); return; }
            if (isNewerVersion(v, PLUGIN_VERSION)) { setLatest(v); setStatus(`v${v} available (installed v${PLUGIN_VERSION})`); }
            else { setLatest(""); setStatus(`Up to date (v${PLUGIN_VERSION})`); }
        } finally {
            setChecking(false);
        }
    }
    async function copyUpdateCommand() {
        await navigator.clipboard.writeText(updateCommand());
        setCopied(true);
    }
    return (
        <div style={{ marginTop: 12 }}>
            <Paragraph>{status}</Paragraph>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
                <Button size="small" disabled={checking} onClick={() => void check()}>
                    {checking ? "Checking…" : "Check for updates"}
                </Button>
                {latest && (
                    <Button variant="secondary" size="small" onClick={() => void copyUpdateCommand()}>
                        {copied ? "Copied" : "Copy update command"}
                    </Button>
                )}
            </div>
            {latest && <Paragraph style={{ marginTop: 8 }}>Paste it in a terminal, copy the files into your userplugins folder, rebuild Vencord.</Paragraph>}
        </div>
    );
}

export default definePlugin({
    name: "DiscTools",
    authors: [{ name: "Kebab", id: 1366501281337839777n }],
    description: "Disc-Tools inside Discord: right-click a user, or use the ⋯ menu on their profile, for username history, account checker score, user lookup and safety warnings. Needs a Disc-Tools API key (developers.disc-tools.de).",
    tags: ["Utility", "Friends"],
    settings,
    settingsAboutComponent: UpdateChecker,
    start() {
        void checkForUpdate();
    },
    contextMenus: {
        "user-context": UserContextMenuPatch,
        "user-profile-overflow-menu": UserContextMenuPatch,
        "user-profile-actions": UserContextMenuPatch,
        "guild-context": GuildContextMenuPatch,
        "message": MessageContextMenuPatch
    }
});
