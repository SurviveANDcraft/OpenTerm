/** Streamer mode: the shared state every surface reads.
 *
 *  - Whether it's on (settings mode, plus which streaming apps are running).
 *  - The detector config, rebuilt only when settings change.
 *  - Revealed values: what the user clicked to see, re-hidden as soon as the
 *    pointer leaves it (or after a hard cap).
 *  - Hiding the window from screen capture, by hand or while a sensitive
 *    settings page is open. */
import { invoke } from "@tauri-apps/api/core";
import { store } from "../store";
import type { StreamerSettings } from "../types";
import type { DetectConfig } from "./detect";

export type Surface = "terminals" | "editor" | "app";

type Listener = () => void;
const listeners = new Set<Listener>();
/** Called whenever anything below changes: active state, config, reveals,
 *  capture hiding, detected apps. Cheap listeners only. */
export function onStreamerChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emit(): void {
  for (const fn of listeners) fn();
}

function settings(): StreamerSettings {
  return store.state.settings.streamer;
}

// ---------------------------------------------------------------- detection
const POLL_MS = 2500;
/** Remembered across launches so a restart with OBS already running starts
 *  protected from the very first frame, before the first poll returns. */
const LAST_ACTIVE_KEY = "openterm.streamer.lastActive";

let detected: string[] = [];
let detectedOnce = false;
let pollTimer: number | null = null;
let optimistic = (() => {
  try {
    return localStorage.getItem(LAST_ACTIVE_KEY) === "1";
  } catch {
    return false;
  }
})();

export function detectedApps(): readonly string[] {
  return detected;
}

async function poll(): Promise<void> {
  let apps: string[] = [];
  try {
    apps = await invoke<string[]>("streamer_detect");
  } catch {
    apps = [];
  }
  const changed = apps.join("|") !== detected.join("|") || !detectedOnce;
  detected = apps;
  detectedOnce = true;
  optimistic = false;
  if (changed) recompute();
}

function syncPolling(): void {
  // Poll in auto mode, and in the others too while nothing has been read yet,
  // so Settings can show what's running.
  const want = settings().mode === "auto" || !detectedOnce;
  if (want && pollTimer === null) {
    void poll();
    pollTimer = window.setInterval(() => void poll(), POLL_MS);
  } else if (!want && pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** Settings pages poll on their own schedule while open (see refreshDetection). */
export function refreshDetection(): Promise<void> {
  return poll();
}

// ---------------------------------------------------------------- active + config
let active = false;
let cfg: DetectConfig | null = null;
let cfgKey = "";

function recompute(): void {
  const s = settings();
  const nowActive = s.mode === "on" || (s.mode === "auto" && (detected.length > 0 || (!detectedOnce && optimistic)));
  const key = JSON.stringify([s.keys, s.secrets, s.emails, s.cards, s.ips, s.userPaths, s.customTerms, s.notSecrets]);
  if (key !== cfgKey) {
    cfgKey = key;
    cfg = {
      keys: s.keys,
      secrets: s.secrets,
      emails: s.emails,
      cards: s.cards,
      ips: s.ips,
      userPaths: s.userPaths,
      terms: s.customTerms.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2),
      allow: new Set(s.notSecrets ?? []),
    };
    configVersion++;
  }
  active = nowActive;
  if (detectedOnce) {
    try {
      localStorage.setItem(LAST_ACTIVE_KEY, active && s.mode === "auto" ? "1" : "0");
    } catch {
      /* storage unavailable */
    }
  }
  if (!active) revealed.clear();
  syncCapture();
  emit();
}

/** Bumped whenever the detector config changes, so caches keyed on text can
 *  tell their entries are stale. */
export let configVersion = 0;

export function isActive(): boolean {
  return active;
}

/** The detector config for `surface`, or null when nothing should be hidden
 *  there right now. */
export function configFor(surface: Surface): DetectConfig | null {
  if (!active || !cfg) return null;
  return settings()[surface] ? cfg : null;
}

/** Why it's on, for the badge and Settings. */
export function reason(): string {
  const s = settings();
  if (!active) return s.mode === "off" ? "Off" : "Standing by: no streaming or recording app is running";
  if (s.mode === "on") return "Always on (Settings)";
  if (!detectedOnce) return "Starting protected while OpenTerm checks for streaming apps";
  return `${listApps(detected)} ${detected.length > 1 ? "are" : "is"} running`;
}

export function listApps(apps: readonly string[]): string {
  if (apps.length <= 1) return apps[0] ?? "";
  return `${apps.slice(0, -1).join(", ")} and ${apps[apps.length - 1]}`;
}

/** Call after settings change (Save, the badge's own controls). */
export function applyStreamerSettings(): void {
  syncPolling();
  recompute();
}

export function setMode(mode: StreamerSettings["mode"]): void {
  settings().mode = mode;
  store.save();
  applyStreamerSettings();
}

// ---------------------------------------------------------------- false positives
const notSecretListeners = new Set<(value: string) => void>();
/** Called after the user marks a value "Not a secret" (for the undo toast). */
export function onNotSecret(fn: (value: string) => void): () => void {
  notSecretListeners.add(fn);
  return () => notSecretListeners.delete(fn);
}
/** Never hide this exact text again (saved; listed in Settings › Appearance). */
export function markNotSecret(value: string): void {
  const s = settings();
  s.notSecrets ??= [];
  if (!s.notSecrets.includes(value)) s.notSecrets.push(value);
  revealed.delete(value);
  store.save();
  recompute();
  for (const fn of notSecretListeners) fn(value);
}
export function unmarkNotSecret(value: string): void {
  const s = settings();
  const i = s.notSecrets?.indexOf(value) ?? -1;
  if (i < 0) return;
  s.notSecrets.splice(i, 1);
  store.save();
  recompute();
}

// ---------------------------------------------------------------- reveal
/** Secret values the user clicked to see. Shared by every surface, so the
 *  same key shown in two places opens in both. */
const revealed = new Set<string>();
let revealTimer: number | null = null;
const REVEAL_MAX_MS = 60_000;

export function isRevealed(value: string): boolean {
  return revealed.size > 0 && revealed.has(value);
}
export function anyRevealed(): boolean {
  return revealed.size > 0;
}
export function reveal(value: string): void {
  if (revealed.has(value)) return;
  revealed.add(value);
  if (revealTimer !== null) window.clearTimeout(revealTimer);
  revealTimer = window.setTimeout(concealAll, REVEAL_MAX_MS);
  emit();
}
export function concealAll(): void {
  if (revealTimer !== null) window.clearTimeout(revealTimer);
  revealTimer = null;
  stopPeekWatch();
  if (revealed.size === 0) return;
  revealed.clear();
  emit();
}

/** Reveals `value` while the pointer stays on it. `isOver(x, y)` answers
 *  against where the value is *now*, so a re-render, streamed text pushing it
 *  down or auto-scroll doesn't count as leaving: only the user moving the
 *  pointer does. It hides again once the pointer has been off it for a moment, on Escape, on a click elsewhere, when the
 *  window loses focus, or at the hard cap. */
type IsOver = (x: number, y: number) => boolean;
const PEEK_GRACE_MS = 650;
let peekOver: IsOver | null = null;
let peekX = 0;
let peekY = 0;
let peekTimer: number | null = null;
let peekRaf = 0;
function peekCheck(): void {
  peekRaf = 0;
  if (!peekOver) return;
  if (peekOver(peekX, peekY)) {
    if (peekTimer !== null) window.clearTimeout(peekTimer);
    peekTimer = null;
    return;
  }
  if (peekTimer === null) {
    peekTimer = window.setTimeout(() => {
      peekTimer = null;
      // Re-check: the value may have come back under the pointer.
      if (peekOver && !peekOver(peekX, peekY)) concealAll();
    }, PEEK_GRACE_MS);
  }
}
function onPeekMove(e: PointerEvent): void {
  peekX = e.clientX;
  peekY = e.clientY;
  if (!peekRaf) peekRaf = requestAnimationFrame(peekCheck);
}
function onPeekDown(e: PointerEvent): void {
  // A click anywhere but the revealed value hides it.
  if (peekOver && !peekOver(e.clientX, e.clientY)) concealAll();
}
function onPeekKey(e: KeyboardEvent): void {
  if (e.key === "Escape") concealAll();
}
function onPeekEnd(): void {
  concealAll();
}
function stopPeekWatch(): void {
  if (!peekOver) return;
  peekOver = null;
  if (peekTimer !== null) window.clearTimeout(peekTimer);
  peekTimer = null;
  if (peekRaf) cancelAnimationFrame(peekRaf);
  peekRaf = 0;
  document.removeEventListener("pointermove", onPeekMove, true);
  document.removeEventListener("pointerdown", onPeekDown, true);
  document.removeEventListener("keydown", onPeekKey, true);
  document.documentElement.removeEventListener("pointerleave", onPeekEnd);
  window.removeEventListener("blur", onPeekEnd);
}
export function peek(value: string, isOver: IsOver, x: number, y: number): void {
  const had = !!peekOver;
  if (had && !revealed.has(value)) {
    // Another value: only one is open at a time.
    revealed.clear();
  }
  peekOver = isOver;
  peekX = x;
  peekY = y;
  if (!had) {
    document.addEventListener("pointermove", onPeekMove, { capture: true, passive: true });
    document.addEventListener("pointerdown", onPeekDown, true);
    document.addEventListener("keydown", onPeekKey, true);
    document.documentElement.addEventListener("pointerleave", onPeekEnd);
    window.addEventListener("blur", onPeekEnd);
  }
  reveal(value);
}

// ---------------------------------------------------------------- live counts
/** How many things each surface is hiding right now (for the badge). */
const counts = new Map<string, number>();
let countEmitQueued = false;
export function setHiddenCount(source: string, n: number): void {
  if ((counts.get(source) ?? 0) === n) return;
  if (n === 0) counts.delete(source);
  else counts.set(source, n);
  if (!countEmitQueued) {
    countEmitQueued = true;
    queueMicrotask(() => {
      countEmitQueued = false;
      for (const fn of countListeners) fn();
    });
  }
}
export function hiddenCount(): number {
  let n = 0;
  for (const v of counts.values()) n += v;
  return n;
}
const countListeners = new Set<Listener>();
export function onCountChange(fn: Listener): () => void {
  countListeners.add(fn);
  return () => countListeners.delete(fn);
}

// ---------------------------------------------------------------- capture hiding
let manualHidden = false;
const sensitiveScreens = new Set<string>();
let captureApplied = false;
let captureMode: "excluded" | "blacked" | "none" = "none";
let captureError = false;
let captureSeq = 0;

export function captureHidden(): boolean {
  return captureApplied;
}
export function captureHiddenBy(): "manual" | "sensitive" | null {
  if (!captureApplied) return null;
  return manualHidden ? "manual" : "sensitive";
}
export function captureBlackedOnly(): boolean {
  return captureMode === "blacked";
}
export function captureFailed(): boolean {
  return captureError;
}

/** The panic button: works whether or not streamer mode is on. */
export function toggleCaptureHidden(): void {
  manualHidden = !manualHidden;
  syncCapture();
  emit();
}
export function setCaptureHidden(on: boolean): void {
  if (manualHidden === on) return;
  manualHidden = on;
  syncCapture();
  emit();
}

/** A screen showing keys or accounts is (or stops being) on screen. */
export function setSensitiveScreen(id: string, on: boolean): void {
  if (on === sensitiveScreens.has(id)) return;
  if (on) sensitiveScreens.add(id);
  else sensitiveScreens.delete(id);
  syncCapture();
}

function syncCapture(): void {
  const want = manualHidden || (active && settings().hideSensitiveScreens && sensitiveScreens.size > 0);
  if (want === captureApplied) return;
  captureApplied = want;
  captureError = false;
  const seq = ++captureSeq;
  invoke<string>("streamer_set_capture_hidden", { hidden: want })
    .then((mode) => {
      if (seq !== captureSeq) return;
      captureMode = mode as typeof captureMode;
      emit();
    })
    .catch(() => {
      if (seq !== captureSeq) return;
      // Don't claim the window is hidden when it isn't.
      captureApplied = false;
      captureError = true;
      manualHidden = false;
      emit();
    });
  emit();
}

// ---------------------------------------------------------------- boot
let started = false;
export function startStreamerMode(): void {
  if (started) return;
  started = true;
  applyStreamerSettings();
}
