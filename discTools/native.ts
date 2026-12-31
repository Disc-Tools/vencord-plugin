/*
 * Vencord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { IpcMainInvokeEvent } from "electron";

// Runs in Electron's main process, so requests are not subject to
// Discord's CSP or the Disc-Tools API CORS allowlist (which does not
// include discord.com). Only ever talks to the configured Disc-Tools
// base URL with the user's own API key.
export async function discToolsRequest(
    _: IpcMainInvokeEvent,
    baseUrl: string,
    path: string,
    apiKey: string,
    body?: unknown
): Promise<{ status: number; data: any; }> {
    let url: URL;
    try {
        url = new URL(path, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
    } catch {
        return { status: -1, data: { error: "Invalid base URL in plugin settings." } };
    }
    // Locked: API keys must only ever go to disc-tools.de (localhost for dev).
    const isProd = url.protocol === "https:" && url.hostname === "disc-tools.de" && !url.username && !url.password && (!url.port || url.port === "443");
    const isLocal = (url.protocol === "http:" || url.protocol === "https:") && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    if (!isProd && !isLocal) {
        return { status: -1, data: { error: "Base URL is locked to https://disc-tools.de." } };
    }

    // GETs are idempotent, so retry transient connection failures
    // ("TypeError: fetch failed" when a connection drops before/at
    // Cloudflare, even though the origin answered 200) and gateway
    // errors. POSTs (mark compromised) are never retried.
    const attempts = body ? 1 : 3;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            const res = await fetch(url, {
                method: body ? "POST" : "GET",
                headers: {
                    // No key for the public version check endpoint.
                    ...(apiKey ? { "Authorization": `Bearer ${apiKey}` } : {}),
                    ...(body ? { "Content-Type": "application/json" } : {}),
                    "Accept": "application/json",
                    "User-Agent": "Disc-Tools-Vencord-Plugin/1.3.1"
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
                signal: AbortSignal.timeout(20000)
            });
            const text = await res.text();
            let data: any;
            try {
                data = JSON.parse(text);
            } catch {
                data = { error: text.slice(0, 200) || "Unexpected server response." };
            }
            if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < attempts) {
                await new Promise(r => setTimeout(r, attempt * 750));
                continue;
            }
            return { status: res.status, data };
        } catch (e) {
            lastError = e;
            if (attempt < attempts) {
                await new Promise(r => setTimeout(r, attempt * 750));
            }
        }
    }
    const cause = (lastError as any)?.cause;
    const detail = cause?.code || cause?.message || "";
    return {
        status: -1,
        data: { error: `${String(lastError)}${detail ? ` (${detail})` : ""} — tried ${attempts} time${attempts === 1 ? "" : "s"}. Check your connection and try again.` }
    };
}
