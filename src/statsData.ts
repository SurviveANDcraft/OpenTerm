import { invoke } from "@tauri-apps/api/core";

/** Mirrors `stats.rs` `StatsData`. Rows are column-wise: index i across the
 *  arrays of one table is one row. Hours are UTC hours since the epoch. */
export interface RawStats {
  generated_at: number;
  scan_ms: number;
  files: number;
  files_parsed: number;
  harnesses: string[];
  projects: { name: string; path: string }[];
  models: { name: string; harness: string; priced: boolean }[];
  tool_names: string[];
  rows: {
    h: number[];
    p: number[];
    m: number[];
    input: number[];
    output: number[];
    cache_write: number[];
    cache_read: number[];
    cost: number[];
    msgs: number[];
    tools: number[];
  };
  prompts: { h: number[]; p: number[]; x: number[]; n: number[] };
  tools: { d: number[]; p: number[]; x: number[]; t: number[]; n: number[] };
  sessions: {
    harness: number;
    project: number;
    title: string | null;
    start: number;
    end: number;
    msgs: number;
    prompts: number;
    cost: number;
    tokens: number;
    model: number;
  }[];
}

export type Metric = "cost" | "tokens" | "prompts";

export interface Filter {
  /** Inclusive local-midnight ms bounds; null = unbounded. */
  from: number | null;
  to: number | null;
  harnesses: Set<string>;
  projects: Set<number>;
  models: Set<number>;
}

export interface Totals {
  cost: number;
  tokens: number;
  /** Tokens without cache reads — the "new work" share. */
  freshTokens: number;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  msgs: number;
  prompts: number;
  tools: number;
}

export interface DayPoint extends Totals {
  /** Local midnight ms. */
  day: number;
  byModel: Map<number, number>;
}

export interface Slice {
  totals: Totals;
  days: DayPoint[];
  /** Index → totals. */
  byProject: Map<number, Totals>;
  byModel: Map<number, Totals>;
  byHarness: Map<number, Totals>;
  /** 24 local hours / 7 weekdays (0 = Monday). */
  hourOfDay: Totals[];
  weekday: Totals[];
  activeDays: number;
  activeHours: number;
  longestStreak: { len: number; start: number; end: number };
  currentStreak: number;
  sessions: RawStats["sessions"];
  tools: Map<number, number>;
  firstDay: number | null;
  lastDay: number | null;
}

/** Precomputed per-row facts the filter needs, derived once per load. */
export interface Stats {
  raw: RawStats;
  rowDay: Float64Array;
  rowHourOfDay: Uint8Array;
  rowWeekday: Uint8Array;
  rowHarness: Uint16Array;
  promptDay: Float64Array;
  promptHourOfDay: Uint8Array;
  promptWeekday: Uint8Array;
  toolDay: Float64Array;
  /** Global order by all-time cost — fixes each model's/project's color slot. */
  modelRank: number[];
  projectRank: number[];
  harnessIndex: Map<string, number>;
  firstDay: number | null;
  lastDay: number | null;
}

const DAY = 86_400_000;

export function localMidnight(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function addDays(dayMs: number, n: number): number {
  const d = new Date(dayMs);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

function emptyTotals(): Totals {
  return { cost: 0, tokens: 0, freshTokens: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, msgs: 0, prompts: 0, tools: 0 };
}

export function metricOf(t: Totals, m: Metric): number {
  return m === "cost" ? t.cost : m === "tokens" ? t.tokens : t.prompts;
}

/** Local day/hour for each distinct UTC hour, computed once (DST-correct). */
function hourFacts(hours: number[]) {
  const memo = new Map<number, [number, number, number]>();
  const n = hours.length;
  const day = new Float64Array(n);
  const hod = new Uint8Array(n);
  const wd = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const h = hours[i];
    let f = memo.get(h);
    if (!f) {
      const d = new Date(h * 3_600_000);
      const hour = d.getHours();
      const w = (d.getDay() + 6) % 7;
      d.setHours(0, 0, 0, 0);
      f = [d.getTime(), hour, w];
      memo.set(h, f);
    }
    day[i] = f[0];
    hod[i] = f[1];
    wd[i] = f[2];
  }
  return { day, hod, wd };
}

export function prepare(raw: RawStats): Stats {
  const r = raw.rows;
  const rf = hourFacts(r.h);
  const pf = hourFacts(raw.prompts.h);
  const toolDay = new Float64Array(raw.tools.d.length);
  for (let i = 0; i < toolDay.length; i++) toolDay[i] = localMidnight(raw.tools.d[i] * DAY + DAY / 2);

  const harnessIndex = new Map(raw.harnesses.map((h, i) => [h, i]));
  const modelHarness = raw.models.map((m) => harnessIndex.get(m.harness) ?? 0);
  const rowHarness = new Uint16Array(r.h.length);
  const modelCost = new Array(raw.models.length).fill(0);
  const projectCost = new Array(raw.projects.length).fill(0);
  for (let i = 0; i < r.h.length; i++) {
    rowHarness[i] = modelHarness[r.m[i]];
    // Rank by cost, tokens as tiebreak for unpriced models.
    const w = r.cost[i] + (r.input[i] + r.output[i]) * 1e-9;
    modelCost[r.m[i]] += w;
    projectCost[r.p[i]] += w;
  }
  const rank = (arr: number[]) => arr.map((_, i) => i).sort((a, b) => arr[b] - arr[a]);

  let firstDay: number | null = null;
  let lastDay: number | null = null;
  for (const d of [rf.day, pf.day]) {
    for (let i = 0; i < d.length; i++) {
      if (firstDay === null || d[i] < firstDay) firstDay = d[i];
      if (lastDay === null || d[i] > lastDay) lastDay = d[i];
    }
  }

  return {
    raw,
    rowDay: rf.day,
    rowHourOfDay: rf.hod,
    rowWeekday: rf.wd,
    rowHarness,
    promptDay: pf.day,
    promptHourOfDay: pf.hod,
    promptWeekday: pf.wd,
    toolDay,
    modelRank: rank(modelCost),
    projectRank: rank(projectCost),
    harnessIndex,
    firstDay,
    lastDay,
  };
}

function inRange(day: number, f: Filter): boolean {
  return (f.from === null || day >= f.from) && (f.to === null || day <= f.to);
}

/** Everything the dashboard draws for one filter. Linear in rows (tens of
 *  thousands at most), so it runs on every filter change. */
export function slice(s: Stats, f: Filter, opts: { fillDays?: boolean } = {}): Slice {
  const r = s.raw.rows;
  const hx = f.harnesses.size ? new Set([...f.harnesses].map((h) => s.harnessIndex.get(h) ?? -1)) : null;
  const totals = emptyTotals();
  const byDay = new Map<number, DayPoint>();
  const byProject = new Map<number, Totals>();
  const byModel = new Map<number, Totals>();
  const byHarness = new Map<number, Totals>();
  const hourOfDay = Array.from({ length: 24 }, emptyTotals);
  const weekday = Array.from({ length: 7 }, emptyTotals);
  const activeHourSet = new Set<number>();

  const dayPoint = (d: number) => {
    let p = byDay.get(d);
    if (!p) {
      p = { ...emptyTotals(), day: d, byModel: new Map() };
      byDay.set(d, p);
    }
    return p;
  };
  const get = (m: Map<number, Totals>, k: number) => {
    let t = m.get(k);
    if (!t) m.set(k, (t = emptyTotals()));
    return t;
  };

  for (let i = 0; i < r.h.length; i++) {
    const day = s.rowDay[i];
    if (!inRange(day, f)) continue;
    if (hx && !hx.has(s.rowHarness[i])) continue;
    if (f.projects.size && !f.projects.has(r.p[i])) continue;
    if (f.models.size && !f.models.has(r.m[i])) continue;
    const cost = r.cost[i];
    const fresh = r.input[i] + r.output[i] + r.cache_write[i];
    const tok = fresh + r.cache_read[i];
    const add = (t: Totals) => {
      t.cost += cost;
      t.tokens += tok;
      t.freshTokens += fresh;
      t.input += r.input[i];
      t.output += r.output[i];
      t.cacheWrite += r.cache_write[i];
      t.cacheRead += r.cache_read[i];
      t.msgs += r.msgs[i];
      t.tools += r.tools[i];
    };
    add(totals);
    const dp = dayPoint(day);
    add(dp);
    dp.byModel.set(r.m[i], (dp.byModel.get(r.m[i]) ?? 0) + cost + tok * 1e-12);
    add(get(byProject, r.p[i]));
    add(get(byModel, r.m[i]));
    add(get(byHarness, s.rowHarness[i]));
    add(hourOfDay[s.rowHourOfDay[i]]);
    add(weekday[s.rowWeekday[i]]);
    activeHourSet.add(r.h[i]);
  }

  // Prompts have no model; a model filter keeps the prompts of projects and
  // agents that model appears in, which is the closest honest answer.
  const pr = s.raw.prompts;
  const modelHarnesses = f.models.size
    ? new Set([...f.models].map((m) => s.harnessIndex.get(s.raw.models[m]?.harness) ?? -1))
    : null;
  for (let i = 0; i < pr.h.length; i++) {
    const day = s.promptDay[i];
    if (!inRange(day, f)) continue;
    if (hx && !hx.has(pr.x[i])) continue;
    if (f.projects.size && !f.projects.has(pr.p[i])) continue;
    if (modelHarnesses && !modelHarnesses.has(pr.x[i])) continue;
    const n = pr.n[i];
    totals.prompts += n;
    dayPoint(day).prompts += n;
    get(byProject, pr.p[i]).prompts += n;
    get(byHarness, pr.x[i]).prompts += n;
    hourOfDay[s.promptHourOfDay[i]].prompts += n;
    weekday[s.promptWeekday[i]].prompts += n;
    activeHourSet.add(pr.h[i]);
  }

  const tools = new Map<number, number>();
  const tr = s.raw.tools;
  if (!f.models.size) {
    for (let i = 0; i < tr.d.length; i++) {
      if (!inRange(s.toolDay[i], f)) continue;
      if (hx && !hx.has(tr.x[i])) continue;
      if (f.projects.size && !f.projects.has(tr.p[i])) continue;
      tools.set(tr.t[i], (tools.get(tr.t[i]) ?? 0) + tr.n[i]);
    }
  }

  const sessions = s.raw.sessions.filter((x) => {
    const d = localMidnight(x.start);
    if (!inRange(d, f)) return false;
    if (hx && !hx.has(x.harness)) return false;
    if (f.projects.size && !f.projects.has(x.project)) return false;
    if (f.models.size && !f.models.has(x.model)) return false;
    return true;
  });

  // Days, ascending; optionally zero-filled across the range for charts.
  const present = [...byDay.keys()].sort((a, b) => a - b);
  let days: DayPoint[];
  const start = f.from ?? present[0];
  const end = f.to ?? present[present.length - 1];
  if (opts.fillDays && start !== undefined && end !== undefined) {
    days = [];
    for (let d = start; d <= end; d = addDays(d, 1)) days.push(byDay.get(d) ?? { ...emptyTotals(), day: d, byModel: new Map() });
  } else {
    days = present.map((d) => byDay.get(d)!);
  }

  // Streaks over active days.
  let longest = { len: 0, start: 0, end: 0 };
  let run = 0;
  let runStart = 0;
  let prev: number | null = null;
  for (const d of present) {
    if (prev !== null && addDays(prev, 1) === d) run++;
    else {
      run = 1;
      runStart = d;
    }
    if (run > longest.len) longest = { len: run, start: runStart, end: d };
    prev = d;
  }
  let current = 0;
  const today = localMidnight(Date.now());
  const presentSet = new Set(present);
  // A streak still counts if today simply hasn't started yet.
  for (let d = presentSet.has(today) ? today : addDays(today, -1); presentSet.has(d); d = addDays(d, -1)) current++;

  return {
    totals,
    days,
    byProject,
    byModel,
    byHarness,
    hourOfDay,
    weekday,
    activeDays: present.length,
    activeHours: activeHourSet.size,
    longestStreak: longest,
    currentStreak: current,
    sessions,
    tools,
    firstDay: present[0] ?? null,
    lastDay: present[present.length - 1] ?? null,
  };
}

// ---------------------------------------------------------------- loading

let cached: Stats | null = null;
let inflight: Promise<Stats> | null = null;
const listeners = new Set<(s: Stats) => void>();

/** Last loaded stats, if any — lets a view paint instantly while refreshing. */
export function cachedStats(): Stats | null {
  return cached;
}

export function onStats(fn: (s: Stats) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Loads (or incrementally refreshes) the stats. Concurrent callers share one
 *  request; the backend only re-reads transcripts that changed. */
export function loadStats(): Promise<Stats> {
  if (inflight) return inflight;
  inflight = invoke<RawStats>("usage_stats")
    .then((raw) => {
      cached = prepare(raw);
      for (const l of listeners) l(cached);
      return cached;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

// ---------------------------------------------------------------- formatting

export function fmtMoney(v: number, exact = false): string {
  if (v >= 100_000) return `$${(v / 1000).toFixed(0)}k`;
  if (v >= 10_000) return `$${(v / 1000).toFixed(1)}k`;
  if (v >= 1000 && !exact) return `$${Math.round(v).toLocaleString("en-US")}`;
  if (v >= 100) return `$${v.toFixed(0)}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v > 0) return `$${v.toFixed(v < 0.01 ? 3 : 2)}`;
  return "$0";
}

export function fmtCompact(v: number): string {
  const a = Math.abs(v);
  const f = (n: number, s: string) => `${n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)}${s}`;
  if (a >= 1e12) return f(v / 1e12, "T");
  if (a >= 1e9) return f(v / 1e9, "B");
  if (a >= 1e6) return f(v / 1e6, "M");
  if (a >= 1e4) return f(v / 1e3, "k");
  return Math.round(v).toLocaleString("en-US");
}

export function fmtMetric(v: number, m: Metric): string {
  return m === "cost" ? fmtMoney(v) : fmtCompact(v);
}

export function harnessName(id: string): string {
  return id === "claude-code" ? "Claude Code" : id === "codex" ? "Codex" : id === "opencode" ? "OpenCode" : id;
}

/** "claude-opus-5-5" → "Opus 5.5", "gpt-5.5" → "GPT-5.5". Display only. */
export function modelName(id: string): string {
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  // Some providers write versions with dots (claude-sonnet-4.6).
  const c = /^claude-(?:(\d+)-(\d+)-)?([a-z]+)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-\d{8})?$/.exec(bare.replace(/\./g, "-"));
  if (c) {
    const fam = c[3][0].toUpperCase() + c[3].slice(1);
    if (c[1]) return `${fam} ${c[1]}.${c[2]}`; // claude-3-5-haiku
    if (c[4]) return c[5] ? `${fam} ${c[4]}.${c[5]}` : `${fam} ${c[4]}`;
    return fam;
  }
  if (/^gpt-/i.test(bare)) return "GPT-" + bare.slice(4);
  if (/^(opus|sonnet|haiku|fable)$/i.test(bare)) return bare[0].toUpperCase() + bare.slice(1);
  return bare;
}

export const DAY_MS = DAY;
