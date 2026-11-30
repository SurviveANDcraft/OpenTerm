/** Live Codex sync (beta). One shared `codex app-server` on a loopback
 *  websocket (src-tauri/src/codex_live.rs) that a terminal pane
 *  (`codex resume <id> --remote <url>`) and Threads both attach to, so each
 *  sees the other's turns as they happen instead of restarting the pane's
 *  Codex after every thread turn.
 *
 *  Everything here degrades to "not live": a Codex without `--remote`, a
 *  server that won't start or dies, and the callers keep the restart sync. */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** The pane environment variable holding the server's token. */
export const CODEX_TOKEN_ENV = "OPENTERM_CODEX_TOKEN";

export const LIVE_BETA_HINT = "Live Codex sync is in beta. There may be rough edges.";

let url: string | null = null;
let asking: Promise<string | null> | null = null;
/** The installed Codex can't do it: don't ask again this run. */
let unsupported = false;
/** Codex conversation id -> the pane showing it through the shared server. */
const panes = new Map<string, string>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const fn of listeners) fn();
}

void listen<{ url: string | null }>("codex-live", (e) => {
  url = e.payload.url;
  // A crashed server took the panes' connections with it.
  if (!url && panes.size) {
    for (const paneId of panes.values()) void invoke("codex_live_unbind", { paneId }).catch(() => {});
    panes.clear();
  }
  changed();
}).catch(() => {});

export const codexLive = {
  /** The shared server's URL, starting it if needed; null = use the restart sync. */
  server(): Promise<string | null> {
    if (unsupported) return Promise.resolve(null);
    asking ??= invoke<string>("codex_live_server")
      .then((u) => (url = u))
      .catch((e) => {
        if (/support/i.test(String(e))) unsupported = true;
        console.warn("codex live sync unavailable:", e);
        return null;
      })
      .finally(() => (asking = null));
    return asking;
  },

  /** The URL while the server is known to be up. */
  get url(): string | null {
    return url;
  },

  /** What `codex resume <id>` needs to attach to the shared server. */
  flags(u: string): string {
    return `--remote ${u} --remote-auth-token-env ${CODEX_TOKEN_ENV}`;
  },

  /** A launch line that attaches to the server running now. */
  isLiveCommand(line: string | null | undefined): boolean {
    return !!url && !!line && line.includes(`--remote ${url}`);
  },

  bind(sessionId: string, paneId: string): void {
    for (const [sid, p] of panes) if (p === paneId && sid !== sessionId) panes.delete(sid);
    panes.set(sessionId, paneId);
    void invoke("codex_live_bind", { sessionId, paneId }).catch(() => {});
    changed();
  },

  unbind(paneId: string): void {
    let hit = false;
    for (const [sid, p] of panes)
      if (p === paneId) {
        panes.delete(sid);
        hit = true;
      }
    if (!hit) return;
    void invoke("codex_live_unbind", { paneId }).catch(() => {});
    changed();
  },

  /** The pane showing this conversation live, if any. */
  paneOf(sessionId: string | null | undefined): string | null {
    return (sessionId && panes.get(sessionId)) || null;
  },

  isLivePane(paneId: string): boolean {
    for (const p of panes.values()) if (p === paneId) return true;
    return false;
  },

  onChange(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};
