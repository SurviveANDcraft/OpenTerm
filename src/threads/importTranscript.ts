/** Turns an agent CLI's own transcript (what a terminal pane wrote) into a
 *  thread journal, so a conversation moved from a pane into Threads shows its
 *  whole history and replays through the same adapters as a live thread.
 *
 *  Claude Code transcripts are already shaped like stream-json output, so
 *  assistant and tool-result lines pass through. Codex rollouts are mapped
 *  onto the app-server notifications the Codex adapter reads. */
import type { Harness } from "./model";

export interface ImportedJournal {
  journal: string;
  /** First real prompt, for the thread's title. */
  firstPrompt: string | null;
  prompts: number;
  lastAt: number | null;
  /** The last turn is still being answered in the terminal: left open. */
  pending: boolean;
}

function parseLines(raw: string): any[] {
  const out: any[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* a half-written last line */
    }
  }
  return out;
}

/** What a prompt can be titled by: no slash commands, no markup tags. */
function titleText(text: string): string | null {
  const t = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return t && !t.startsWith("/") ? t : null;
}

let seq = 0;
const rid = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;

export function importTranscript(harness: Harness, raw: string): ImportedJournal {
  return harness === "codex" ? fromCodex(raw) : fromClaude(raw);
}

// ------------------------------------------------------------ Claude Code

/** Slash-command echoes and caveats Claude Code stores as user lines. */
function claudePromptText(content: any): { text: string; images: number } | null {
  let text = "";
  let images = 0;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    if (content.some((b) => b?.type === "tool_result")) return null;
    for (const b of content) {
      if (b?.type === "text") text += (text ? "\n\n" : "") + (b.text ?? "");
      else if (b?.type === "image") images++;
    }
  } else return null;
  if (/<local-command-(stdout|stderr|caveat)>/.test(text)) return { text: "", images: 0 };
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    text = `${cmd[1].trim()}${args ? ` ${args}` : ""}`;
  }
  return { text: text.trim(), images };
}

/** One journal record converted from a transcript line. */
export interface JournalRecord {
  t: number;
  o?: any;
  u?: any;
}

/** Converts a Claude Code transcript into journal records one line at a
 *  time, so a whole file and the lines a running pane appends to it later go
 *  through the same code. */
export class ClaudeTranscriptReader {
  at = 0;
  /** A turn has started and not ended yet. */
  open = false;
  start = 0;
  tokensOut = 0;
  tokensIn = 0;
  firstPrompt: string | null = null;
  prompts = 0;
  /** stop_reason of the last assistant line. */
  lastStop: string | null = null;
  /** The last assistant line carried a tool call (results still to come). */
  lastTool = false;

  /** The records one transcript record turns into (often none). */
  feed(r: any): JournalRecord[] {
    const out: JournalRecord[] = [];
    if (!r || r.isSidechain || r.isMeta || r.isCompactSummary) return out;
    const ts = Date.parse(r.timestamp);
    if (ts) this.at = ts;
    const push = (rec: object) => out.push({ t: this.at, ...rec });
    if (r.type === "user") {
      const p = claudePromptText(r.message?.content);
      if (p === null) {
        push({ o: { type: "user", message: r.message, tool_use_result: r.toolUseResult, parent_tool_use_id: null } });
        this.lastTool = false;
        return out;
      }
      if (/^\[Request interrupted/.test(p.text)) {
        out.push(...this.close(true));
        return out;
      }
      if (!p.text && !p.images) return out;
      out.push(...this.close());
      this.open = true;
      this.start = this.at;
      this.tokensOut = 0;
      this.tokensIn = 0;
      this.lastStop = null;
      this.lastTool = false;
      this.prompts++;
      this.firstPrompt ??= titleText(p.text);
      push({ u: { type: "prompt", id: rid("u"), text: p.text, images: p.images } });
    } else if (r.type === "assistant" && r.message) {
      this.lastStop = r.message.stop_reason ?? null;
      this.lastTool = (r.message.content ?? []).some((b: any) => b?.type === "tool_use" || b?.type === "server_tool_use");
      const u = r.message.usage;
      if (u) {
        this.tokensOut += u.output_tokens ?? 0;
        this.tokensIn = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      }
      push({ o: { type: "assistant", message: r.message, parent_tool_use_id: null } });
    } else if (r.type === "system" && r.subtype === "compact_boundary") {
      push({ o: { type: "system", subtype: "compact_boundary" } });
    } else if (r.type === "system" && (r.subtype === "turn_duration" || r.subtype === "stop_hook_summary")) {
      // Claude Code marks the end of every turn.
      out.push(...this.close(false, typeof r.durationMs === "number" ? r.durationMs : undefined));
    }
    return out;
  }

  /** Ends the open turn (if any) with a result record. */
  close(interrupted = false, ms?: number): JournalRecord[] {
    if (!this.open) return [];
    this.open = false;
    return [
      {
        t: this.at,
        o: {
          type: "result",
          subtype: interrupted ? "error_during_execution" : "success",
          is_error: false,
          duration_ms: ms ?? Math.max(0, this.at - this.start),
          usage: { input_tokens: this.tokensIn, output_tokens: this.tokensOut },
        },
      },
    ];
  }

  /** The open turn ended on a final answer: nothing more is coming for it. */
  get answered(): boolean {
    return this.open && this.lastStop === "end_turn" && !this.lastTool;
  }
}

export function journalLine(rec: JournalRecord): string {
  return JSON.stringify(rec);
}

function fromClaude(raw: string): ImportedJournal {
  const rd = new ClaudeTranscriptReader();
  const out: string[] = [];
  for (const r of parseLines(raw)) for (const rec of rd.feed(r)) out.push(journalLine(rec));
  // An open last turn that didn't end on a final answer is still running.
  const pending = rd.open && rd.lastStop !== "end_turn";
  if (!pending) for (const rec of rd.close()) out.push(journalLine(rec));
  return { journal: out.length ? out.join("\n") + "\n" : "", firstPrompt: rd.firstPrompt, prompts: rd.prompts, lastAt: rd.at || null, pending };
}

/** Parses whole JSONL lines (skipping any that don't parse). */
export function transcriptRecords(raw: string): any[] {
  return parseLines(raw);
}

// ------------------------------------------------------------ Codex

const SHELL_TOOLS = new Set(["shell", "shell_command", "exec_command", "local_shell", "container.exec"]);

function codexCommand(args: any): { command: string; cwd?: string } {
  const c = args?.command ?? args?.cmd ?? "";
  let command = Array.isArray(c) ? c.join(" ") : String(c);
  // ["bash", "-lc", "<script>"] / ["powershell", "-Command", "<script>"]
  if (Array.isArray(c) && c.length === 3 && /^-(lc|c|Command)$/i.test(c[1])) command = String(c[2]);
  return { command, cwd: args?.workdir ?? args?.cwd };
}

function codexOutput(raw: any): { text: string; exitCode: number | null } {
  let text = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
  let exitCode: number | null = null;
  try {
    const j = JSON.parse(text);
    if (j && typeof j === "object" && "output" in j) {
      text = String(j.output ?? "");
      exitCode = typeof j.metadata?.exit_code === "number" ? j.metadata.exit_code : null;
      return { text, exitCode };
    }
  } catch {
    /* plain text */
  }
  const code = /Exit code: (-?\d+)/.exec(text);
  if (code) exitCode = Number(code[1]);
  const body = /\nOutput:\n([\s\S]*)$/.exec(text);
  if (body) text = body[1];
  return { text, exitCode };
}

function patchChanges(patch: string): { path: string; kind: { type: string }; diff: string }[] {
  const changes: { path: string; kind: { type: string }; diff: string }[] = [];
  let cur: (typeof changes)[number] | null = null;
  for (const line of patch.split("\n")) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (m) {
      cur = { path: m[2].trim(), kind: { type: m[1].toLowerCase() }, diff: "" };
      changes.push(cur);
    } else if (/^\*\*\* (Begin|End) Patch/.test(line) || line.startsWith("*** Move to:")) continue;
    else if (cur) cur.diff += line + "\n";
  }
  return changes;
}

function fromCodex(raw: string): ImportedJournal {
  const out: string[] = [];
  let at = 0;
  let open = false;
  let start = 0;
  let firstPrompt: string | null = null;
  let prompts = 0;
  const calls = new Map<string, { name: string; args: any }>();
  const push = (rec: object) => out.push(JSON.stringify({ t: at, ...rec }));
  const note = (method: string, params: object) => push({ o: { method, params } });
  const item = (it: object, done = true) => note(done ? "item/completed" : "item/started", { item: it });
  const close = (status: "completed" | "interrupted" = "completed") => {
    if (!open) return;
    for (const [id, c] of calls) finishCall(id, c, "", null);
    calls.clear();
    open = false;
    note("turn/completed", { turn: { status, durationMs: Math.max(0, at - start) } });
  };
  const finishCall = (id: string, c: { name: string; args: any }, output: string, exitCode: number | null) => {
    if (SHELL_TOOLS.has(c.name)) {
      const { command, cwd } = codexCommand(c.args);
      item({ type: "commandExecution", id, command, cwd, status: "completed", aggregatedOutput: output, exitCode: exitCode ?? 0 });
    } else
      item({ type: "dynamicToolCall", id, tool: c.name, arguments: c.args ?? {}, success: exitCode === null || exitCode === 0, contentItems: output ? [{ text: output }] : [] });
  };

  const prompt = (text: string, images: number) => {
    close();
    open = true;
    start = at;
    prompts++;
    firstPrompt ??= titleText(text);
    push({ u: { type: "prompt", id: rid("u"), text, images } });
    note("turn/started", { turn: { id: rid("turn") } });
  };
  const ms = (d: any) => (d && typeof d.secs === "number" ? Math.round(d.secs * 1000 + (d.nanos ?? 0) / 1e6) : undefined);

  /** Recent Codex logs every finished item as a typed `item_completed`
   *  event: the clean source when present (no harness preamble). */
  const typed = raw.includes('"type":"item_completed"');
  const typedItem = (it: any) => {
    const id = String(it?.id ?? rid("it"));
    const texts = (c: any) => (Array.isArray(c) ? c : []).filter((b: any) => typeof b?.text === "string").map((b: any) => b.text);
    switch (it?.type) {
      case "UserMessage": {
        const text = texts(it.content).join("\n\n").trim();
        const images = (it.content ?? []).filter((b: any) => /image/i.test(String(b?.type))).length;
        if (text || images) prompt(text, images);
        break;
      }
      case "AgentMessage": {
        const text = texts(it.content).join("\n\n");
        if (text.trim()) item({ type: "agentMessage", id, text });
        break;
      }
      case "Reasoning": {
        const summary = (it.summary_text ?? []).map(String).filter(Boolean);
        if (summary.length) item({ type: "reasoning", id, summary });
        break;
      }
      case "CommandExecution": {
        const { command } = codexCommand({ command: it.command });
        const cwd = typeof it.cwd === "string" ? decodeURI(it.cwd.replace(/^file:\/\/\//, "")).replace(/\//g, "\\") : undefined;
        const status = it.status === "declined" ? "declined" : it.status === "failed" ? "failed" : "completed";
        item({ type: "commandExecution", id, command, cwd, status, aggregatedOutput: it.aggregated_output ?? it.formatted_output ?? "", exitCode: it.exit_code ?? 0, durationMs: ms(it.duration) });
        break;
      }
      case "FileChange": {
        const changes = Object.entries<any>(it.changes ?? {}).map(([path, c]) => ({
          path,
          kind: { type: String(c?.type ?? "update") },
          diff:
            c?.unified_diff ??
            String(c?.content ?? "")
              .split("\n")
              .map((l) => (c?.type === "delete" ? "-" : "+") + l)
              .join("\n"),
        }));
        item({ type: "fileChange", id, status: it.status === "failed" ? "failed" : it.status === "declined" ? "declined" : "completed", changes });
        break;
      }
      case "McpToolCall":
        item({
          type: "mcpToolCall",
          id,
          server: it.server,
          tool: it.tool,
          arguments: it.arguments ?? {},
          status: it.status === "failed" ? "failed" : "completed",
          result: it.result,
          error: it.status === "failed" ? { message: texts(it.result?.content).join("\n") || "Failed" } : undefined,
        });
        break;
      case "WebSearch":
        item({ type: "webSearch", id, query: it.query ?? it.action?.query ?? "" });
        break;
    }
  };

  for (const r of parseLines(raw)) {
    const ts = Date.parse(r.timestamp);
    if (ts) at = ts;
    const p = r.payload ?? {};
    if (typed && r.type === "response_item") continue;
    if (typed && r.type === "event_msg" && (p.type === "user_message" || p.type === "agent_message")) continue;
    if (r.type === "event_msg") {
      switch (p.type) {
        case "item_completed":
          typedItem(p.item);
          break;
        case "user_message": {
          const text = String(p.message ?? "").trim();
          const images = Array.isArray(p.images) ? p.images.length : 0;
          if (text || images) prompt(text, images);
          break;
        }
        case "agent_message":
          if (p.message) item({ type: "agentMessage", id: rid("msg"), text: String(p.message) });
          break;
        case "token_count": {
          const i = p.info;
          if (!i) break;
          const t = i.total_token_usage ?? {};
          const l = i.last_token_usage ?? {};
          note("thread/tokenUsage/updated", {
            tokenUsage: {
              total: { inputTokens: t.input_tokens ?? 0, outputTokens: t.output_tokens ?? 0 },
              last: { inputTokens: l.input_tokens ?? 0, outputTokens: l.output_tokens ?? 0 },
              modelContextWindow: i.model_context_window,
            },
          });
          break;
        }
        case "task_complete":
        case "turn_complete":
          close();
          break;
        case "turn_aborted":
          close("interrupted");
          break;
        case "context_compacted":
          item({ type: "contextCompaction", id: rid("cc") });
          break;
      }
    } else if (r.type === "response_item") {
      switch (p.type) {
        case "reasoning": {
          const summary = (p.summary ?? []).map((s: any) => String(s?.text ?? "")).filter(Boolean);
          if (summary.length) item({ type: "reasoning", id: rid("rs"), summary });
          break;
        }
        case "function_call":
        case "custom_tool_call":
        case "local_shell_call": {
          const id = String(p.call_id ?? p.id ?? rid("call"));
          const name = p.type === "local_shell_call" ? "local_shell" : String(p.name ?? "tool");
          if (name === "update_plan") break;
          let args: any = p.type === "local_shell_call" ? p.action : p.arguments ?? p.input;
          if (typeof args === "string" && p.type === "function_call") {
            try {
              args = JSON.parse(args);
            } catch {
              /* keep the string */
            }
          }
          if (name === "apply_patch") {
            const patch = typeof args === "string" ? args : String(args?.input ?? args?.patch ?? "");
            item({ type: "fileChange", id, status: "completed", changes: patchChanges(patch) });
            break;
          }
          calls.set(id, { name, args });
          if (SHELL_TOOLS.has(name)) item({ type: "commandExecution", id, ...codexCommand(args), status: "inProgress" }, false);
          break;
        }
        case "function_call_output":
        case "custom_tool_call_output": {
          const id = String(p.call_id ?? "");
          const c = calls.get(id);
          if (!c) break;
          calls.delete(id);
          const o = codexOutput(p.output);
          finishCall(id, c, o.text, o.exitCode);
          break;
        }
        case "web_search_call":
          item({ type: "webSearch", id: String(p.id ?? rid("ws")), query: p.action?.query ?? "" });
          break;
      }
    }
  }
  // No task_complete yet: Codex is still on it in the terminal.
  const pending = open;
  return { journal: out.length ? out.join("\n") + "\n" : "", firstPrompt, prompts, lastAt: at || null, pending };
}
