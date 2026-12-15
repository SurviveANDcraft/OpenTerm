/** Sub-agents of a thread: the Agent/Task calls of the main agent (Claude
 *  Code) and the agents Codex spawns, read the same way for the sidebar's
 *  tree and the sub-agent view. Talking to one goes through the main agent,
 *  which passes the message on with its own tool (Claude's SendMessage,
 *  Codex's send_input); those calls count as the sub-agent's later turns. */
import type { AgentSummary, ToolItem, ToolStatus } from "./model";
import type { Runtime } from "./runtime";
import { activityOf, isAgentTool } from "./tools";

/** How many a thread remembers in its index entry (the newest win). */
const KEEP = 40;

export function isLiveStatus(s: ToolStatus): boolean {
  return s === "running" || s === "streaming" || s === "waiting";
}

export function agentName(t: Pick<ToolItem, "input">): string {
  const i = t.input ?? {};
  const d = typeof i.description === "string" ? i.description.trim() : "";
  if (d) return d;
  const p = typeof i.prompt === "string" ? i.prompt.trim().split("\n")[0] : "";
  return p ? (p.length > 60 ? p.slice(0, 59) + "…" : p) : "Sub-agent";
}

/** Its name as shown: the user's, else the one it was started with. */
export function displayName(rt: Runtime, t: ToolItem): string {
  return rt.meta.agentNames?.[t.id] || agentName(t);
}

export function agentType(t: Pick<ToolItem, "input">): string | undefined {
  const ty = t.input?.subagent_type;
  return typeof ty === "string" && ty && ty !== "general-purpose" ? ty : undefined;
}

/** Claude Code's id for it (what SendMessage addresses). */
export function agentIdOf(t: ToolItem): string | null {
  const r = t.result ?? {};
  if (typeof r.agentId === "string" && r.agentId) return r.agentId;
  const m = /agentId:\s*([\w-]+)/.exec(String(t.output ?? ""));
  return m ? m[1] : null;
}

/** Later messages to it: the main agent's SendMessage / send_input calls. */
export function continuations(rt: Runtime, t: ToolItem): ToolItem[] {
  const out: ToolItem[] = [];
  const aid = agentIdOf(t);
  const names = [t.input?.name, aid].filter((x): x is string => typeof x === "string" && !!x);
  const threads: string[] = Array.isArray(t.input?.threads) ? t.input.threads : [];
  const start = rt.order.indexOf(t.id);
  for (let i = start + 1; i < rt.order.length; i++) {
    const it = rt.items.get(rt.order[i]);
    if (it?.kind !== "tool") continue;
    if (it.name === "SendMessage" && names.includes(String(it.input?.to ?? ""))) out.push(it);
    else if (it.name === "AgentCollab" && it.input?.action === "message" && (it.input?.threads ?? []).some((x: string) => threads.includes(x)))
      out.push(it);
  }
  return out;
}

/** Working, done…, counting the messages sent to it since. */
export function agentStatus(rt: Runtime, t: ToolItem): ToolStatus {
  const later = continuations(rt, t);
  const live = later.find((c) => isLiveStatus(c.status));
  if (live) return live.status === "waiting" ? "waiting" : "running";
  return t.status;
}

/** Steps it has taken (its own tool calls). */
export function agentSteps(rt: Runtime, t: ToolItem): number {
  let n = 0;
  for (const c of [t, ...continuations(rt, t)]) {
    let k = 0;
    for (const id of c.children) if (rt.items.get(id)?.kind === "tool") k++;
    n += c === t ? Math.max(k, Number(t.result?.toolUses ?? 0) || 0) : k;
  }
  return n;
}

function nowOf(rt: Runtime, t: ToolItem): string | undefined {
  if (!isLiveStatus(t.status)) return undefined;
  if (t.status === "waiting") return "Needs your approval";
  for (let i = t.children.length - 1; i >= 0; i--) {
    const c = rt.items.get(t.children[i]);
    if (c?.kind === "tool") {
      if (c.status === "waiting") return "Needs your approval";
      return activityOf(c);
    }
    if (c?.kind === "thinking" && !c.done) return "Thinking";
    if (c?.kind === "text" && c.text.trim() && !c.done) return "Writing";
  }
  const p = t.result?.progress;
  return typeof p === "string" && p ? p : "Working";
}

/** One line on what a running sub-agent is doing. */
export function agentNow(rt: Runtime, t: ToolItem): string | undefined {
  const later = continuations(rt, t).filter((c) => isLiveStatus(c.status));
  return nowOf(rt, later[later.length - 1] ?? t);
}

/** When it last did something. */
export function agentLast(rt: Runtime, t: ToolItem): number {
  const later = continuations(rt, t);
  const last = later[later.length - 1] ?? t;
  return last.endAt ?? last.at;
}

export function agentTools(rt: Runtime): ToolItem[] {
  const out: ToolItem[] = [];
  for (const id of rt.order) {
    const it = rt.items.get(id);
    if (it?.kind === "tool" && isAgentTool(it.name)) out.push(it);
  }
  return out;
}

export function summarise(rt: Runtime): AgentSummary[] {
  const hidden = new Set(rt.meta.agentHidden ?? []);
  return agentTools(rt)
    .filter((t) => !hidden.has(t.id))
    .slice(-KEEP)
    .map((t) => {
      const s: AgentSummary = { id: t.id, name: displayName(rt, t), status: agentStatus(rt, t), at: t.at, steps: agentSteps(rt, t) };
      const ty = agentType(t);
      if (ty) s.type = ty;
      if (!isLiveStatus(s.status)) s.endAt = agentLast(rt, t);
      const now = agentNow(rt, t);
      if (now) s.now = now;
      return s;
    });
}

/** What the main agent is told so it passes a message on. */
export function relayInstruction(rt: Runtime, t: ToolItem): string {
  const name = displayName(rt, t);
  if (rt.meta.harness === "codex") {
    const thread = (t.input?.threads ?? [])[0];
    return `\n\n(This message is for your sub-agent "${agentName(t)}"${thread ? `, agent id ${thread}` : ""}. Send it to that sub-agent as written with send_input, wait for it to answer, then tell me in a line or two what it replied. Don't do the work yourself.)`;
  }
  const aid = agentIdOf(t);
  const to = t.input?.name || aid;
  return `\n\n(This message is for your sub-agent "${name}"${to ? `; address it as "${to}"` : ""}. Pass it on as written with SendMessage, then tell me in a line or two what it replied. Don't do the work yourself.)`;
}

/** Reads a stored list defensively (older or hand-edited index files). */
export function normaliseAgents(v: unknown): AgentSummary[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: AgentSummary[] = [];
  for (const a of v) {
    if (!a || typeof a.id !== "string") continue;
    // Nothing is still running after a restart: what was is now stopped.
    const status: ToolStatus = typeof a.status === "string" ? a.status : "done";
    out.push({
      id: a.id,
      name: typeof a.name === "string" ? a.name : "Sub-agent",
      type: typeof a.type === "string" ? a.type : undefined,
      status: isLiveStatus(status) ? "stopped" : status,
      at: Number(a.at) || 0,
      endAt: Number(a.endAt) || undefined,
      steps: Number(a.steps) || 0,
    });
  }
  return out.length ? out : undefined;
}
