/** Codex adapter: `codex app-server`, JSON-RPC over stdio (no "jsonrpc"
 *  header). initialize -> initialized -> thread/start|resume -> turn/start.
 *  Items stream as item/started, deltas, item/completed; approvals arrive as
 *  server requests answered with `{decision}`. */
import type { Adapter, IO, PromptImage } from "./adapter";
import { setModelList, type ModelChoice, type PermissionMode, type TextItem, type ThinkingItem, type ToolItem, type UserItem } from "./model";
import { diffCounts, type Runtime } from "./runtime";
import { activityOf } from "./tools";

let modelsAsked = false;

const POLICY: Record<PermissionMode, { approvalPolicy: string; sandbox: string }> = {
  ask: { approvalPolicy: "untrusted", sandbox: "workspace-write" },
  edits: { approvalPolicy: "on-request", sandbox: "workspace-write" },
  plan: { approvalPolicy: "on-request", sandbox: "read-only" },
  auto: { approvalPolicy: "never", sandbox: "danger-full-access" },
};

/** The thread's mode for the conversation's live settings (turn/start
 *  overrides take a full sandbox policy, not the mode name). */
function sandboxPolicy(sandbox: string): Record<string, unknown> {
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  if (sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  return { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

const SANDBOX_MODE: Record<string, string> = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" };

/** Our mode for the settings a conversation is actually running with, when
 *  they match one. */
function modeOf(approvalPolicy: unknown, sandbox: any): PermissionMode | null {
  const sb = SANDBOX_MODE[sandbox?.type ?? ""] ?? null;
  for (const [mode, p] of Object.entries(POLICY) as [PermissionMode, (typeof POLICY)[PermissionMode]][])
    if (p.approvalPolicy === approvalPolicy && p.sandbox === sb) return mode;
  return null;
}

interface CodexState {
  next: number;
  /** A turn a terminal pane started on the shared server is running. */
  external: boolean;
  /** The thread's mode differs from the conversation's live settings: send
   *  it with the next turn (shared server only). */
  policyDirty: boolean;
  /** The mode last agreed with the shared server; a different one now means
   *  the user picked it since (and it wins over the conversation's). */
  syncedMode?: PermissionMode;
  pending: Map<number, (result: any, error: any) => void>;
  threadReady: boolean;
  outbox: (() => void)[];
  turnId: string | null;
  interrupting: boolean;
  turnUsageIn: number;
  turnUsageOut: number;
  totalIn: number;
  totalOut: number;
}

function st(rt: Runtime): CodexState {
  if (!rt.a.codex)
    rt.a.codex = {
      next: 1,
      external: false,
      policyDirty: false,
      pending: new Map(),
      threadReady: false,
      outbox: [],
      turnId: null,
      interrupting: false,
      turnUsageIn: 0,
      turnUsageOut: 0,
      totalIn: 0,
      totalOut: 0,
    } satisfies CodexState;
  return rt.a.codex;
}

function request(rt: Runtime, io: IO, method: string, params: unknown, done?: (result: any, error: any) => void): void {
  const s = st(rt);
  const id = s.next++;
  if (done) s.pending.set(id, done);
  io.write({ id, method, params });
}

function whenReady(rt: Runtime, fn: () => void): void {
  const s = st(rt);
  if (s.threadReady) fn();
  else s.outbox.push(fn);
}

/** Codex reports commands wrapped in the shell call that ran them
 *  (`"…\pwsh.exe" -Command 'npm test'`); show the command itself. */
export function cleanCommand(cmd: unknown): string {
  const c = String(cmd ?? "").trim();
  const m = /^"?[^"\s]*?(?:pwsh|powershell|bash|sh|cmd|zsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c|\/s \/c)\s+([\s\S]+)$/i.exec(c);
  if (!m) return c;
  let inner = m[1].trim();
  const q = inner[0];
  if ((q === "'" || q === '"') && inner.endsWith(q)) inner = inner.slice(1, -1);
  return q === "'" ? inner.replace(/''/g, "'") : inner;
}

/** Codex sub-agents run as threads of their own: child thread id -> the
 *  spawnAgent call that started it, whose card their items nest under. */
function kids(rt: Runtime): Map<string, string> {
  return (rt.a.codexKids ??= new Map<string, string>());
}

/** Where a notification belongs: the main conversation (null), a
 *  sub-agent's card (its spawn call id), or nowhere we know of (false). */
function ownerOf(rt: Runtime, threadId: unknown): string | null | false {
  if (typeof threadId !== "string" || !threadId || !rt.meta.sessionId || threadId === rt.meta.sessionId) return null;
  return kids(rt).get(threadId) ?? false;
}

const AGENT_STATUS: Record<string, ToolItem["status"]> = {
  pendingInit: "running",
  running: "running",
  completed: "done",
  shutdown: "done",
  errored: "error",
  notFound: "error",
  interrupted: "stopped",
};

/** Every collab call reports the last known state of the agents it touched;
 *  the spawn call's card follows it (spawning returns long before the agent
 *  is done). */
function noteAgentStates(rt: Runtime, item: any, at: number): void {
  const states = item.agentsStates ?? {};
  for (const [thread, state] of Object.entries<any>(states)) {
    const t = rt.tool(kids(rt).get(thread) ?? "");
    if (!t || !state?.status) continue;
    const next = AGENT_STATUS[state.status];
    if (!next || (t.status === next && !(state.message && next === "done" && !t.output))) continue;
    if (t.status === "waiting" && next === "running") continue;
    t.status = next;
    if (next !== "running") t.endAt ??= at;
    else t.endAt = undefined;
    if (typeof state.message === "string" && state.message.trim() && next !== "running") t.output = state.message;
    rt.touch(t.id);
  }
}

/** Replays what a sub-agent's thread said before its spawn call named it. */
function releaseHeld(rt: Runtime, threads: string[]): void {
  const held: Map<string, { msg: any; at: number }[]> | undefined = rt.a.codexHeld;
  if (!held) return;
  for (const th of threads) {
    const list = held.get(th);
    if (!list) continue;
    held.delete(th);
    for (const r of list) codex.ingest(rt, NO_IO, r.msg, r.at);
  }
}

/** Sub-agent items never write or end turns. */
const NO_IO: IO = { live: false, write() {}, endTurn() {}, externalTurn() {}, notice() {} };

const COLLAB_VERB: Record<string, string> = {
  wait: "wait",
  sendInput: "message",
  sendMessage: "message",
  followupTask: "message",
  resumeAgent: "resume",
  closeAgent: "close",
  interruptAgent: "interrupt",
  listAgents: "list",
};

function mapItem(rt: Runtime, item: any, at: number, final: boolean, parent: string | null = null): void {
  const id = String(item.id ?? "");
  if (!id) return;
  switch (item.type) {
    case "agentMessage":
    case "plan": {
      const ex = rt.items.get(id) as TextItem | undefined;
      if (ex) {
        if (item.text) ex.text = item.text;
        ex.done = final;
        rt.touch(id);
      } else if (!final || item.text) rt.add({ id, kind: "text", parent, at, text: item.text ?? "", done: final } as TextItem);
      return;
    }
    case "reasoning": {
      const text = [...(item.summary ?? []), ...(final && !(item.summary ?? []).length ? item.content ?? [] : [])].join("\n\n");
      const ex = rt.items.get(id) as ThinkingItem | undefined;
      if (ex) {
        if (text) ex.text = text;
        if (final) {
          ex.done = true;
          ex.endAt = at;
        }
        rt.touch(id);
      } else rt.add({ id, kind: "thinking", parent, at, text, done: final, endAt: final ? at : undefined } as ThinkingItem);
      return;
    }
    case "commandExecution":
      upsertTool(rt, id, "Bash", { command: cleanCommand(item.command), cwd: item.cwd }, at, final, parent, () => ({
        status: item.status === "completed" ? (item.exitCode && item.exitCode !== 0 ? "error" : "done") : item.status === "declined" ? "denied" : item.status === "failed" ? "error" : "running",
        output: item.aggregatedOutput ?? undefined,
        result: { exitCode: item.exitCode, durationMs: item.durationMs },
      }));
      return;
    case "fileChange":
      upsertTool(rt, id, "Patch", { changes: item.changes ?? [] }, at, final, parent, () => ({
        status: item.status === "completed" ? "done" : item.status === "declined" ? "denied" : item.status === "failed" ? "error" : "running",
        result: { changes: item.changes ?? [] },
      }));
      if (final && item.status === "completed")
        for (const c of item.changes ?? []) {
          const { added, removed } = diffCounts(c.diff);
          rt.noteFile(c.path, added, removed, c.kind?.type === "add" ? "create" : c.kind?.type === "delete" ? "delete" : "edit", id);
        }
      return;
    case "mcpToolCall":
      upsertTool(rt, id, `mcp__${item.server}__${item.tool}`, item.arguments ?? {}, at, final, parent, () => ({
        status: item.status === "completed" ? (item.error ? "error" : "done") : item.status === "failed" ? "error" : "running",
        output: item.error?.message ?? (item.result?.content ?? []).map((c: any) => c?.text ?? "").join("\n"),
      }));
      return;
    case "dynamicToolCall":
      upsertTool(rt, id, item.tool ?? "tool", item.arguments ?? {}, at, final, parent, () => ({
        status: final ? (item.success === false ? "error" : "done") : "running",
        output: (item.contentItems ?? []).map((c: any) => c?.text ?? "").join("\n"),
      }));
      return;
    case "webSearch":
      upsertTool(rt, id, "WebSearch", { query: item.query ?? item.action?.query ?? "" }, at, final, parent, () => ({
        status: final ? "done" : "running",
      }));
      return;
    case "collabAgentToolCall": {
      const threads: string[] = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map(String) : [];
      if (item.tool === "spawnAgent" || item.tool === undefined) {
        for (const th of threads) kids(rt).set(th, id);
        const prompt = typeof item.prompt === "string" ? item.prompt : "";
        upsertTool(
          rt,
          id,
          "Agent",
          { description: prompt.trim().split("\n")[0].slice(0, 80) || "Sub-agent", prompt, model: item.model ?? undefined, threads },
          at,
          final,
          parent,
          () => {
            // Spawned is not finished: the agent's own state says when it is.
            const state = threads.map((th) => item.agentsStates?.[th]?.status).find(Boolean);
            const failed = item.status === "failed";
            const mapped = state ? AGENT_STATUS[state] : undefined;
            return { status: failed ? "error" : mapped ?? "running" };
          }
        );
        if (final) {
          // upsertTool stamps the end on completion; a running agent has none yet.
          const t = rt.tool(id);
          if (t && t.status === "running") t.endAt = undefined;
        }
      } else {
        const names = threads.map((th) => rt.tool(kids(rt).get(th) ?? "")?.input?.description).filter(Boolean);
        upsertTool(rt, id, "AgentCollab", { action: COLLAB_VERB[item.tool] ?? item.tool, agents: names, threads, count: threads.length, message: item.prompt ?? undefined }, at, final, parent, () => ({
          status: item.status === "completed" ? "done" : item.status === "failed" ? "error" : item.status === "interrupted" ? "stopped" : "running",
        }));
      }
      noteAgentStates(rt, item, at);
      if (item.tool === "spawnAgent" || item.tool === undefined) releaseHeld(rt, threads);
      return;
    }
    case "imageView":
      upsertTool(rt, id, "Read", { file_path: item.path }, at, final, parent, () => ({ status: final ? "done" : "running" }));
      return;
    case "contextCompaction":
      if (final && !parent) rt.add({ id, kind: "notice", parent: null, at, tone: "info", text: "Context compacted. Older messages were summarised to make room." });
      return;
  }
}

function upsertTool(
  rt: Runtime,
  id: string,
  name: string,
  input: any,
  at: number,
  final: boolean,
  parent: string | null,
  state: () => Partial<ToolItem>
): void {
  let t = rt.tool(id);
  if (!t) {
    t = rt.add({ id, kind: "tool", parent, at, name, input, status: "running", children: [] }) as ToolItem;
    if (!parent) {
      rt.turnTools++;
      rt.meta.activity = activityOf(t);
      rt.emit({ t: "meta" });
    }
  } else t.input = { ...t.input, ...input };
  const next = state();
  if (t.status === "waiting" && next.status === "running") delete next.status;
  Object.assign(t, next);
  if (final) t.endAt = at;
  rt.touch(id);
}

function onServerRequest(rt: Runtime, io: IO, msg: any, at: number): void {
  const p = msg.params ?? {};
  const key = String(msg.id);
  const reply = (decision: string) => io.write({ id: msg.id, result: { decision } });
  if (msg.method === "item/commandExecution/requestApproval" || msg.method === "execCommandApproval") {
    const toolId = p.itemId ? String(p.itemId) : null;
    if (toolId && !rt.tool(toolId)) {
      const owner = ownerOf(rt, p.threadId);
      upsertTool(rt, toolId, "Bash", { command: cleanCommand(p.command) }, at, false, owner || null, () => ({}));
    }
    rt.addApproval(
      { key, kind: "tool", toolId, tool: "Bash", input: { command: cleanCommand(p.command), cwd: p.cwd }, description: p.reason ?? undefined, canAlways: true, at },
      (d) => reply(d.behavior === "allow" ? (d.always ? "acceptForSession" : "accept") : "decline")
    );
  } else if (msg.method === "item/fileChange/requestApproval" || msg.method === "applyPatchApproval") {
    const toolId = p.itemId ? String(p.itemId) : null;
    const t = toolId ? rt.tool(toolId) : null;
    rt.addApproval(
      { key, kind: "tool", toolId, tool: "Patch", input: t?.input ?? {}, description: p.reason ?? undefined, canAlways: true, at },
      (d) => reply(d.behavior === "allow" ? (d.always ? "acceptForSession" : "accept") : "decline")
    );
  } else if (io.live) {
    io.write({ id: msg.id, error: { code: -32601, message: "Not supported by OpenTerm Threads" } });
  }
}

function threadParams(rt: Runtime): Record<string, unknown> {
  const m = rt.meta;
  return { cwd: m.cwd, model: m.model, ...POLICY[m.mode] };
}

export const codex: Adapter = {
  cli: "codex",
  journalSkip: [
    '"method":"item/agentMessage/delta"',
    '"method":"item/reasoning/summaryTextDelta"',
    '"method":"item/reasoning/textDelta"',
    '"method":"item/reasoning/summaryPartAdded"',
    '"method":"item/commandExecution/outputDelta"',
    '"method":"item/fileChange/outputDelta"',
    '"method":"command/exec/outputDelta"',
    '"method":"item/plan/delta"',
  ],

  args() {
    return ["app-server"];
  },

  started(rt, io) {
    const s = st(rt);
    s.threadReady = false;
    s.pending.clear();
    request(rt, io, "initialize", { clientInfo: { name: "openterm", title: "OpenTerm", version: "1" }, capabilities: null }, () => {
      io.write({ method: "initialized" });
      if (!modelsAsked)
        request(rt, io, "model/list", { limit: 60 }, (res) => {
          const list: any[] = (res?.data ?? []).filter((x: any) => !x.hidden);
          if (!list.length) return;
          modelsAsked = true;
          const one = (mo: any): ModelChoice => {
            const eff: any[] = Array.isArray(mo.supportedReasoningEfforts) ? mo.supportedReasoningEfforts : [];
            return {
              id: mo.model ?? mo.id,
              label: mo.displayName ?? mo.model,
              hint: mo.description,
              efforts: eff.map((e) => String(e.reasoningEffort)),
              effortHints: Object.fromEntries(eff.filter((e) => e.description).map((e) => [String(e.reasoningEffort), String(e.description)])),
              defaultEffort: mo.defaultReasoningEffort ?? undefined,
            };
          };
          const def = list.find((x) => x.isDefault) ?? list[0];
          setModelList("codex", [{ ...one(def), id: null, resolved: def.model ?? def.id, label: "Default", hint: `${def.displayName ?? def.model} · your Codex default` }, ...list.map(one)]);
          rt.emit({ t: "meta" });
        });
      const resume = rt.meta.sessionId && rt.meta.resumable;
      request(rt, io, resume ? "thread/resume" : "thread/start", resume ? { threadId: rt.meta.sessionId, ...threadParams(rt) } : threadParams(rt), (res, err) => {
        if (err || !res?.thread?.id) {
          if (resume) {
            // The saved conversation is gone: start fresh in the same folder.
            rt.meta.resumable = false;
            request(rt, io, "thread/start", threadParams(rt), (r2, e2) => afterThread(rt, io, r2, e2));
            return;
          }
          afterThread(rt, io, res, err);
          return;
        }
        afterThread(rt, io, res, err);
      });
    });
  },

  prompt(rt, io, text, images: PromptImage[]) {
    whenReady(rt, () => {
      const input: any[] = images.map((im) => ({ type: "image", url: `data:${im.mediaType};base64,${im.data}` }));
      if (text) input.push({ type: "text", text, text_elements: [] });
      const params: Record<string, unknown> = { threadId: rt.meta.sessionId, input };
      if (rt.meta.model) params.model = rt.meta.model;
      if (rt.meta.effort) params.effort = rt.meta.effort;
      const s = st(rt);
      if (s.policyDirty) {
        // Shared server: applies to this and later turns, the pane's too.
        const p = POLICY[rt.meta.mode];
        params.approvalPolicy = p.approvalPolicy;
        params.sandboxPolicy = sandboxPolicy(p.sandbox);
        s.policyDirty = false;
        s.syncedMode = rt.meta.mode;
      }
      request(rt, io, "turn/start", params, (_r, err) => {
        if (err) io.endTurn({ ms: 0, tokensIn: 0, tokensOut: 0, cost: null, outcome: "error", error: err.message ?? "Codex refused the message" });
      });
    });
  },

  interrupt(rt, io) {
    const s = st(rt);
    if (!s.turnId) return;
    s.interrupting = true;
    request(rt, io, "turn/interrupt", { threadId: rt.meta.sessionId, turnId: s.turnId });
  },

  setMode(rt) {
    // On the shared server a restart wouldn't help (a conversation a pane
    // has open ignores resume settings); the next turn carries the mode.
    if (rt.a.ws) {
      st(rt).policyDirty = true;
      return "live";
    }
    return "restart";
  },

  // Model and effort ride along with every turn/start.
  setModel(_rt, _io, model) {
    return model ? "live" : "restart";
  },

  setEffort(_rt, _io, effort) {
    return effort ? "live" : "restart";
  },

  ingest(rt, io, msg, at) {
    const s = st(rt);
    // Responses to our requests.
    if (msg.id !== undefined && !msg.method) {
      if (msg.result?.thread && typeof msg.result.model === "string") rt.liveModel = msg.result.model;
      const done = s.pending.get(msg.id);
      s.pending.delete(msg.id);
      done?.(msg.result, msg.error);
      return;
    }
    // Requests from the server (approvals).
    if (msg.id !== undefined && msg.method) {
      onServerRequest(rt, io, msg, at);
      return;
    }
    const p = msg.params ?? {};
    // A sub-agent's own thread: its items go under its card; its turns,
    // usage and plan are its own business, not the conversation's.
    const owner = msg.method === "thread/started" ? null : ownerOf(rt, p.threadId);
    if (owner !== null) {
      if (owner === false) {
        // Its spawn call hasn't named it yet: hold on until it does.
        const held: Map<string, any[]> = (rt.a.codexHeld ??= new Map());
        const list = held.get(p.threadId) ?? [];
        if (list.length < 2000) list.push({ msg, at });
        held.set(p.threadId, list);
        return;
      }
      switch (msg.method) {
        case "item/started":
        case "item/completed":
          if (p.item && p.item.type !== "userMessage") mapItem(rt, p.item, at, msg.method === "item/completed", owner);
          return;
        case "item/agentMessage/delta":
        case "item/reasoning/summaryTextDelta":
        case "item/reasoning/textDelta": {
          const think = msg.method !== "item/agentMessage/delta";
          const itemId = String(p.itemId);
          let it = rt.items.get(itemId) as TextItem | ThinkingItem | undefined;
          if (!it) it = rt.add({ id: itemId, kind: think ? "thinking" : "text", parent: owner, at, text: "", done: false } as TextItem) as TextItem;
          it.text += p.delta ?? "";
          rt.touch(it.id);
          return;
        }
        case "item/commandExecution/outputDelta": {
          const t = rt.tool(String(p.itemId));
          if (t) {
            t.output = ((t.output ?? "") + (p.delta ?? "")).slice(-20000);
            rt.touch(t.id);
          }
          return;
        }
        case "turn/completed": {
          const t = rt.tool(owner);
          const status = p.turn?.status;
          if (t && (t.status === "running" || t.status === "streaming")) {
            t.status = status === "failed" ? "error" : status === "interrupted" ? "stopped" : "done";
            t.endAt = at;
            rt.touch(t.id);
          }
          return;
        }
      }
      return;
    }
    switch (msg.method) {
      case "thread/started":
        if (p.thread?.id && !rt.meta.sessionId) rt.meta.sessionId = p.thread.id;
        return;
      case "turn/started":
        s.turnId = p.turn?.id ?? null;
        s.turnUsageIn = 0;
        s.turnUsageOut = 0;
        // Not ours: a terminal pane on the shared server started it (we
        // always begin our own turns before asking for them).
        s.external = !rt.busy;
        if (s.external) io.externalTurn(at);
        return;
      case "item/started":
        if (p.item?.type !== "userMessage") mapItem(rt, p.item, at, false);
        else if (s.external) addExternalPrompt(rt, p.item, at);
        return;
      case "item/completed":
        if (p.item?.type !== "userMessage") mapItem(rt, p.item, at, true);
        else if (s.external) addExternalPrompt(rt, p.item, at);
        rt.meta.resumable = true;
        return;
      case "serverRequest/resolved":
        // Every client of the shared server is asked; the first answer wins
        // (here or in the pane) and the others are told to drop theirs.
        if (p.requestId !== undefined) rt.dropApproval(String(p.requestId));
        return;
      case "item/agentMessage/delta":
      case "item/plan/delta": {
        let it = rt.items.get(String(p.itemId)) as TextItem | undefined;
        if (!it) it = rt.add({ id: String(p.itemId), kind: "text", parent: null, at, text: "", done: false } as TextItem) as TextItem;
        it.text += p.delta ?? "";
        rt.touch(it.id);
        return;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        let it = rt.items.get(String(p.itemId)) as ThinkingItem | undefined;
        if (!it) it = rt.add({ id: String(p.itemId), kind: "thinking", parent: null, at, text: "", done: false } as ThinkingItem) as ThinkingItem;
        it.text += p.delta ?? "";
        rt.touch(it.id);
        return;
      }
      case "item/commandExecution/outputDelta": {
        const t = rt.tool(String(p.itemId));
        if (t) {
          t.output = ((t.output ?? "") + (p.delta ?? "")).slice(-20000);
          rt.touch(t.id);
        }
        return;
      }
      case "turn/plan/updated":
        rt.todos = (p.plan ?? []).map((x: any) => ({
          text: String(x.step ?? ""),
          status: x.status === "completed" ? "completed" : x.status === "inProgress" ? "in_progress" : "pending",
        }));
        rt.emit({ t: "todos" });
        return;
      case "thread/tokenUsage/updated": {
        const u = p.tokenUsage ?? {};
        if (u.modelContextWindow) rt.context.window = u.modelContextWindow;
        const last = u.last ?? {};
        rt.context.used = (last.inputTokens ?? 0) + (last.outputTokens ?? 0);
        const total = u.total ?? {};
        s.turnUsageIn = (total.inputTokens ?? 0) - s.totalIn;
        s.turnUsageOut = (total.outputTokens ?? 0) - s.totalOut;
        rt.emit({ t: "usage" });
        return;
      }
      case "account/rateLimits/updated": {
        const r = p.rateLimits ?? {};
        const win = (w: any, fallback: string) =>
          w
            ? {
                label: w.windowDurationMins ? (w.windowDurationMins >= 1440 ? "Weekly" : `${Math.round(w.windowDurationMins / 60)}-hour window`) : fallback,
                used: Math.max(0, Math.min(1, (w.usedPercent ?? 0) / 100)),
                resetsAt: w.resetsAt ? w.resetsAt * 1000 : null,
              }
            : null;
        rt.rate = [win(r.primary, "Primary"), win(r.secondary, "Secondary")].filter(Boolean) as any;
        rt.emit({ t: "usage" });
        return;
      }
      case "turn/completed": {
        const turn = p.turn ?? {};
        const interrupted = s.interrupting || turn.status === "interrupted";
        // Sub-agents whose finish was never reported can't outlive the turn
        // that waited on them.
        if (turn.status === "completed")
          for (const tid of kids(rt).values()) {
            const t = rt.tool(tid);
            if (t && t.status === "running") {
              t.status = "done";
              t.endAt = at;
              rt.touch(t.id);
            }
          }
        s.interrupting = false;
        s.turnId = null;
        s.external = false;
        s.totalIn += s.turnUsageIn;
        s.totalOut += s.turnUsageOut;
        io.endTurn({
          ms: turn.durationMs ?? Date.now() - rt.turnStart,
          tokensIn: Math.max(0, s.turnUsageIn),
          tokensOut: Math.max(0, s.turnUsageOut),
          cost: null,
          outcome: interrupted ? "interrupted" : turn.status === "failed" ? "error" : "done",
          error: turn.status === "failed" ? turn.error?.message ?? "The turn failed" : undefined,
        });
        return;
      }
      case "error":
        if (!p.willRetry) io.notice("error", p.error?.message ?? "Codex reported an error");
        return;
    }
  },
};

/** The prompt of a turn typed in a terminal pane on the shared server. */
function addExternalPrompt(rt: Runtime, item: any, at: number): void {
  const id = `u_${String(item?.id ?? "")}`;
  if (!item?.id || rt.items.has(id)) return;
  const text = (item.content ?? [])
    .filter((c: any) => c?.type === "text")
    .map((c: any) => String(c.text ?? ""))
    .join("\n");
  const images = (item.content ?? []).filter((c: any) => c?.type === "image" && typeof c.url === "string").map((c: any) => c.url as string);
  rt.add({ id, kind: "user", parent: null, at, text, images, queued: false } as UserItem);
}

function afterThread(rt: Runtime, io: IO, res: any, err: any): void {
  const s = st(rt);
  if (err || !res?.thread?.id) {
    io.notice("error", `Codex couldn't open the conversation: ${err?.message ?? "no thread id"}`);
    io.endTurn({ ms: 0, tokensIn: 0, tokensOut: 0, cost: null, outcome: "error", error: err?.message ?? "Codex couldn't start" });
    return;
  }
  rt.meta.sessionId = res.thread.id;
  if (res.model) rt.liveModel = res.model;
  if (rt.a.ws && io.live && res.approvalPolicy !== undefined) {
    // A conversation a pane already has open on the shared server keeps its
    // settings (resume overrides are ignored then). Show the mode it really
    // runs with, unless the user picked one here since; one we can't name,
    // or the user's pick, goes out with the next turn.
    const live = modeOf(res.approvalPolicy, res.sandbox);
    const want = POLICY[rt.meta.mode];
    const same = want.approvalPolicy === res.approvalPolicy && want.sandbox === SANDBOX_MODE[res.sandbox?.type ?? ""];
    if (!same) {
      if (live && (s.syncedMode === undefined || s.syncedMode === rt.meta.mode)) rt.meta.mode = live;
      else s.policyDirty = true;
    }
    s.syncedMode = rt.meta.mode;
  }
  rt.emit({ t: "meta" });
  s.threadReady = true;
  const queued = s.outbox.splice(0);
  for (const fn of queued) fn();
}
