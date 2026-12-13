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
    apiKey: string
): Promise<{ status: number; data: any; }> {
    let url: URL;
    try {
        url = new URL(path, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
    } catch {
        return { status: -1, data: { error: "Invalid base URL in plugin settings." } };
    }
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
        return { status: -1, data: { error: "Base URL must use https." } };
    }

    try {
        const res = await fetch(url, {
            method: "GET",
            headers: {
                // No key for the public version check endpoint.
                ...(apiKey ? { "Authorization": `Bearer ${apiKey}` } : {}),
                "Accept": "application/json",
                "User-Agent": "Disc-Tools-Vencord-Plugin/1.1.0"
            },
            signal: AbortSignal.timeout(15000)
        });
        const text = await res.text();
        let data: any;
        try {
            data = JSON.parse(text);
        } catch {
            data = { error: text.slice(0, 200) || "Unexpected server response." };
        }
        return { status: res.status, data };
    } catch (e) {
        return { status: -1, data: { error: String(e) } };
    }
}
