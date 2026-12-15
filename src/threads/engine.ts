/** The thread manager: owns every thread's runtime, starts and resumes the
 *  agent processes, queues prompts, replays journals and persists the index.
 *  Views only call this and subscribe to changes. */
import { invoke } from "@tauri-apps/api/core";
import { hasSecret } from "../secrets";
import { claude } from "./claude";
import { codex } from "./codex";
import { host, type HostEvent } from "./host";
import type { Adapter, IO, PromptImage, TurnEnd } from "./adapter";
import {
  emptyStats,
  uid,
  type Decision,
  type Harness,
  type PermissionMode,
  type ThreadMeta,
  type TurnItem,
  type UserItem,
} from "./model";
import { Runtime } from "./runtime";
import { mcpConfigFor, toolsSignature } from "./appTools";
import { defaultModel } from "./model";
import { ClaudeTranscriptReader, importTranscript, journalLine, transcriptRecords, type ImportedJournal, type JournalRecord } from "./importTranscript";
import { codexLive } from "./live";
import { normaliseAgents, relayInstruction, summarise } from "./subagents";
import { isAgentTool } from "./tools";

const ADAPTERS: Record<Harness, Adapter> = { claude, codex };
/** An idle agent process is put to sleep after this long; the next prompt
 *  resumes the same conversation. */
const IDLE_SLEEP_MS = 20 * 60_000;

export interface NewThreadOptions {
  harness: Harness;
  cwd: string;
  model?: string | null;
  mode?: PermissionMode;
}

export interface EngineHooks {
  /** A thread you aren't looking at finished, failed or needs you. */
  onAttention?(rt: Runtime, why: "done" | "error" | "approval"): void;
  /** A live turn is starting: the agent is about to write to the conversation. */
  onTurnStart?(rt: Runtime): void;
  /** A live turn ended (not a replay). */
  onTurnEnd?(rt: Runtime): void;
  /** Why this thread can't take a message right now (its terminal pane is
   *  busy with the same conversation), or null. */
  blockSend?(rt: Runtime): string | null;
  /** The thread was opened in the view. */
  onSelect?(rt: Runtime): void;
}

/** A terminal pane running Claude Code on the same conversation as a thread
 *  (implemented by main.ts, which owns the panes). While one is attached the
 *  thread is live with it: the pane's turns stream in from its transcript as
 *  they are written, and the thread's messages are typed into the pane. */
export interface PaneLink {
  /** A pane's Claude Code is up on this thread's conversation. */
  attached(rt: Runtime): boolean;
  /** Waits up to `ms` for the pane to sit idle at an empty prompt on the
   *  conversation, ready to be typed into. */
  ready(rt: Runtime, ms: number): Promise<boolean>;
  /** Types `text` into the pane's prompt; `beforeSubmit` runs right before
   *  Enter. False when it couldn't (nothing was submitted). */
  type(rt: Runtime, text: string, beforeSubmit: () => void): Promise<boolean>;
  /** Stops the pane's running turn. */
  interrupt(rt: Runtime): void;
  /** Mid-turn per the hooks or the screen. */
  working(rt: Runtime): boolean;
  /** What the pane is waiting on the user for, or null. */
  asking(rt: Runtime): { title: string; detail: string | null } | null;
  /** Brings the pane on screen. */
  reveal(rt: Runtime): void;
  /** The pane's turn ended in its transcript. */
  turnEnded(rt: Runtime, interrupted: boolean): void;
}

/** A thread following its pane's transcript. */
interface Follow {
  sid: string;
  /** Byte offset of the next unread transcript line. */
  end: number;
  reader: ClaudeTranscriptReader;
  timer: number;
  ticking: boolean;
  /** Prompts the thread typed into the pane, oldest first, until the
   *  transcript echoes them back. */
  typed: string[];
  lastLineAt: number;
}

interface Deferred {
  itemId: string;
  text: string;
  images: PromptImage[];
}

function deriveTitle(text: string): string {
  const line = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*_`>]/g, "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return "New thread";
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), 40)).replace(/[,.;:]$/, "") + "…";
}

/** Titles that only hold the place of a real name. */
const PLACEHOLDER_TITLES = new Set(["New thread", "Terminal conversation", "Thread"]);

function normaliseMeta(m: any): ThreadMeta | null {
  if (!m || typeof m.id !== "string" || typeof m.cwd !== "string") return null;
  return {
    id: m.id,
    title: typeof m.title === "string" ? m.title : "Thread",
    titleLocked: !!m.titleLocked,
    harness: m.harness === "codex" ? "codex" : "claude",
    cwd: m.cwd,
    model: typeof m.model === "string" ? m.model : null,
    mode: ["ask", "edits", "plan", "auto"].includes(m.mode) ? m.mode : "ask",
    sessionId: typeof m.sessionId === "string" ? m.sessionId : null,
    resumable: !!m.resumable,
    createdAt: Number(m.createdAt) || Date.now(),
    updatedAt: Number(m.updatedAt) || Date.now(),
    parentId: m.parentId ?? null,
    pinned: !!m.pinned,
    archived: !!m.archived,
    unread: !!m.unread,
    lastOutcome: m.lastOutcome ?? null,
    activity: typeof m.activity === "string" ? m.activity : "",
    agents: normaliseAgents(m.agents),
    agentNames: m.agentNames && typeof m.agentNames === "object" ? m.agentNames : undefined,
    agentHidden: Array.isArray(m.agentHidden) ? m.agentHidden.map(String) : undefined,
    stats: { ...emptyStats(), ...(m.stats ?? {}) },
    location: m.location?.kind === "cloud" ? m.location : { kind: "local" },
    linked: !!m.linked,
    pendingInTerminal: !!m.pendingInTerminal,
  };
}

class Engine {
  threads = new Map<string, Runtime>();
  /** The thread on screen; only others get the unread dot and chime. */
  visibleId: string | null = null;
  hooks: EngineHooks = {};
  /** Set by main.ts: how to reach a terminal pane sharing a conversation. */
  paneLink: PaneLink | null = null;
  private follows = new Map<string, Follow>();
  private followStarting = new Set<string>();
  private ios = new Map<string, IO>();
  private deferred = new Map<string, Deferred[]>();
  private listListeners = new Set<() => void>();
  private listQueued = false;
  private saveTimer = 0;
  private sleepTimers = new Map<string, number>();
  private ready: Promise<void> | null = null;

  init(): Promise<void> {
    this.ready ??= this.load();
    return this.ready;
  }

  private async load(): Promise<void> {
    let metas: ThreadMeta[] = [];
    try {
      const raw = await host.loadIndex();
      if (raw) metas = ((JSON.parse(raw)?.threads ?? []) as any[]).map(normaliseMeta).filter((m): m is ThreadMeta => !!m);
    } catch (e) {
      console.error("threads: couldn't read the index", e);
    }
    for (const m of metas) this.adopt(new Runtime(m));
    // A reloaded webview finds its agents still running: re-attach to them.
    for (const id of await host.running()) {
      const rt = this.threads.get(id);
      if (rt) {
        await host.attach(id, (ev) => this.onHostEvent(rt, ev));
        rt.a.ws = (await host.transport(id)) === "ws";
        await this.ensureLoaded(rt);
      } else void host.kill(id);
    }
    // The Live marker follows panes attaching and detaching.
    codexLive.onChange(() => {
      for (const rt of this.threads.values()) if (rt.meta.harness === "codex" && rt.meta.linked) rt.emit({ t: "meta" });
    });
    this.listChanged();
  }

  private adopt(rt: Runtime): void {
    this.threads.set(rt.meta.id, rt);
    let approvals = 0;
    rt.on((c) => {
      if (c.t === "approvals") {
        const n = rt.approvals.length;
        if (n > approvals && rt.meta.id !== this.visibleId && this.io(rt).live) {
          rt.meta.unread = true;
          this.hooks.onAttention?.(rt, "approval");
        }
        approvals = n;
      }
      // The sidebar's sub-agent tree follows its agents' progress.
      if (c.t === "reset") this.agentsSoon(rt);
      else if (c.t === "item") {
        const it = rt.items.get(c.id);
        if (it?.kind === "tool" && !it.parent && (isAgentTool(it.name) || it.name === "SendMessage" || it.name === "AgentCollab")) {
          this.agentsSoon(rt);
          // A message waiting to be passed on has been.
          const out: { text: string; at: number }[] | undefined = rt.a.agentOutbox?.get(rt.a.agentOutboxFor);
          if (out?.length && (it.name === "SendMessage" || it.name === "AgentCollab")) {
            rt.a.agentOutbox.clear();
            rt.emit({ t: "item", id: it.id });
          }
        }
      }
      if (c.t === "status" || c.t === "meta" || c.t === "approvals") {
        this.listChanged();
        if (c.t === "meta") this.saveSoon();
      }
    });
  }

  private agentsQueued = new Set<Runtime>();

  /** Re-reads a thread's sub-agents for the sidebar, at most once a frame. */
  private agentsSoon(rt: Runtime): void {
    if (this.agentsQueued.has(rt)) return;
    this.agentsQueued.add(rt);
    requestAnimationFrame(() => {
      this.agentsQueued.delete(rt);
      const next = summarise(rt);
      const prev = rt.meta.agents ?? [];
      if (!next.length && !rt.loaded) return;
      if (JSON.stringify(next) === JSON.stringify(prev)) return;
      // Settled (not live) changes are worth keeping across restarts.
      const settled = next.length !== prev.length || next.some((a, i) => a.status !== prev[i]?.status);
      rt.meta.agents = next.length ? next : undefined;
      this.listChanged();
      if (settled) this.saveSoon();
    });
  }

  // ------------------------------------------------------------ queries

  list(): Runtime[] {
    return [...this.threads.values()];
  }

  get(id: string | null | undefined): Runtime | null {
    return (id && this.threads.get(id)) || null;
  }

  onList(fn: () => void): () => void {
    this.listListeners.add(fn);
    return () => this.listListeners.delete(fn);
  }

  /** Coalesced to one notification per frame: streaming fires many changes. */
  listChanged(): void {
    if (this.listQueued) return;
    this.listQueued = true;
    requestAnimationFrame(() => {
      this.listQueued = false;
      for (const fn of this.listListeners) fn();
    });
  }

  adapter(rt: Runtime): Adapter {
    return ADAPTERS[rt.meta.harness];
  }

  queued(rt: Runtime): number {
    return this.deferred.get(rt.meta.id)?.length ?? 0;
  }

  // ------------------------------------------------------------ lifecycle

  create(opts: NewThreadOptions): Runtime {
    const now = Date.now();
    const meta: ThreadMeta = {
      id: uid("th"),
      title: "New thread",
      harness: opts.harness,
      cwd: opts.cwd,
      model: opts.model ?? defaultModel(opts.harness),
      mode: opts.mode ?? "ask",
      sessionId: null,
      resumable: false,
      createdAt: now,
      updatedAt: now,
      stats: emptyStats(),
      location: { kind: "local" },
      activity: "",
    };
    const rt = new Runtime(meta);
    rt.loaded = true;
    this.adopt(rt);
    this.saveSoon();
    this.listChanged();
    return rt;
  }

  /** Takes over a conversation that was running in a terminal pane: the
   *  thread resumes the same session, with its history converted from the
   *  CLI's own transcript. A thread already tied to that session is refreshed
   *  (the pane may have moved the conversation on) instead of duplicated. */
  async adoptConversation(opts: { harness: Harness; sessionId: string; cwd: string; title?: string | null; mode?: PermissionMode }): Promise<Runtime> {
    await this.init();
    const raw = await host.readTranscript(opts.harness, opts.sessionId);
    const imp = raw ? importTranscript(opts.harness, raw) : null;
    let rt = this.list().find((r) => r.meta.harness === opts.harness && r.meta.sessionId === opts.sessionId) ?? null;
    const existed = !!rt;
    if (rt && !imp?.journal) {
      // Nothing newer to read: the thread's own history stands.
      this.patch(rt, { archived: false });
      return rt;
    }
    if (rt) {
      if (rt.busy) this.interrupt(rt);
      await this.sleep(rt);
    } else {
      rt = this.create({ harness: opts.harness, cwd: opts.cwd, mode: opts.mode });
      rt.meta.sessionId = opts.sessionId;
    }
    const m = rt.meta;
    m.resumable = true;
    m.linked = true;
    m.archived = false;
    m.stats = emptyStats();
    m.lastOutcome = null;
    m.activity = "";
    // Named from its first real prompt once there is one (see loadImported).
    if (!m.titleLocked && PLACEHOLDER_TITLES.has(m.title)) m.title = "Terminal conversation";
    const text = imp?.journal
      ? "Opened from a terminal pane. Use either one: whichever you switch to catches up with what was said in the other."
      : "Continuing the conversation from the terminal. Its earlier messages couldn't be read here, but the agent still has them.";
    await this.loadImported(rt, imp, existed ? null : text);
    m.updatedAt = Date.now();
    m.unread = false;
    rt.emit({ t: "meta" });
    this.saveSoon();
    this.listChanged();
    return rt;
  }

  /** A thread shared with a terminal pane catches up with what was said in
   *  the pane: the history is rebuilt from the CLI's transcript and the
   *  background agent restarts on its next message, so it knows too. */
  async refreshFromTranscript(rt: Runtime): Promise<boolean> {
    const m = rt.meta;
    if (!m.linked || !m.sessionId || rt.busy) return false;
    // Live sync: the pane's turns already streamed in.
    if (this.follows.has(m.id)) {
      this.kick(rt);
      return false;
    }
    if (this.isLive(rt)) return false;
    const raw = await host.readTranscript(m.harness, m.sessionId);
    if (!raw) return false;
    const imp = importTranscript(m.harness, raw);
    await this.ensureLoaded(rt);
    const known = rt.order.filter((id) => rt.items.get(id)?.kind === "user").length;
    // A last turn read before its answer landed (an empty "done" turn) heals too.
    const lastUser = rt.order.map((id) => rt.items.get(id)?.kind).lastIndexOf("user");
    const unanswered =
      lastUser >= 0 && !rt.order.slice(lastUser + 1).some((id) => ["text", "tool", "thinking"].includes(rt.items.get(id)?.kind ?? ""));
    if (!imp.journal || rt.busy || (imp.prompts < known || (imp.prompts === known && !unanswered))) return false;
    if (imp.prompts === known) {
      await this.sleep(rt);
      await this.loadImported(rt, imp, null);
      rt.emit({ t: "meta" });
      this.saveSoon();
      this.listChanged();
      return true;
    }
    await this.sleep(rt);
    const extra = imp.prompts - known;
    await this.loadImported(rt, imp, `Caught up with ${extra} message${extra === 1 ? "" : "s"} from the terminal.`);
    m.updatedAt = Math.max(m.updatedAt, imp.lastAt ?? 0);
    rt.emit({ t: "meta" });
    this.saveSoon();
    this.listChanged();
    return true;
  }

  /** Rebuilds the thread from an imported transcript. A last turn still
   *  running in the terminal stays open, and the transcript is followed until
   *  the reply has landed. */
  private async loadImported(rt: Runtime, imp: ImportedJournal | null, note: string | null): Promise<void> {
    const m = rt.meta;
    const tail = note ? JSON.stringify({ t: Date.now(), u: { type: "notice", id: uid("n"), tone: "info", text: note } }) : "";
    let journal = imp?.journal ?? "";
    if (tail && imp?.pending) {
      // Before the unfinished turn, so the reply still follows its prompt.
      const lines = journal.split("\n");
      let at = lines.length;
      for (let i = lines.length - 1; i >= 0; i--)
        if (lines[i].includes('"u":{"type":"prompt"')) {
          at = i;
          break;
        }
      lines.splice(at, 0, tail);
      journal = lines.join("\n");
    } else if (tail) journal += tail + "\n";
    await host.writeJournal(m.id, journal).catch((e) => console.error("threads: couldn't write the journal", e));
    m.stats = emptyStats();
    m.pendingInTerminal = !!imp?.pending;
    rt.a.importLen = imp?.journal.length ?? 0;
    rt.loaded = false;
    await this.ensureLoaded(rt);
    // A thread from a terminal gets its name the first time there's a prompt
    // to name it by: from the prompt now, then by AI when a key is saved.
    if (!m.titleLocked && imp?.firstPrompt && PLACEHOLDER_TITLES.has(m.title)) {
      m.title = deriveTitle(imp.firstPrompt);
      rt.emit({ t: "meta" });
      void this.aiTitle(rt, false);
    }
  }

  private watching = new Set<string>();

  /** Follows the transcript of a turn still running in the terminal, so the
   *  reply streams into the thread as the pane writes it. */
  private watchTerminal(rt: Runtime): void {
    const id = rt.meta.id;
    if (this.watching.has(id)) return;
    this.watching.add(id);
    let quietSince = Date.now();
    let busy = false;
    const timer = window.setInterval(async () => {
      if (!rt.meta.pendingInTerminal || !this.threads.has(id) || !rt.meta.sessionId) {
        clearInterval(timer);
        this.watching.delete(id);
        return;
      }
      if (busy) return;
      busy = true;
      try {
        const raw = await host.readTranscript(rt.meta.harness, rt.meta.sessionId);
        const imp = raw ? importTranscript(rt.meta.harness, raw) : null;
        if (imp && imp.journal.length !== rt.a.importLen) {
          quietSince = Date.now();
          await this.loadImported(rt, imp, null);
          rt.meta.updatedAt = Math.max(rt.meta.updatedAt, imp.lastAt ?? 0);
          rt.emit({ t: "meta" });
          this.saveSoon();
          this.listChanged();
        } else if (Date.now() - quietSince > 10 * 60_000) {
          // The terminal went silent mid-turn (closed, killed): stop waiting.
          rt.meta.pendingInTerminal = false;
          rt.settle();
          rt.busy = false;
          rt.meta.activity = "Stopped in the terminal";
          rt.emit({ t: "status" });
          rt.emit({ t: "meta" });
          this.saveSoon();
        }
      } finally {
        busy = false;
      }
    }, 1200);
  }

  /** A transient note in the conversation (not journaled). */
  flash(rt: Runtime, tone: "info" | "warn" | "error", text: string): void {
    this.notice(rt, tone, text);
  }

  async ensureLoaded(rt: Runtime): Promise<void> {
    if (rt.loaded) return;
    rt.loaded = true;
    const text = await host.readJournal(rt.meta.id);
    const adapter = this.adapter(rt);
    const io = this.io(rt);
    rt.reset();
    rt.replaying = true;
    try {
      for (const line of text.split("\n")) {
        if (!line) continue;
        let r: any;
        try {
          r = JSON.parse(line);
        } catch {
          continue;
        }
        const at = Number(r.t) || rt.meta.createdAt;
        rt.a.clock = at;
        try {
          if (r.o !== undefined) adapter.ingest(rt, io, r.o, at);
          else if (r.u !== undefined) this.applyRecord(rt, r.u, at);
          else if ("x" in r) this.processGone(rt, at, true);
        } catch (e) {
          console.warn("threads: skipped a journal record", e);
        }
      }
    } finally {
      rt.replaying = false;
    }
    const alive = (await host.running()).includes(rt.meta.id);
    if (alive) rt.run = rt.busy ? "running" : "ready";
    else {
      rt.run = "sleeping";
      if (rt.busy && this.follows.has(rt.meta.id)) {
        // The pane is mid-turn: its transcript keeps streaming in.
        rt.a.paneTurn = true;
        rt.a.paneOrigin = true;
        rt.meta.pendingInTerminal = false;
      } else if (rt.busy && rt.meta.pendingInTerminal) {
        // The agent in the terminal pane is answering this turn.
        rt.meta.activity = "Replying in the terminal";
        this.watchTerminal(rt);
      } else {
        rt.meta.pendingInTerminal = false;
        if (rt.busy || rt.approvals.length) {
          // Closing what the journal left open is history too: no turn hooks.
          rt.replaying = true;
          try {
            this.processGone(rt, Date.now(), true);
          } finally {
            rt.replaying = false;
          }
        }
        rt.settle();
        rt.busy = false;
      }
    }
    rt.emit({ t: "reset" });
    this.listChanged();
  }

  /** Records the webview itself journaled (prompts, decisions). Shared by
   *  live sending and replay so both build the same items. */
  private applyRecord(rt: Runtime, u: any, at: number): void {
    switch (u.type) {
      case "prompt": {
        const queued = rt.busy;
        const files = Array.isArray(u.files) ? u.files.map(String) : undefined;
        rt.add({ id: u.id, kind: "user", parent: null, at, text: u.text ?? "", images: [], files, queued } as UserItem);
        if (!queued) this.beginTurn(rt, at);
        break;
      }
      case "dispatch": {
        const it = rt.items.get(u.id);
        if (it?.kind === "user") {
          it.queued = false;
          it.at = at;
          rt.order = rt.order.filter((x) => x !== it.id).concat(it.id);
        }
        this.beginTurn(rt, at);
        break;
      }
      case "cancel": {
        rt.items.delete(u.id);
        rt.order = rt.order.filter((id) => id !== u.id);
        rt.emit({ t: "reset" });
        break;
      }
      case "decision":
        rt.dropApproval(u.key);
        break;
      case "notice":
        rt.add({ id: u.id ?? uid("n"), kind: "notice", parent: null, at, tone: u.tone ?? "info", text: u.text ?? "" });
        break;
    }
  }

  private beginTurn(rt: Runtime, at: number): void {
    rt.busy = true;
    rt.turnStart = at;
    rt.turnTools = 0;
    rt.meta.activity = "Thinking";
    rt.meta.lastOutcome = null;
    rt.emit({ t: "status" });
    // A replayed turn is history, not something the agent is doing now.
    if (!rt.replaying) this.hooks.onTurnStart?.(rt);
  }

  private io(rt: Runtime): IO {
    let io = this.ios.get(rt.meta.id);
    if (!io) {
      const self = this;
      io = {
        get live() {
          return !rt.replaying;
        },
        write(msg) {
          if (rt.replaying || rt.run === "sleeping") return;
          host.write(rt.meta.id, msg).catch((e) => self.notice(rt, "error", String(e)));
        },
        endTurn(t) {
          self.endTurn(rt, t);
        },
        externalTurn(at) {
          clearTimeout(self.sleepTimers.get(rt.meta.id));
          self.beginTurn(rt, at);
        },
        notice(tone, text) {
          self.notice(rt, tone, text);
        },
      };
      this.ios.set(rt.meta.id, io);
    }
    return io;
  }

  private notice(rt: Runtime, tone: "info" | "warn" | "error", text: string): void {
    rt.add({ id: uid("n"), kind: "notice", parent: null, at: rt.a.clock ?? Date.now(), tone, text });
  }

  private endTurn(rt: Runtime, t: TurnEnd): void {
    const at = rt.replaying ? rt.a.clock ?? Date.now() : Date.now();
    if (!rt.busy && t.outcome === "done" && !t.ms) return;
    const turn: TurnItem = {
      id: uid("turn"),
      kind: "turn",
      parent: null,
      at,
      ms: Math.max(0, t.ms),
      tools: rt.turnTools,
      tokensIn: t.tokensIn,
      tokensOut: t.tokensOut,
      cost: t.cost,
      outcome: t.outcome,
      error: t.error,
    };
    rt.add(turn);
    const s = rt.meta.stats;
    s.turns++;
    s.tools += rt.turnTools;
    s.tokensIn += t.tokensIn;
    s.tokensOut += t.tokensOut;
    s.cost += t.cost ?? 0;
    s.ms += turn.ms;
    rt.turnTools = 0;
    if (t.outcome !== "done") {
      for (const it of rt.items.values())
        if (it.kind === "tool" && (it.status === "running" || it.status === "streaming")) {
          it.status = "stopped";
          it.endAt = at;
          rt.touch(it.id);
        }
    }
    if (rt.approvals.length) {
      // A finished turn can't still be waiting on anything.
      for (const a of [...rt.approvals]) rt.dropApproval(a.key);
    }
    rt.meta.lastOutcome = t.outcome;
    const files = rt.files.size;
    rt.meta.activity =
      t.outcome === "error"
        ? t.error?.split("\n")[0].slice(0, 90) ?? "Failed"
        : t.outcome === "interrupted"
          ? "Stopped"
          : files
            ? `Changed ${files} file${files === 1 ? "" : "s"}`
            : "Done";
    rt.meta.updatedAt = at;
    rt.busy = false;
    rt.a.agentOutbox?.clear();
    rt.emit({ t: "status" });
    rt.emit({ t: "meta" });
    if (rt.replaying) return;
    this.hooks.onTurnEnd?.(rt);
    const fromPane = !!rt.a.paneOrigin;
    rt.a.paneTurn = false;
    rt.a.paneOrigin = false;
    rt.a.awaitingPrompt = false;
    if (rt.a.followAfterTurn) {
      rt.a.followAfterTurn = false;
      void this.follow(rt);
    }

    const next = this.deferred.get(rt.meta.id)?.shift();
    if (next) {
      void this.dispatch(rt, next);
      return;
    }
    // Typed in the pane: the user was there to see it end.
    if (rt.meta.id !== this.visibleId && !fromPane) {
      rt.meta.unread = true;
      this.hooks.onAttention?.(rt, t.outcome === "error" ? "error" : "done");
    }
    // Live with a pane, the pane's Claude Code carries the conversation on:
    // a background agent kept around would answer from an old state next time.
    if (rt.a.restartAfterTurn || (this.follows.has(rt.meta.id) && rt.meta.harness === "claude")) {
      rt.a.restartAfterTurn = false;
      void this.sleep(rt);
    } else this.armSleep(rt);
    this.saveSoon();
  }

  private armSleep(rt: Runtime): void {
    clearTimeout(this.sleepTimers.get(rt.meta.id));
    // A connection to the shared Codex server costs nothing idle, and while a
    // pane shows the conversation it is what keeps the thread in step.
    if (this.isLive(rt)) return;
    this.sleepTimers.set(
      rt.meta.id,
      window.setTimeout(() => {
        if (!rt.busy && !rt.approvals.length) void this.sleep(rt);
      }, IDLE_SLEEP_MS)
    );
  }

  /** Ends the process on purpose; the conversation resumes on the next prompt. */
  /** OpenTerm's tools changed since this idle agent started (a setting, or
   *  a newer app): restart it before the turn, resuming the conversation, so
   *  it has them. Waits for the old process to be gone first. */
  private async refreshTools(rt: Runtime): Promise<void> {
    if (rt.busy || rt.run !== "ready" || this.adapter(rt).cli !== "claude") return;
    if (rt.a.toolsSig === undefined || rt.a.toolsSig === toolsSignature()) return;
    await this.sleep(rt);
    for (let i = 0; i < 100 && rt.a.expectExit; i++) await new Promise((r) => setTimeout(r, 30));
  }

  async sleep(rt: Runtime): Promise<void> {
    clearTimeout(this.sleepTimers.get(rt.meta.id));
    if (rt.run === "sleeping") return;
    rt.a.expectExit = true;
    await host.kill(rt.meta.id);
    rt.run = "sleeping";
    rt.emit({ t: "status" });
  }

  private processGone(rt: Runtime, at: number, replay: boolean): void {
    const unexpected = rt.busy && !rt.a.expectExit;
    rt.a.expectExit = false;
    if (unexpected) {
      const tail = rt.stderr.slice(-4).join("\n").trim();
      if (!replay) this.notice(rt, "error", tail ? `The agent stopped unexpectedly:\n${tail}` : "The agent stopped unexpectedly.");
      rt.a.clock = at;
      this.endTurn(rt, { ms: at - rt.turnStart, tokensIn: 0, tokensOut: 0, cost: null, outcome: "error", error: "The agent process ended" });
    }
    rt.settle();
    rt.busy = false;
  }

  private onHostEvent(rt: Runtime, ev: HostEvent): void {
    if (ev.kind === "out" && ev.line) {
      let msg: any;
      try {
        msg = JSON.parse(ev.line);
      } catch {
        return;
      }
      rt.a.clock = Date.now();
      try {
        this.adapter(rt).ingest(rt, this.io(rt), msg, Date.now());
      } catch (e) {
        console.error("threads: couldn't handle a message", e, msg);
      }
    } else if (ev.kind === "err" && ev.line) {
      rt.stderr.push(ev.line);
      if (rt.stderr.length > 40) rt.stderr.splice(0, rt.stderr.length - 40);
    } else if (ev.kind === "exit") {
      rt.run = "sleeping";
      this.processGone(rt, Date.now(), false);
      this.deferred.delete(rt.meta.id);
      rt.emit({ t: "status" });
      this.saveSoon();
    }
  }

  private async ensureProcess(rt: Runtime): Promise<void> {
    if (rt.run !== "sleeping") {
      while (rt.run === "starting") await new Promise((r) => setTimeout(r, 30));
      if ((rt.run as string) !== "sleeping") return;
    }
    rt.run = "starting";
    rt.emit({ t: "status" });
    const adapter = this.adapter(rt);
    try {
      await host.attach(rt.meta.id, (ev) => this.onHostEvent(rt, ev));
      if (adapter.cli === "claude") {
        rt.a.toolsSig = toolsSignature();
        rt.a.mcp = await mcpConfigFor(rt.meta.id);
      }
      const args = adapter.args(rt);
      rt.stderr = [];
      // Codex: the shared app-server when it can be had (live sync with
      // terminal panes), a process of the thread's own otherwise.
      rt.a.ws = false;
      if (adapter.cli === "codex" && (await codexLive.server())) {
        rt.a.ws = await host.connect(rt.meta.id, adapter.journalSkip).then(
          () => true,
          (e) => (console.warn("threads: shared Codex server unavailable, using a process", e), false)
        );
      }
      if (!rt.a.ws) await host.spawn(rt.meta.id, adapter.cli, args, rt.meta.cwd, adapter.journalSkip);
      rt.run = "ready";
      this.saveSoon();
      adapter.started(rt, this.io(rt));
    } catch (e) {
      rt.run = "sleeping";
      rt.emit({ t: "status" });
      throw e;
    }
  }

  // ------------------------------------------------------------ actions

  async send(rt: Runtime, text: string, images: PromptImage[] = [], thumbs: string[] = [], files: string[] = [], extra = ""): Promise<void> {
    await this.ensureLoaded(rt);
    text = text.trim();
    if (!text && !images.length && !files.length) return;
    const at = Date.now();
    const id = uid("u");
    // The live pane is mid-turn and the transcript hasn't shown it yet: the
    // thread is busy with it from now on, so this message waits its turn.
    if (!rt.busy && this.follows.has(rt.meta.id) && this.paneLink?.attached(rt) && this.paneLink.working(rt)) {
      rt.a.paneTurn = true;
      rt.a.paneOrigin = true;
      rt.a.awaitingPrompt = true;
      this.beginTurn(rt, at);
    }
    const queued = rt.busy;
    rt.add({ id, kind: "user", parent: null, at, text, images: thumbs, files: files.length ? files : undefined, queued } as UserItem);
    void host.append(rt.meta.id, { type: "prompt", id, text, images: images.length, ...(files.length ? { files } : {}) });
    if (!rt.meta.titleLocked && rt.order.filter((i) => rt.items.get(i)?.kind === "user").length === 1) {
      rt.meta.title = deriveTitle(text || files.map((f) => f.split(/[\\/]/).pop()).join(", "));
    }
    const first = rt.order.filter((i) => rt.items.get(i)?.kind === "user").length === 1;
    if (first && !rt.meta.titleLocked && text) void this.aiTitle(rt, false);
    rt.meta.updatedAt = at;
    rt.meta.archived = false;
    rt.emit({ t: "meta" });
    clearTimeout(this.sleepTimers.get(rt.meta.id));
    // Files go along as paths: both agents open them with their own tools
    // (Claude Code reads PDFs, images and notebooks natively).
    const prompt = files.length
      ? `${text}${text ? "\n\n" : ""}Attached file${files.length > 1 ? "s" : ""} (read ${files.length > 1 ? "them" : "it"} from disk):\n${files.map((f) => `- ${f}`).join("\n")}`
      : text;
    const job = { itemId: id, text: prompt + extra, images };
    if (queued) {
      const q = this.deferred.get(rt.meta.id) ?? [];
      q.push(job);
      this.deferred.set(rt.meta.id, q);
      rt.emit({ t: "status" });
      return;
    }
    rt.a.paneTurn = this.viaPane(rt, job);
    if (!rt.a.paneTurn) await this.refreshTools(rt);
    this.beginTurn(rt, at);
    await this.run(rt, job);
  }

  private async dispatch(rt: Runtime, job: Deferred): Promise<void> {
    const it = rt.items.get(job.itemId);
    if (it?.kind === "user") {
      it.queued = false;
      it.at = Date.now();
      rt.order = rt.order.filter((x) => x !== it.id).concat(it.id);
      rt.emit({ t: "reset" });
    }
    void host.append(rt.meta.id, { type: "dispatch", id: job.itemId });
    rt.a.paneTurn = this.viaPane(rt, job);
    if (!rt.a.paneTurn) await this.refreshTools(rt);
    this.beginTurn(rt, Date.now());
    await this.run(rt, job);
  }

  /** Whether a message goes to the live pane (typed into its Claude Code)
   *  rather than to the thread's own agent. Images can't be typed. */
  private viaPane(rt: Runtime, job: Deferred): boolean {
    return !job.images.length && this.follows.has(rt.meta.id) && !!this.paneLink?.attached(rt);
  }

  private async run(rt: Runtime, job: Deferred): Promise<void> {
    if (rt.a.paneTurn) {
      const f = this.follows.get(rt.meta.id);
      const link = this.paneLink;
      const typed =
        !!f &&
        !!link &&
        (await link.ready(rt, 4000)) &&
        this.follows.get(rt.meta.id) === f &&
        (await link.type(rt, job.text, () => f.typed.push(job.itemId)));
      if (typed) {
        this.kick(rt);
        return;
      }
      // The pane isn't free (a draft, a dialog, it quit): the thread's own
      // agent answers, and the pane catches up afterwards.
      rt.a.paneTurn = false;
      if (f) f.typed = f.typed.filter((id) => id !== job.itemId);
      console.info("[live-pane] couldn't type into the pane; answering in the background");
      this.hooks.onTurnStart?.(rt);
      await this.refreshTools(rt);
    }
    try {
      await this.ensureProcess(rt);
      this.adapter(rt).prompt(rt, this.io(rt), job.text, job.images);
    } catch (e) {
      this.notice(rt, "error", String(e));
      this.endTurn(rt, { ms: 0, tokensIn: 0, tokensOut: 0, cost: null, outcome: "error", error: String(e) });
    }
  }

  /** Drops a prompt that is still waiting in the queue. */
  cancelQueued(rt: Runtime, itemId: string): void {
    const q = this.deferred.get(rt.meta.id);
    if (!q) return;
    const i = q.findIndex((j) => j.itemId === itemId);
    if (i < 0) return;
    q.splice(i, 1);
    void host.append(rt.meta.id, { type: "cancel", id: itemId });
    rt.items.delete(itemId);
    rt.order = rt.order.filter((id) => id !== itemId);
    rt.emit({ t: "reset" });
  }

  interrupt(rt: Runtime): void {
    if (!rt.busy) return;
    if (rt.a.paneTurn && this.paneLink) {
      // The pane is running the turn: stop it there, like Esc would.
      this.deferred.delete(rt.meta.id);
      const at = Date.now();
      rt.a.interruptAt = at;
      this.paneLink.interrupt(rt);
      const id = rt.meta.id;
      window.setTimeout(() => {
        const cur = this.threads.get(id);
        if (cur?.busy && cur.a.interruptAt === at && cur.a.paneTurn) this.endFollowedTurn(cur, true);
      }, 6000);
      return;
    }
    if (rt.run === "sleeping") {
      rt.busy = false;
      rt.emit({ t: "status" });
      return;
    }
    // Answer anything pending first: the harness waits on it.
    for (const a of [...rt.approvals]) this.decide(rt, a.key, { behavior: "deny", message: "The user stopped the turn." });
    this.deferred.delete(rt.meta.id);
    const at = Date.now();
    rt.a.interruptAt = at;
    this.adapter(rt).interrupt(rt, this.io(rt));
    // A harness that ignores the interrupt still has to stop.
    const id = rt.meta.id;
    window.setTimeout(() => {
      const cur = this.threads.get(id);
      if (cur?.busy && cur.a.interruptAt === at) {
        this.notice(cur, "warn", "The agent didn't stop in time, so it was ended.");
        void this.sleep(cur).then(() => {
          if (cur.busy) this.endTurn(cur, { ms: Date.now() - cur.turnStart, tokensIn: 0, tokensOut: 0, cost: null, outcome: "interrupted" });
        });
      }
    }, 8000);
  }

  decide(rt: Runtime, key: string, d: Decision): void {
    const respond = rt.responders.get(key);
    if (!respond) return;
    respond(d);
    void host.append(rt.meta.id, { type: "decision", key, behavior: d.behavior });
    rt.dropApproval(key);
  }

  async setMode(rt: Runtime, mode: PermissionMode): Promise<void> {
    if (rt.meta.mode === mode) return;
    rt.meta.mode = mode;
    rt.emit({ t: "meta" });
    if (rt.run === "sleeping") return;
    if (this.adapter(rt).setMode(rt, this.io(rt), mode) === "restart") {
      if (rt.busy) rt.a.restartAfterTurn = true;
      else await this.sleep(rt);
    }
  }

  async setModel(rt: Runtime, model: string | null): Promise<void> {
    if (rt.meta.model === model) return;
    rt.meta.model = model;
    rt.emit({ t: "meta" });
    if (rt.run === "sleeping") return;
    if (this.adapter(rt).setModel(rt, this.io(rt), model) === "restart") {
      if (rt.busy) rt.a.restartAfterTurn = true;
      else await this.sleep(rt);
    }
  }

  async setEffort(rt: Runtime, effort: string | null): Promise<void> {
    if ((rt.meta.effort ?? null) === effort) return;
    rt.meta.effort = effort;
    rt.emit({ t: "meta" });
    if (rt.run === "sleeping") return;
    if (this.adapter(rt).setEffort(rt, this.io(rt), effort) === "restart") {
      if (rt.busy) rt.a.restartAfterTurn = true;
      else await this.sleep(rt);
    }
  }

  setHarness(rt: Runtime, harness: Harness): void {
    // Only before the first prompt: a conversation can't change harness.
    if (rt.order.length || rt.meta.harness === harness) return;
    rt.meta.harness = harness;
    rt.meta.model = defaultModel(harness);
    rt.meta.effort = null;
    rt.meta.sessionId = null;
    rt.emit({ t: "meta" });
  }

  setCwd(rt: Runtime, cwd: string): void {
    if (rt.order.length) return;
    rt.meta.cwd = cwd;
    rt.emit({ t: "meta" });
  }

  /** True while an AI title is being written for this thread. */
  naming = new Set<string>();

  /** Names the thread with the OpenRouter key, if one is saved. Silent on
   *  failure: the first-message title stays. `lock` = the user asked for it. */
  async aiTitle(rt: Runtime, lock: boolean): Promise<boolean> {
    if (this.naming.has(rt.meta.id)) return false;
    if (!hasSecret("openrouter")) {
      if (lock) this.notice(rt, "warn", "Naming with AI needs an OpenRouter key: add one in Settings → AI.");
      return false;
    }
    await this.ensureLoaded(rt);
    const users: string[] = [];
    const replies: string[] = [];
    for (const id of rt.order) {
      const it = rt.items.get(id);
      if (it?.kind === "user" && it.text) users.push(it.text);
      else if (it?.kind === "text" && !it.parent && it.text) replies.push(it.text);
    }
    if (!users.length) return false;
    const clip = (t: string, n: number) => (t.length > n ? t.slice(0, n) + "…" : t);
    let context = `First message:\n${clip(users[0], 1200)}`;
    if (lock) {
      if (users.length > 1) context += `\n\nLater messages:\n${users.slice(1).slice(-3).map((u) => `- ${clip(u, 240)}`).join("\n")}`;
      if (replies.length) context += `\n\nAgent's latest reply:\n${clip(replies[replies.length - 1], 600)}`;
    }
    this.naming.add(rt.meta.id);
    rt.emit({ t: "meta" });
    try {
      const title = (await invoke<string>("name_thread", { context })).trim();
      // The user may have typed a name meanwhile.
      if (!title || (!lock && rt.meta.titleLocked)) return false;
      rt.meta.title = title.slice(0, 120);
      if (lock) rt.meta.titleLocked = true;
      return true;
    } catch (e) {
      console.warn("threads: AI title failed", e);
      if (lock) this.notice(rt, "warn", `Couldn't name this thread with AI: ${String(e)}`);
      return false;
    } finally {
      this.naming.delete(rt.meta.id);
      rt.emit({ t: "meta" });
    }
  }

  renameAgent(rt: Runtime, toolId: string, name: string): void {
    const n = name.trim().slice(0, 120);
    const names = { ...(rt.meta.agentNames ?? {}) };
    if (n) names[toolId] = n;
    else delete names[toolId];
    rt.meta.agentNames = Object.keys(names).length ? names : undefined;
    this.agentsSoon(rt);
    rt.emit({ t: "meta" });
  }

  /** Takes a sub-agent off the sidebar (its history stays in the thread). */
  closeAgent(rt: Runtime, toolId: string): void {
    const hidden = new Set(rt.meta.agentHidden ?? []);
    hidden.add(toolId);
    rt.meta.agentHidden = [...hidden];
    rt.meta.agents = (rt.meta.agents ?? []).filter((a) => a.id !== toolId);
    if (!rt.meta.agents.length) rt.meta.agents = undefined;
    this.listChanged();
    rt.emit({ t: "meta" });
  }

  /** A message for one of the thread's sub-agents, passed on by the main
   *  agent. Shows in the sub-agent's view until the main agent sends it. */
  async sendToAgent(rt: Runtime, toolId: string, text: string): Promise<void> {
    await this.ensureLoaded(rt);
    const t = rt.tool(toolId);
    text = text.trim();
    if (!t || !text) return;
    const box: Map<string, { text: string; at: number }[]> = (rt.a.agentOutbox ??= new Map());
    box.clear();
    box.set(toolId, [{ text, at: Date.now() }]);
    rt.a.agentOutboxFor = toolId;
    rt.emit({ t: "item", id: toolId });
    const name = rt.meta.agentNames?.[toolId] || String(t.input?.description || "sub-agent");
    await this.send(rt, `@[${name}] ${text}`, [], [], [], relayInstruction(rt, t));
  }

  rename(rt: Runtime, title: string): void {
    const t = title.trim();
    if (!t) return;
    rt.meta.title = t.slice(0, 120);
    rt.meta.titleLocked = true;
    rt.emit({ t: "meta" });
  }

  patch(rt: Runtime, p: Partial<Pick<ThreadMeta, "pinned" | "archived" | "unread">>): void {
    Object.assign(rt.meta, p);
    rt.emit({ t: "meta" });
  }

  markSeen(rt: Runtime | null): void {
    this.visibleId = rt?.meta.id ?? null;
    if (rt?.meta.unread) this.patch(rt, { unread: false });
  }

  async remove(rt: Runtime): Promise<void> {
    clearTimeout(this.sleepTimers.get(rt.meta.id));
    rt.a.expectExit = true;
    host.detach(rt.meta.id);
    await host.deleteJournal(rt.meta.id);
    this.threads.delete(rt.meta.id);
    this.ios.delete(rt.meta.id);
    this.deferred.delete(rt.meta.id);
    this.saveSoon();
    this.listChanged();
  }

  /** Stops the headless process so the same conversation can continue in a
   *  terminal pane (`claude --resume` / `codex resume`). */
  /** Live Codex sync: attached to the shared server while a terminal
   *  pane shows the same conversation through it, so both see every turn. */
  isLive(rt: Runtime): boolean {
    if (rt.meta.harness === "claude") return this.follows.has(rt.meta.id) && !!this.paneLink?.attached(rt);
    return rt.meta.harness === "codex" && !!rt.a.ws && rt.run !== "sleeping" && !!codexLive.paneOf(rt.meta.sessionId);
  }

  /** What the live pane is waiting on the user for, if anything. */
  paneAsk(rt: Runtime): { title: string; detail: string | null } | null {
    return this.isLive(rt) ? this.paneLink?.asking(rt) ?? null : null;
  }

  following(rt: Runtime): boolean {
    return this.follows.has(rt.meta.id);
  }

  // ------------------------------------------------------------ live pane (Claude)

  /** Starts following the transcript of the pane sharing this thread's
   *  conversation: catches up with everything said there first, then streams
   *  each line in as the pane writes it. */
  async follow(rt: Runtime): Promise<void> {
    const id = rt.meta.id;
    const sid = rt.meta.sessionId;
    if (rt.meta.harness !== "claude" || !sid) return;
    const cur = this.follows.get(id);
    if (cur?.sid === sid) {
      this.kick(rt);
      return;
    }
    if (cur) this.unfollow(rt);
    if (this.followStarting.has(id)) return;
    this.followStarting.add(id);
    try {
      await this.init();
      await this.ensureLoaded(rt);
      // The thread's own agent is answering right now: once it's done.
      if (rt.busy && !rt.a.paneTurn) {
        rt.a.followAfterTurn = true;
        return;
      }
      // One writer at a time: the pane's agent takes over the conversation.
      if (rt.run !== "sleeping") await this.sleep(rt);
      const snap = await host.tailTranscript(sid, 0).catch(() => null);
      if (!snap?.found || rt.meta.sessionId !== sid || !this.threads.has(id)) return;
      const reader = new ClaudeTranscriptReader();
      for (const r of transcriptRecords(snap.text)) reader.feed(r);
      const f: Follow = { sid, end: snap.end, reader, timer: 0, ticking: false, typed: [], lastLineAt: Date.now() };
      this.follows.set(id, f);
      if (!rt.meta.linked || !rt.meta.resumable) {
        rt.meta.linked = true;
        rt.meta.resumable = true;
      }
      await this.catchUp(rt, snap.text);
      this.schedule(rt, f);
      rt.emit({ t: "meta" });
      rt.emit({ t: "status" });
      this.saveSoon();
      console.info(`[live-pane] following ${sid.slice(0, 8)} for ${id}`);
    } finally {
      this.followStarting.delete(id);
    }
  }

  /** Stops following (the pane closed or moved to another conversation). */
  unfollow(rt: Runtime): void {
    const f = this.follows.get(rt.meta.id);
    if (!f) return;
    clearTimeout(f.timer);
    this.follows.delete(rt.meta.id);
    // A pane turn still open here ends with the pane.
    if (rt.busy && rt.a.paneTurn) this.endFollowedTurn(rt, true, f);
    rt.emit({ t: "meta" });
    rt.emit({ t: "status" });
    console.info(`[live-pane] stopped following ${f.sid.slice(0, 8)}`);
  }

  /** Reads the transcript now instead of at the next tick. */
  kick(rt: Runtime): void {
    const f = this.follows.get(rt.meta.id);
    if (!f) return;
    clearTimeout(f.timer);
    void this.tick(rt, f);
  }

  /** Rebuilds the thread from the transcript when the pane said more than the
   *  thread knows (or is mid-turn). */
  private async catchUp(rt: Runtime, raw: string): Promise<void> {
    const imp = importTranscript("claude", raw);
    if (!imp.journal) return;
    const kinds = rt.order.map((i) => rt.items.get(i)?.kind);
    const known = kinds.filter((k) => k === "user").length;
    const lastUser = kinds.lastIndexOf("user");
    const unanswered = lastUser >= 0 && !kinds.slice(lastUser + 1).some((k) => k === "text" || k === "tool" || k === "thinking");
    if (imp.prompts < known || (imp.prompts === known && !unanswered && !imp.pending)) return;
    const extra = imp.prompts - known;
    await this.loadImported(rt, imp, extra > 0 && known > 0 ? `Caught up with ${extra} message${extra === 1 ? "" : "s"} from the terminal.` : null);
    rt.meta.updatedAt = Math.max(rt.meta.updatedAt, imp.lastAt ?? 0);
  }

  private schedule(rt: Runtime, f: Follow): void {
    clearTimeout(f.timer);
    if (this.follows.get(rt.meta.id) !== f) return;
    // Quick while a turn runs, relaxed at rest: one metadata call per tick.
    f.timer = window.setTimeout(() => void this.tick(rt, f), rt.busy || this.paneLink?.working(rt) ? 100 : 300);
  }

  private async tick(rt: Runtime, f: Follow): Promise<void> {
    if (f.ticking || this.follows.get(rt.meta.id) !== f) return;
    f.ticking = true;
    try {
      const r = await host.tailTranscript(f.sid, f.end);
      if (this.follows.get(rt.meta.id) !== f) return;
      if (r.reset) {
        // The file was replaced: start over from the top.
        this.unfollow(rt);
        void this.follow(rt);
        return;
      }
      if (r.text) {
        f.end = r.end;
        f.lastLineAt = Date.now();
        const recs: JournalRecord[] = [];
        for (const x of transcriptRecords(r.text)) {
          // The thread's own (background) agent: already in the journal.
          if (x?.entrypoint === "sdk-cli") continue;
          recs.push(...f.reader.feed(x));
        }
        this.applyFollowed(rt, f, recs);
      } else if (rt.busy && rt.a.paneTurn) {
        // No end-of-turn line (an older CLI, hooks off, a local slash
        // command): a pane at rest with nothing written for a while is done.
        const quiet = Date.now() - Math.max(f.lastLineAt, rt.turnStart);
        if (quiet > 1500 && !this.paneLink?.working(rt) && (f.reader.answered || !f.reader.open || quiet > 4000)) this.endFollowedTurn(rt, false, f);
      }
    } catch (e) {
      console.warn("[live-pane] transcript read failed", e);
    } finally {
      f.ticking = false;
      this.schedule(rt, f);
    }
  }

  /** Ends a turn the pane was running, as the transcript would have. */
  private endFollowedTurn(rt: Runtime, interrupted: boolean, f = this.follows.get(rt.meta.id)): void {
    if (f) {
      f.typed = [];
      const recs = f.reader.close(interrupted);
      if (recs.length) {
        this.applyFollowed(rt, f, recs);
        if (!rt.busy) return;
      }
    }
    if (rt.busy)
      this.endTurn(rt, { ms: Date.now() - rt.turnStart, tokensIn: 0, tokensOut: 0, cost: null, outcome: interrupted ? "interrupted" : "done" });
  }

  /** Shows and journals records converted from the pane's transcript. */
  private applyFollowed(rt: Runtime, f: Follow, recs: JournalRecord[]): void {
    const lines: string[] = [];
    const adapter = this.adapter(rt);
    const io = this.io(rt);
    for (const rec of recs) {
      rt.a.clock = rec.t;
      if (rec.u?.type === "prompt") {
        // Sent from the thread: already on screen and journaled.
        if (f.typed.length) {
          f.typed.shift();
          continue;
        }
        // The pane's turn the thread already shows as running.
        const awaited = rt.busy && rt.a.awaitingPrompt;
        rt.a.awaitingPrompt = false;
        if (rt.busy && !awaited) this.endTurn(rt, { ms: Date.now() - rt.turnStart, tokensIn: 0, tokensOut: 0, cost: null, outcome: "done" });
        rt.add({ id: rec.u.id, kind: "user", parent: null, at: rec.t, text: rec.u.text ?? "", images: [] } as UserItem);
        lines.push(journalLine(rec));
        rt.a.paneTurn = true;
        rt.a.paneOrigin = true;
        rt.meta.archived = false;
        if (!rt.meta.titleLocked && PLACEHOLDER_TITLES.has(rt.meta.title) && rec.u.text && !String(rec.u.text).startsWith("/")) {
          rt.meta.title = deriveTitle(rec.u.text);
          void this.aiTitle(rt, false);
        }
        if (!awaited) this.beginTurn(rt, Date.now());
        continue;
      }
      if (!rec.o) continue;
      // A late end marker for a turn that was already closed here.
      if (rec.o.type === "result" && !rt.busy) continue;
      if (rec.o.type === "result") this.paneLink?.turnEnded(rt, rec.o.subtype === "error_during_execution");
      lines.push(journalLine(rec));
      try {
        adapter.ingest(rt, io, rec.o, rec.t);
      } catch (e) {
        console.error("threads: couldn't show a pane message", e, rec.o);
      }
    }
    if (lines.length) {
      void host.appendRaw(rt.meta.id, lines.join("\n"));
      rt.meta.updatedAt = Date.now();
      rt.emit({ t: "meta" });
      this.saveSoon();
    }
  }

  /** A pane now shows this Codex conversation through the shared server:
   *  attach the thread too, so the pane's turns stream in as they happen. A
   *  thread that could only get a process of its own goes back to sleep (the
   *  restart sync covers it). */
  async goLive(sessionId: string): Promise<void> {
    await this.init();
    const rt = this.list().find((r) => r.meta.harness === "codex" && r.meta.sessionId === sessionId);
    if (!rt?.meta.resumable) return;
    await this.ensureLoaded(rt);
    try {
      await this.ensureProcess(rt);
    } catch (e) {
      console.warn("threads: couldn't attach to the shared Codex server", e);
    }
    if (rt.run !== "sleeping" && !rt.a.ws && !rt.busy) await this.sleep(rt);
    else clearTimeout(this.sleepTimers.get(rt.meta.id));
    rt.emit({ t: "meta" });
  }

  async handoff(rt: Runtime): Promise<{ agent: string; sessionId: string; cwd: string } | null> {
    if (!rt.meta.sessionId || !rt.meta.resumable) return null;
    if (rt.busy) this.interrupt(rt);
    await this.sleep(rt);
    return { agent: rt.meta.harness, sessionId: rt.meta.sessionId, cwd: rt.meta.cwd };
  }

  saveSoon(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      const threads = [...this.threads.values()].map((r) => r.meta);
      host.saveIndex(JSON.stringify({ version: 1, threads })).catch((e) => console.error("threads: save failed", e));
    }, 400);
  }
}

export const engine = new Engine();
export type { Runtime };
