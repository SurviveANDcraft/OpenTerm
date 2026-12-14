import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** Resolves true when this call actually spawned a new shell process, false
 *  when a PTY for this pane id was already running and got reused (e.g. a
 *  dev-mode reload re-requesting a pane that never really went away). */
/** Spawns still in flight, by pane id. Spawning runs off the backend main
 *  thread, so a write, resize or kill sent meanwhile could reach the backend
 *  before the shell exists and be dropped; those wait for the spawn instead
 *  (in call order: their continuations queue on the same promise). */
const spawning = new Map<string, Promise<unknown>>();

/** Runs `f` now, or once a pending spawn of `id` settles. */
function afterSpawn<T>(id: string, f: () => Promise<T>): Promise<T> {
  const p = spawning.get(id);
  return p ? p.then(f, f) : f();
}

export function spawnPty(
  id: string,
  cols: number,
  rows: number,
  shell: string,
  cwd?: string | null,
  args?: string[] | null,
  fallbackCwd?: string | null
): Promise<boolean> {
  const p = invoke<boolean>("spawn_pty", {
    id,
    cols,
    rows,
    shell,
    cwd: cwd ?? null,
    args: args ?? null,
    fallbackCwd: fallbackCwd ?? null,
  });
  const settled = p.then(
    () => undefined,
    () => undefined
  );
  spawning.set(id, settled);
  void settled.then(() => {
    if (spawning.get(id) === settled) spawning.delete(id);
  });
  return p;
}

/** Readies a spare shell in `cwd` so the next split there is instant. */
export function prewarmPty(shell: string, cwd: string | null, cols: number, rows: number): Promise<void> {
  return invoke("prewarm_pty", { shell, cwd, cols, rows });
}

export function writePty(id: string, data: string): Promise<void> {
  return afterSpawn(id, () => invoke("write_pty", { id, data }));
}

export function resizePty(id: string, cols: number, rows: number): Promise<void> {
  return afterSpawn(id, () => invoke("resize_pty", { id, cols, rows }));
}

export function killPty(id: string): Promise<void> {
  return afterSpawn(id, () => invoke("kill_pty", { id }));
}

export interface PaneSessionLink {
  harness: string;
  sessionId: string;
  exact: boolean;
  lastSeen: number;
  /** Folder the agent was running in, when known. */
  cwd?: string | null;
}

/** The agent conversation this pane was last attached to, as observed by the
 *  usage poller (exact for Claude Code via its PID registry, inferred from
 *  process-alive windows for the others). Null when nothing was ever linked. */
export function paneLastSession(
  paneId: string,
  harness: string
): Promise<PaneSessionLink | null> {
  return invoke("pane_last_session", { paneId, harness });
}

/** The conversation the agent in a pane is having right now, read from the
 *  running process (Claude Code's live session file; Codex's newest rollout
 *  for the folder). Null when no agent runs there. */
export function paneLiveSession(paneId: string, agent: string, cwd: string | null): Promise<PaneSessionLink | null> {
  return invoke<PaneSessionLink | null>("pane_live_session", { paneId, agent, cwd });
}

export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

export function onPtyOutput(cb: (id: string, data: Uint8Array) => void): void {
  void listen<{ id: string; data: string }>("pty-output", (e) => {
    cb(e.payload.id, b64ToBytes(e.payload.data));
  });
}

export function onPtyExit(cb: (id: string) => void): void {
  void listen<{ id: string }>("pty-exit", (e) => cb(e.payload.id));
}
