/** The left sidebar in Threads mode: threads grouped by project folder.
 *  Rows are one quiet line (title, then status or age on the right); a
 *  thread that is working or waiting gets a second line saying what it's
 *  doing. A thread's sub-agents hang under it as a tree that folds away;
 *  each opens in its own view. */
import { engine, type Runtime } from "./engine";
import { ic } from "./icons";
import { folderKey, folderLabel } from "../folderLaunch";
import type { AgentSummary } from "./model";
import { isLiveStatus } from "./subagents";
import { morphInner } from "./morph";

export interface ThreadsSidebarHandlers {
  /** `agent` opens one of the thread's sub-agents instead of the thread. */
  onSelect(id: string, focusItem?: string, agent?: string): void;
  onAgentRename(id: string, agent: string): void;
  onAgentClose(id: string, agent: string): void;
  onNew(cwd?: string): void;
  onMenu(id: string, anchor: HTMLElement): void;
  /** Header menu of a folder group (a session's folder, or only threads'). */
  onGroupMenu(group: GroupInfo, anchor: HTMLElement): void;
  newChord(): string;
  /** The Sessions list, so each session's folder shows here as a group. */
  sessions(): { id: string; name: string; cwd: string | null }[];
  /** Folder of the session selected in Sessions, marked in the list. */
  currentCwd(): string | null;
}

export interface GroupInfo {
  key: string;
  cwd: string;
  label: string;
  sessionId: string | null;
  threads: number;
  hidden: boolean;
}

type Status = "running" | "waiting" | "error" | "unread" | "idle";

export function statusOf(rt: Runtime): Status {
  if (rt.approvals.length) return "waiting";
  if (rt.busy || rt.run === "starting") return "running";
  if (rt.meta.lastOutcome === "error") return "error";
  if (rt.meta.unread) return "unread";
  return "idle";
}

export function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 45) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d`;
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const COLLAPSE_KEY = "openterm.threads.collapsed";
/** Thread id -> its sub-agent tree is open (true) or folded (false), where
 *  the user chose; otherwise it opens while sub-agents run. */
const TREE_KEY = "openterm.threads.agentTree";
/** Sub-agents a tree lists before "N earlier". */
const TREE_SHOW = 5;
const HIDDEN_KEY = "openterm.threads.hiddenSessions";

function loadCollapsed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "[]"));
  } catch {
    return new Set();
  }
}

function loadSet(key: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) ?? "[]"));
  } catch {
    return new Set();
  }
}

function saveSet(key: string, set: Set<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...set]));
  } catch {
    /* per-viewer convenience only */
  }
}

function loadTree(): Map<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(TREE_KEY) ?? "{}");
    return new Map(Object.entries(v).filter(([, b]) => typeof b === "boolean") as [string, boolean][]);
  } catch {
    return new Map();
  }
}

function agentsOf(rt: Runtime): AgentSummary[] {
  return rt.meta.agents ?? [];
}

type AgentTone = "run" | "wait" | "done" | "err" | "stop";

function toneOf(a: AgentSummary): AgentTone {
  if (a.status === "waiting") return "wait";
  if (isLiveStatus(a.status)) return "run";
  if (a.status === "error") return "err";
  if (a.status === "stopped" || a.status === "denied") return "stop";
  return "done";
}

const SEARCH_ICON = ic("search", 14);

export function createThreadsSidebar(h: ThreadsSidebarHandlers) {
  const el = document.createElement("div");
  el.className = "ts";
  el.innerHTML = `
    <div class="sidebar-add-row ts-top">
      <button class="new-session ts-new" type="button"><span>New thread</span><kbd></kbd></button>
      <button class="add-pane-btn ts-search-btn" type="button" title="Search threads">${SEARCH_ICON}</button>
    </div>
    <label class="ts-search" hidden>${SEARCH_ICON}<input type="text" placeholder="Search threads" spellcheck="false" /></label>
    <div class="ts-list" role="tree"></div>`;
  const list = el.querySelector<HTMLElement>(".ts-list")!;
  const searchBox = el.querySelector<HTMLElement>(".ts-search")!;
  const search = searchBox.querySelector<HTMLInputElement>("input")!;
  const newBtn = el.querySelector<HTMLButtonElement>(".ts-new")!;
  newBtn.addEventListener("click", () => h.onNew());

  let activeId: string | null = null;
  let query = "";
  let showArchived = false;
  let lastHtml = "";
  const collapsed = loadCollapsed();
  /** Folder keys of sessions the user hid from this list. */
  const hidden = loadSet(HIDDEN_KEY);
  let showHidden = false;
  let groupInfo = new Map<string, GroupInfo>();
  /** The sub-agent on screen (with `activeId` its thread). */
  let activeAgent: string | null = null;
  const tree = loadTree();
  /** Trees showing all their sub-agents, not just the latest few. */
  const treeAll = new Set<string>();

  function treeOpen(rt: Runtime, agents: AgentSummary[]): boolean {
    if (query && agents.some((a) => a.name.toLowerCase().includes(query))) return true;
    if (rt.meta.id === activeId && activeAgent) return true;
    const chosen = tree.get(rt.meta.id);
    if (chosen !== undefined) return chosen;
    return agents.some((a) => isLiveStatus(a.status));
  }

  function setTree(id: string, open: boolean): void {
    tree.set(id, open);
    // Only the choices that still matter are kept.
    const alive = new Set(engine.list().map((r) => r.meta.id));
    for (const k of tree.keys()) if (!alive.has(k)) tree.delete(k);
    try {
      localStorage.setItem(TREE_KEY, JSON.stringify(Object.fromEntries(tree)));
    } catch {
      /* per-viewer convenience only */
    }
  }

  function openSearch(on: boolean): void {
    searchBox.hidden = !on;
    searchBtn.classList.toggle("is-on", on);
    if (on) {
      search.focus();
      search.select();
    } else {
      search.value = "";
      query = "";
      render();
    }
  }
  const searchBtn = el.querySelector<HTMLElement>(".ts-search-btn")!;
  // Keep focus in the field on press, so its blur can't close it a moment
  // before the click toggles it back open.
  searchBtn.addEventListener("pointerdown", (e) => {
    if (!searchBox.hidden) e.preventDefault();
  });
  searchBtn.addEventListener("click", () => openSearch(searchBox.hidden));
  search.addEventListener("input", () => {
    query = search.value.trim().toLowerCase();
    render();
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      openSearch(false);
    }
  });
  search.addEventListener("blur", () => {
    if (!search.value) openSearch(false);
  });

  list.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const more = t.closest<HTMLElement>("[data-more]");
    if (more) {
      e.stopPropagation();
      h.onMenu(more.dataset.more!, more);
      return;
    }
    const kidsBtn = t.closest<HTMLElement>("[data-kids]");
    if (kidsBtn) {
      e.stopPropagation();
      const id = kidsBtn.dataset.kids!;
      const rt = engine.get(id);
      if (rt) {
        const open = !treeOpen(rt, agentsOf(rt));
        // Folding the tree of the sub-agent on screen goes back to its thread.
        if (!open && id === activeId && activeAgent) h.onSelect(id);
        setTree(id, open);
        render();
      }
      return;
    }
    const earlier = t.closest<HTMLElement>("[data-kids-more]");
    if (earlier) {
      e.stopPropagation();
      const id = earlier.dataset.kidsMore!;
      if (treeAll.has(id)) treeAll.delete(id);
      else treeAll.add(id);
      render();
      return;
    }
    const ren = t.closest<HTMLElement>("[data-agent-rename]");
    if (ren) {
      e.stopPropagation();
      h.onAgentRename(ren.dataset.thread!, ren.dataset.agentRename!);
      return;
    }
    const shut = t.closest<HTMLElement>("[data-agent-close]");
    if (shut) {
      e.stopPropagation();
      h.onAgentClose(shut.dataset.thread!, shut.dataset.agentClose!);
      return;
    }
    const agent = t.closest<HTMLElement>("[data-agent]");
    if (agent) {
      h.onSelect(agent.dataset.thread!, undefined, agent.dataset.agent!);
      return;
    }
    const gmore = t.closest<HTMLElement>("[data-group-more]");
    if (gmore) {
      e.stopPropagation();
      const g = groupInfo.get(gmore.dataset.groupMore!);
      if (g) h.onGroupMenu(g, gmore);
      return;
    }
    if (t.closest("[data-hidden-toggle]")) {
      showHidden = !showHidden;
      render();
      return;
    }
    const add = t.closest<HTMLElement>("[data-new-in]");
    if (add) {
      e.stopPropagation();
      h.onNew(add.dataset.newIn!);
      return;
    }
    const head = t.closest<HTMLElement>("[data-group]");
    if (head) {
      const k = head.dataset.group!;
      // An empty session group has nothing to fold: start its first thread.
      const g = groupInfo.get(k);
      if (g && !g.threads) {
        if (!g.hidden) h.onNew(g.cwd);
        return;
      }
      if (collapsed.has(k)) collapsed.delete(k);
      else collapsed.add(k);
      saveSet(COLLAPSE_KEY, collapsed);
      render();
      return;
    }
    if (t.closest("[data-archived-toggle]")) {
      showArchived = !showArchived;
      render();
      return;
    }
    const row = t.closest<HTMLElement>("[data-thread]");
    if (row) h.onSelect(row.dataset.thread!);
  });

  // Right-click does what the ⋯ buttons do.
  list.addEventListener("contextmenu", (e) => {
    const t = e.target as HTMLElement;
    const head = t.closest<HTMLElement>("[data-group]");
    const row = t.closest<HTMLElement>(".ts-item[data-thread]:not(.ts-subitem)");
    if (!head && !row) return;
    e.preventDefault();
    e.stopPropagation();
    if (head) {
      const g = groupInfo.get(head.dataset.group!);
      const anchor = head.querySelector<HTMLElement>("[data-group-more]") ?? head;
      if (g) h.onGroupMenu(g, anchor);
    } else if (row) h.onMenu(row.dataset.thread!, row.querySelector<HTMLElement>("[data-more]") ?? row);
  });

  function matches(rt: Runtime): boolean {
    if (!query) return true;
    const names = agentsOf(rt)
      .map((a) => a.name)
      .join(" ");
    return (rt.meta.title + " " + rt.meta.cwd + " " + (rt.meta.activity ?? "") + " " + names).toLowerCase().includes(query);
  }

  function trail(rt: Runtime, st: Status): string {
    switch (st) {
      case "running":
        return `<span class="ts-spin" title="Working"></span>`;
      case "waiting":
        return `<span class="ts-flag wait" title="Needs you"></span>`;
      case "error":
        return `<span class="ts-flag err" title="Failed"></span>`;
      case "unread":
        return `<span class="ts-flag new" title="Finished"></span>`;
      default:
        return `<span class="ts-time">${ago(rt.meta.updatedAt)}</span>`;
    }
  }

  function rowHtml(rt: Runtime): string {
    const m = rt.meta;
    const st = statusOf(rt);
    const live = st === "running" || st === "waiting";
    const sub = live
      ? `<span class="ts-sub">${esc(st === "waiting" ? "Needs your approval" : m.activity || "Working")}</span>`
      : "";
    const agents = agentsOf(rt);
    const open = agents.length > 0 && treeOpen(rt, agents);
    const twist = agents.length
      ? `<span class="ts-twist ${open ? "is-open" : ""}" data-kids="${esc(m.id)}" role="button" aria-expanded="${open}" title="${open ? "Hide" : "Show"} sub-agents">${ic("caretRight", 8)}</span>`
      : "";
    const kids = agents.length ? treeHtml(rt, agents, open) : "";
    return `
      <div class="ts-item ${m.id === activeId && !activeAgent ? "active" : ""} ${agents.length ? "has-kids" : ""} st-${st}" data-key="t:${esc(m.id)}" data-thread="${esc(m.id)}" role="treeitem" ${agents.length ? `aria-expanded="${open}"` : ""} title="${esc(m.title)}">
        ${twist}
        <span class="ts-line">
          ${m.pinned ? `<span class="ts-pin">${ic("pinFill", 10)}</span>` : ""}
          <span class="ts-title ${engine.naming.has(m.id) ? "is-naming" : ""}">${esc(m.title)}</span>
          <span class="ts-trail">${trail(rt, st)}</span>
          <span class="ts-more" data-more="${esc(m.id)}" role="button" title="More">${ic("dots", 14)}</span>
        </span>
        ${sub}
      </div>
      ${kids}`;
  }

  /** A thread's sub-agents, newest last, folded into a grid row that
   *  animates open and shut. */
  function treeHtml(rt: Runtime, agents: AgentSummary[], open: boolean): string {
    const id = rt.meta.id;
    const viewing = id === activeId ? activeAgent : null;
    const all = treeAll.has(id) || (!!viewing && agents.findIndex((a) => a.id === viewing) < agents.length - TREE_SHOW);
    const shown = all ? agents : agents.slice(-TREE_SHOW);
    const hidden = agents.length - shown.length;
    const more =
      agents.length > TREE_SHOW
        ? `<button class="ts-tree-more" data-kids-more="${esc(id)}" data-key="m:${esc(id)}" type="button" tabindex="${open ? 0 : -1}">${hidden ? `${hidden} earlier` : "Show fewer"}</button>`
        : "";
    const rows = shown
      .map((a) => {
        const tone = toneOf(a);
        const isOn = a.id === viewing;
        const st = tone === "run" ? "running" : tone === "wait" ? "waiting" : tone === "err" ? "error" : "idle";
        const trailHtml =
          tone === "run"
            ? `<span class="ts-spin" title="Working"></span>`
            : tone === "wait"
              ? `<span class="ts-flag wait" title="Needs you"></span>`
              : tone === "err"
                ? `<span class="ts-flag err" title="Failed"></span>`
                : `<span class="ts-time">${ago(a.endAt ?? a.at)}</span>`;
        const sub = tone === "run" || tone === "wait" ? `<span class="ts-sub">${esc(tone === "wait" ? "Needs your approval" : a.now || "Working")}</span>` : "";
        return `<div class="ts-item ts-subitem ${isOn ? "active" : ""} st-${st}" data-key="a:${esc(a.id)}" data-thread="${esc(id)}" data-agent="${esc(a.id)}" role="treeitem" title="${esc(a.name)}${a.type ? ` · ${esc(a.type)}` : ""}">
          <span class="ts-line">
            <span class="ts-title">${esc(a.name)}</span>
            <span class="ts-trail">${trailHtml}</span>
            <span class="ts-more" data-agent-rename="${esc(a.id)}" data-thread="${esc(id)}" role="button" title="Rename">${ic("pencil", 13)}</span>
            <span class="ts-more" data-agent-close="${esc(a.id)}" data-thread="${esc(id)}" role="button" title="Close (takes it off this list)">${ic("x", 13)}</span>
          </span>
          ${sub}
        </div>`;
      })
      .join("");
    return `<div class="ts-tree ${open ? "is-open" : ""}" data-key="c:${esc(id)}" role="group" aria-hidden="${!open}"><div class="ts-tree-inner">${more}${rows}</div></div>`;
  }

  function render(): void {
    // An untouched draft only shows while it's on screen; its folder offers
    // "Start a thread" otherwise, which reopens it.
    const draft = (r: Runtime) => !r.meta.stats.turns && !r.meta.sessionId && !r.order.length && r.meta.id !== activeId;
    const all = engine.list().filter((r) => !draft(r) && matches(r));
    const live = all.filter((r) => !r.meta.archived);
    const archived = all.filter((r) => r.meta.archived);
    const byRecent = (a: Runtime, b: Runtime) => b.meta.updatedAt - a.meta.updatedAt;
    const pinned = live.filter((r) => r.meta.pinned).sort(byRecent);
    type Group = { key: string; label: string; cwd: string; items: Runtime[]; latest: number; sessionId: string | null; order: number };
    const groups = new Map<string, Group>();
    const sessions = h.sessions();
    const sessionByKey = new Map<string, { id: string; name: string; order: number }>();
    sessions.forEach((x, i) => {
      const k = x.cwd ? folderKey(x.cwd) : "";
      if (k && !sessionByKey.has(k)) sessionByKey.set(k, { id: x.id, name: x.name, order: i });
    });
    const groupFor = (cwd: string): Group => {
      const k = folderKey(cwd);
      let g = groups.get(k);
      if (!g) {
        const ses = sessionByKey.get(k);
        g = { key: k, label: ses?.name || folderLabel(cwd), cwd, items: [], latest: 0, sessionId: ses?.id ?? null, order: ses?.order ?? 1e6 };
        groups.set(k, g);
      }
      return g;
    };
    for (const rt of live.filter((r) => !r.meta.pinned)) {
      const g = groupFor(rt.meta.cwd);
      g.items.push(rt);
      g.latest = Math.max(g.latest, rt.meta.updatedAt);
    }
    // Every session's folder is a place to start a thread, even before it has one.
    const hiddenGroups: Group[] = [];
    for (const x of sessions) {
      if (!x.cwd) continue;
      const k = folderKey(x.cwd);
      if (groups.has(k) || hiddenGroups.some((g) => g.key === k)) continue;
      if (query && !(x.name + " " + x.cwd).toLowerCase().includes(query)) continue;
      if (hidden.has(k)) {
        hiddenGroups.push({ key: k, label: x.name || folderLabel(x.cwd), cwd: x.cwd, items: [], latest: 0, sessionId: x.id, order: 0 });
        continue;
      }
      groupFor(x.cwd);
    }
    const here = h.currentCwd();
    const hereKey = here ? folderKey(here) : null;
    groupInfo = new Map();
    const groupHtml = (g: Group, isHidden: boolean): string => {
      groupInfo.set(g.key, { key: g.key, cwd: g.cwd, label: g.label, sessionId: g.sessionId, threads: g.items.length, hidden: isHidden });
      const empty = !g.items.length;
      const shut = !empty && collapsed.has(g.key) && !query;
      const tip = g.label === folderLabel(g.cwd) ? g.cwd : `${g.label} · ${g.cwd}`;
      const cls = ["ts-group", shut ? "collapsed" : "", empty ? "is-empty" : "", isHidden ? "is-hidden" : "", g.key === hereKey ? "is-here" : ""].filter(Boolean).join(" ");
      const body = empty
        ? isHidden
          ? ""
          : `<button class="ts-start" type="button" data-new-in="${esc(g.cwd)}" data-key="s:${esc(g.key)}">${ic("plus", 11)}<span>Start a thread</span></button>`
        : g.items.sort(byRecent).map(rowHtml).join("");
      return `
        <section class="${cls}" data-key="g:${esc(g.key)}">
          <div class="ts-group-head" data-group="${esc(g.key)}" title="${esc(empty && !isHidden ? `Start a thread in ${tip}` : tip)}">
            <span class="ts-group-name">${esc(g.label)}</span>
            ${g.key === hereKey ? `<span class="ts-here" title="Selected in Sessions"></span>` : ""}
            ${empty ? "" : `<span class="ts-caret">${ic("caretRight", 8)}</span>`}
            <span class="ts-group-tools">
              ${isHidden ? "" : `<span class="ts-group-add" data-new-in="${esc(g.cwd)}" role="button" title="New thread in ${esc(g.label)}">${ic("plus", 12)}</span>`}
              <span class="ts-group-add" data-group-more="${esc(g.key)}" role="button" title="More">${ic("dots", 12)}</span>
            </span>
          </div>
          <div class="ts-group-body">${body}</div>
        </section>`;
    };
    const sorted = [...groups.values()].sort((a, b) => {
      // Folders with threads by recent activity, then the other sessions in Sessions order.
      if (!!a.items.length !== !!b.items.length) return a.items.length ? -1 : 1;
      return a.items.length ? b.latest - a.latest : a.order - b.order;
    });
    const parts: string[] = [];
    if (pinned.length)
      parts.push(`<section class="ts-group" data-key="g:pinned"><div class="ts-group-head static"><span class="ts-group-name">Pinned</span></div>${pinned.map(rowHtml).join("")}</section>`);
    for (const g of sorted) parts.push(groupHtml(g, false));
    if (!live.length && !archived.length && !groups.size) {
      parts.push(
        query
          ? `<div class="ts-empty">No threads match “${esc(query)}”.</div>`
          : `<div class="ts-empty">No threads yet. Start one to talk to an agent like a chat, every step laid out.</div>`
      );
    }
    if (archived.length) {
      parts.push(`<button class="ts-archived-toggle" data-archived-toggle type="button"><span>Archived · ${archived.length}</span><span class="ts-caret ${showArchived ? "open" : ""}">${ic("caretRight", 8)}</span></button>`);
      if (showArchived) parts.push(`<section class="ts-group archived" data-key="g:archived">${archived.sort(byRecent).map(rowHtml).join("")}</section>`);
    }
    if (hiddenGroups.length) {
      parts.push(`<button class="ts-archived-toggle" data-hidden-toggle type="button"><span>Hidden sessions · ${hiddenGroups.length}</span><span class="ts-caret ${showHidden ? "open" : ""}">${ic("caretRight", 8)}</span></button>`);
      if (showHidden) for (const g of hiddenGroups) parts.push(groupHtml(g, true));
    }
    const html = parts.join("");
    if (html !== lastHtml) {
      lastHtml = html;
      morphInner(list, html);
    }
    newBtn.querySelector("kbd")!.textContent = h.newChord();
    newBtn.title = h.newChord() ? `New thread (${h.newChord()})` : "New thread";
  }

  engine.onList(render);
  // Relative times drift; a slow tick keeps them honest.
  window.setInterval(render, 30_000);
  return {
    el,
    render,
    setActive(id: string | null, agent: string | null = null): void {
      activeId = id;
      activeAgent = id ? agent : null;
      render();
      if (agent)
        requestAnimationFrame(() =>
          list.querySelector<HTMLElement>(`.ts-agent.active`)?.scrollIntoView({ block: "nearest", behavior: "smooth" })
        );
    },
    focusSearch(): void {
      openSearch(true);
    },
    /** Hides (or shows again) a session's folder in this list. */
    setHidden(key: string, on: boolean): void {
      if (on) hidden.add(key);
      else hidden.delete(key);
      saveSet(HIDDEN_KEY, hidden);
      render();
    },
  };
}
