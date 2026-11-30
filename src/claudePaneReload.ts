import { invoke } from "@tauri-apps/api/core";
import { onAgentHookEvent, paneHookState } from "./agentHooks";
import { screenShowsWorking } from "./attention";
import { paneLiveSession, writePty } from "./pty";

/** Reloads the conversation an interactive Claude Code is showing in a pane,
 *  without quitting it, after a thread moved the same conversation on.
 *
 *  The TUI never re-reads its transcript, and `/resume <id>` of the session
 *  it is already in finds nothing. So, at the idle prompt: clear any draft,
 *  `/clear` (which starts a throwaway stub session), then `/resume <id>`. The
 *  process stays up, the history stays linear, and it takes about a second
 *  where quitting and relaunching takes four. The draft is put back after.
 *
 *  Every step waits on a fact rather than a fixed delay: the SessionStart hook
 *  (or, with hooks off, the live session file Claude Code keeps per process),
 *  the PTY going quiet, and the prompt box on screen. Anything unexpected
 *  returns "failed" and the caller falls back to quit-and-relaunch. */

/** The terminal surface this needs (PaneTerm, kept abstract to stay clear of
 *  an import cycle). */
export interface ReloadPane {
  screenRows(): string[];
  readonly term: { cols: number };
  /** False when nothing was typed since the last Enter: text in the input box
   *  is then something Claude Code drew there (a suggested next prompt). */
  readonly typedSinceSubmit?: boolean;
}

export type ReloadResult =
  /** Reloaded on the conversation. */
  | { ok: true; ms: number; draft: "none" | "restored" | "in-history" }
  /** Not at an idle prompt right now: try again later. Nothing was written. */
  | { ok: false; retry: true; why: string }
  /** Something went wrong mid-way: fall back to quit-and-relaunch. */
  | { ok: false; retry: false; why: string }
  /** The pane's agent is on another conversation now (the user /clear-ed or
   *  /resume-d there): it no longer shares this one. Nothing was written. */
  | { ok: false; moved: true; why: string };

// ------------------------------------------------------------- screen

/** Claude Code's input box, read off the screen: the rows between the two
 *  horizontal rules at the bottom, the first starting with ❯. */
export interface ClaudePrompt {
  /** The draft, one entry per screen row, prompt marker and indent removed. */
  rows: string[];
  empty: boolean;
}

const RULE = /^─{3,}(?: [^─]+ )?─{10,}\s*$/;

export function readClaudePrompt(lines: string[]): ClaudePrompt | null {
  // The marker is followed by a no-break space.
  const screen = lines.map((r) => r.replace(/[\xa0]/g, " "));
  // The footer under the box is a few rows (more with slash-command
  // suggestions open); the box itself can grow tall with a long draft.
  let bottom = -1;
  for (let i = screen.length - 1; i >= Math.max(0, screen.length - 16); i--)
    if (RULE.test(screen[i])) {
      bottom = i;
      break;
    }
  if (bottom < 1) return null;
  let top = -1;
  for (let i = bottom - 1; i >= Math.max(0, bottom - 40); i--)
    if (RULE.test(screen[i])) {
      top = i;
      break;
    }
  if (top < 0 || bottom - top < 2) return null;
  const box = screen.slice(top + 1, bottom);
  // ❯ is the chat prompt; "!" (bash mode) and other markers are not a place
  // to type a slash command.
  if (!/^❯(?: |$)/.test(box[0])) return null;
  if (box.slice(1).some((r) => r && !r.startsWith("  "))) return null;
  const rows = box.map((r) => r.slice(2).replace(/\s+$/, ""));
  return { rows, empty: rows.every((r) => !r.trim()) };
}

/** Rebuilds the draft's text from its screen rows. A row the next word
 *  wouldn't have fitted on was wrapped by the box (at a space, which the wrap
 *  drops); a row that's completely full was cut mid-word; anything else ended
 *  on a newline the user typed. */
export function draftText(rows: string[], cols: number): string {
  const width = cols - 2;
  let out = rows[0] ?? "";
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const word = rows[i].trimStart().split(" ")[0] ?? "";
    if (prev.length >= width) out += rows[i];
    else if (prev.length + 1 + word.length > width - 1 && word) out += " " + rows[i];
    else out += "\n" + rows[i];
  }
  return out.replace(/\s+$/, "");
}

/** Pasted-text and image chips can't be typed back as text. */
function hasPlaceholder(rows: string[]): boolean {
  return rows.some((r) => /\[(?:Pasted text|Image) #\d+/.test(r));
}

/** The input box is free to type into: empty, or showing only text Claude
 *  Code put there itself. */
export function promptFree(p: ClaudePrompt | null, pane: ReloadPane): boolean {
  return !!p && (p.empty || pane.typedSinceSubmit === false);
}

// ------------------------------------------------------------- waiting

const lastOutput = new Map<string, number>();

/** Fed from the PTY output stream, for the "has the screen settled" waits. */
export function noteClaudePaneOutput(paneId: string): void {
  lastOutput.set(paneId, performance.now());
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `test` (every 16 ms) until it's true or `timeout` passes. */
async function until(test: () => boolean, timeout: number): Promise<boolean> {
  const end = performance.now() + timeout;
  for (;;) {
    if (test()) return true;
    if (performance.now() > end) return false;
    await sleep(16);
  }
}

/** Until the pane has printed nothing for `ms`. */
function quiet(paneId: string, ms: number, timeout: number): Promise<boolean> {
  return until(() => performance.now() - (lastOutput.get(paneId) ?? 0) >= ms, timeout);
}

/** Resolves with the session id the pane's Claude Code moves to once it
 *  satisfies `want`, from whichever source says so first: the SessionStart
 *  hook, or the live session file (polled, for when hooks are off). */
function nextSession(paneId: string, want: (sid: string) => boolean, timeout: number): { done: Promise<string | null>; cancel(): void } {
  let finish: (sid: string | null) => void = () => {};
  const done = new Promise<string | null>((r) => (finish = r));
  let over = false;
  const off = onAgentHookEvent((ev) => {
    if (ev.paneId === paneId && ev.event === "sessionstart" && want(ev.sessionId)) end(ev.sessionId);
  });
  const timer = window.setTimeout(() => end(null), timeout);
  const end = (sid: string | null) => {
    if (over) return;
    over = true;
    off();
    clearTimeout(timer);
    finish(sid);
  };
  void (async () => {
    // The hook is near-instant; the file is the backup, so it starts a beat later.
    await sleep(150);
    while (!over) {
      const live = await paneLiveSession(paneId, "claude", null).catch(() => null);
      if (live?.sessionId && want(live.sessionId)) end(live.sessionId);
      else await sleep(150);
    }
  })();
  return { done, cancel: () => end(null) };
}

// ------------------------------------------------------------- reload

/** Whether the pane's Claude Code sits at its prompt on `sessionId`, with no
 *  turn running, nothing asked and nothing on screen in the way. */
export function claudeIdleAt(paneId: string, pane: ReloadPane, sessionId: string): ClaudePrompt | null {
  const hook = paneHookState(paneId);
  if (hook && (hook.agent !== "claude" || hook.sessionId !== sessionId || hook.working || hook.asking)) return null;
  if (screenShowsWorking(paneId)) return null;
  return readClaudePrompt(pane.screenRows());
}

export async function reloadClaudeInPlace(paneId: string, pane: ReloadPane, sessionId: string): Promise<ReloadResult> {
  const t0 = performance.now();
  const hook = paneHookState(paneId);
  // Which conversation the pane is on: exact from the hooks, else the process.
  const on = hook?.agent === "claude" ? hook.sessionId : (await paneLiveSession(paneId, "claude", null).catch(() => null))?.sessionId;
  if (on && on !== sessionId) return { ok: false, moved: true, why: "on another conversation" };
  if (!on) return { ok: false, retry: false, why: "no Claude Code session in the pane" };
  const prompt = claudeIdleAt(paneId, pane, sessionId);
  if (!prompt) return { ok: false, retry: true, why: "not at the prompt" };
  const draft = promptFree(prompt, pane) ? null : prompt.rows;

  // 1. Clear the draft. Only when there is one: Ctrl+C on an empty prompt
  //    arms "press again to exit". Claude keeps the cleared text in its
  //    prompt history, so it's never lost outright.
  if (draft) {
    void writePty(paneId, "\x03");
    const before = draft.join("\n");
    const cleared = await until(() => !!readClaudePrompt(pane.screenRows())?.empty, 1500);
    // Text Ctrl+C leaves standing was never a draft (a suggestion it drew).
    if (!cleared && readClaudePrompt(pane.screenRows())?.rows.join("\n") !== before)
      return { ok: false, retry: false, why: "draft didn't clear" };
  }

  // 2. /clear: a fresh stub session.
  const cleared = nextSession(paneId, (sid) => sid !== sessionId, 4000);
  void writePty(paneId, "/clear");
  await sleep(30);
  void writePty(paneId, "\r");
  const stub = await cleared.done;
  if (!stub) return { ok: false, retry: false, why: "/clear didn't take" };
  // Let it finish drawing the empty screen before typing on it.
  await quiet(paneId, 60, 1500);
  if (!(await until(() => promptFree(readClaudePrompt(pane.screenRows()), pane), 1500)))
    return { ok: false, retry: false, why: "no prompt after /clear" };

  // 3. /resume <id>: back on the conversation, with the thread's turns.
  const resumed = nextSession(paneId, (sid) => sid === sessionId, 10000);
  void writePty(paneId, `/resume ${sessionId}`);
  await sleep(30);
  void writePty(paneId, "\r");
  let failed = false;
  void until(() => failed || pane.screenRows().some((r) => /No conversations? found/i.test(r)), 10000).then((hit) => {
    if (hit && !failed) {
      failed = true;
      resumed.cancel();
    }
  });
  const back = await resumed.done;
  failed = true;
  // Claude Code may write the stub's file as it leaves it: once more later.
  const dropStub = () => void invoke("claude_stub_transcript_delete", { sessionId: stub }).catch(() => {});
  dropStub();
  window.setTimeout(dropStub, 4000);
  if (!back) return { ok: false, retry: false, why: "/resume didn't take" };
  // A long history paints in bursts after the prompt box is already up.
  await quiet(paneId, 160, 4000);
  if (!(await until(() => promptFree(readClaudePrompt(pane.screenRows()), pane), 2000)))
    return { ok: false, retry: false, why: "no prompt after /resume" };

  // 4. The draft goes back where it was.
  let restored: "none" | "restored" | "in-history" = "none";
  if (draft) restored = (await restoreDraft(paneId, pane, draft)) ? "restored" : "in-history";
  return { ok: true, ms: Math.round(performance.now() - t0), draft: restored };
}

async function restoreDraft(paneId: string, pane: ReloadPane, rows: string[]): Promise<boolean> {
  const same = () => {
    const now = readClaudePrompt(pane.screenRows());
    return !!now && now.rows.join("\n").trim() === rows.join("\n").trim();
  };
  if (!hasPlaceholder(rows)) {
    const text = draftText(rows, pane.term.cols);
    // Bracketed paste keeps a multi-line draft's newlines from submitting it.
    void writePty(paneId, text.includes("\n") ? `\x1b[200~${text}\x1b[201~` : text);
    if (await until(same, 1200)) return true;
    // Typed back, if not to the exact same wrap: leave it.
    return !readClaudePrompt(pane.screenRows())?.empty;
  }
  // Pasted chips only exist in Claude's own state. Ctrl+C filed the draft in
  // its prompt history, a few entries back (behind /clear and /resume).
  for (let i = 0; i < 4; i++) {
    const before = pane.screenRows().join("\n");
    void writePty(paneId, "\x1b[A");
    await until(() => pane.screenRows().join("\n") !== before, 400);
    await quiet(paneId, 40, 400);
    if (same()) return true;
  }
  // Not found: back down to the empty prompt; the draft stays in history.
  for (let i = 0; i < 4; i++) void writePty(paneId, "\x1b[B");
  return false;
}
