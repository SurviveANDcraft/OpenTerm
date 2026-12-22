import {
  addDays,
  cachedStats,
  DAY_MS,
  fmtCompact,
  fmtMetric,
  fmtMoney,
  harnessName,
  loadStats,
  localMidnight,
  metricOf,
  modelName,
  slice,
  type DayPoint,
  type Filter,
  type Metric,
  type Slice,
  type Stats,
  type Totals,
} from "./statsData";
import { attachSlider } from "./segSlide";

/** The Stats tab in Settings: all-time agent usage on this computer, sliced
 *  by date range, agent, project and model. Everything is computed in memory
 *  from one `usage_stats` call, so filters apply instantly. */

type RangeId = "7d" | "30d" | "90d" | "year" | "all" | "custom";

interface ViewState {
  range: RangeId;
  from: number | null;
  to: number | null;
  metric: Metric;
  harnesses: string[];
  /** Stored by path/name rather than index: indexes shift between loads. */
  projects: string[];
  models: string[];
}

const VIEW_KEY = "openterm.stats.view";
const RANGES: { id: RangeId; label: string }[] = [
  { id: "7d", label: "7D" },
  { id: "30d", label: "30D" },
  { id: "90d", label: "90D" },
  { id: "year", label: "Year" },
  { id: "all", label: "All" },
];
const METRICS: { id: Metric; label: string }[] = [
  { id: "cost", label: "Cost" },
  { id: "tokens", label: "Tokens" },
  { id: "prompts", label: "Prompts" },
];

/** Categorical slots in fixed order (validated light/dark steps). A model's
 *  slot follows its all-time rank, so filtering never repaints survivors. */
const SERIES_DARK = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181"];
const SERIES_LIGHT = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4"];
const OTHER = -1;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

function isLightTheme(): boolean {
  const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg-pane").trim();
  const m = /^#?([0-9a-f]{6})$/i.exec(bg);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  return lum > 0.5;
}

const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Counts a number element from its last shown value to `to`. */
export function countUp(el: HTMLElement, to: number, fmt: (v: number) => string, ms = 700): void {
  const from = Number(el.dataset.v ?? "0");
  el.dataset.v = String(to);
  if (reduceMotion() || from === to) {
    el.textContent = fmt(to);
    return;
  }
  const t0 = performance.now();
  const tick = (now: number) => {
    const k = Math.min(1, (now - t0) / ms);
    const e = 1 - Math.pow(1 - k, 4);
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1 && el.dataset.v === String(to)) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function fmtDay(ms: number, opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" }): string {
  return new Date(ms).toLocaleDateString("en-US", opts);
}

function fmtDuration(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${Math.max(1, m)}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

function hourLabel(h: number): string {
  return `${String(h).padStart(2, "0")}:00`;
}

export function persona(peakHour: number): string {
  if (peakHour >= 22 || peakHour < 4) return "Night owl";
  if (peakHour < 9) return "Early bird";
  if (peakHour < 13) return "Morning builder";
  if (peakHour < 18) return "Afternoon shipper";
  return "Evening hacker";
}

const ICON = {
  chevron: '<svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5l3 3 3-3"/></svg>',
  x: '<svg viewBox="0 0 12 12" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 3l6 6M9 3l-6 6"/></svg>',
  play: '<svg viewBox="0 0 12 12" width="11" height="11"><path d="M3.5 2.2v7.6L9.8 6z" fill="currentColor"/></svg>',
  refresh: '<svg viewBox="0 0 14 14" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M11.5 7a4.5 4.5 0 1 1-1.3-3.2M11.5 1.5v3h-3"/></svg>',
  calendar: '<svg viewBox="0 0 14 14" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><rect x="2" y="3" width="10" height="9" rx="2"/><path d="M2 6h10M5 1.8v2.4M9 1.8v2.4"/></svg>',
};

export interface StatsTabHandlers {
  /** Opens the full-screen Recap for a year. */
  onOpenRecap(year: number): void;
}

export function createStatsTab(handlers: StatsTabHandlers) {
  const el = document.createElement("div");
  el.className = "st";

  let stats: Stats | null = cachedStats();
  let view: ViewState = loadView();
  let loading = false;
  let error: string | null = null;
  let animateBars = true;

  // ---------------------------------------------------------------- state
  function loadView(): ViewState {
    const def: ViewState = { range: "30d", from: null, to: null, metric: "cost", harnesses: [], projects: [], models: [] };
    try {
      const v = JSON.parse(localStorage.getItem(VIEW_KEY) ?? "null");
      if (v && typeof v === "object") return { ...def, ...v };
    } catch {
      /* fall through */
    }
    return def;
  }
  function saveView(): void {
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(view));
    } catch {
      /* not critical */
    }
  }

  function bounds(): { from: number | null; to: number | null } {
    const today = localMidnight(Date.now());
    switch (view.range) {
      case "7d":
        return { from: addDays(today, -6), to: today };
      case "30d":
        return { from: addDays(today, -29), to: today };
      case "90d":
        return { from: addDays(today, -89), to: today };
      case "year":
        return { from: new Date(new Date().getFullYear(), 0, 1).getTime(), to: today };
      case "all":
        return { from: null, to: null };
      case "custom":
        return { from: view.from, to: view.to ?? view.from };
    }
  }

  function filter(s: Stats, over: Partial<Filter> = {}): Filter {
    const pIdx = new Map(s.raw.projects.map((p, i) => [p.path || p.name, i]));
    const mIdx = new Map(s.raw.models.map((m, i) => [`${m.harness}|${m.name}`, i]));
    return {
      ...bounds(),
      harnesses: new Set(view.harnesses),
      projects: new Set(view.projects.map((p) => pIdx.get(p)).filter((x): x is number => x !== undefined)),
      models: new Set(view.models.map((m) => mIdx.get(m)).filter((x): x is number => x !== undefined)),
      ...over,
    };
  }

  const projectKey = (s: Stats, i: number) => s.raw.projects[i].path || s.raw.projects[i].name;
  const modelKey = (s: Stats, i: number) => `${s.raw.models[i].harness}|${s.raw.models[i].name}`;

  function toggleIn(list: string[], key: string): string[] {
    return list.includes(key) ? list.filter((k) => k !== key) : [...list, key];
  }

  function update(patch: Partial<ViewState>, opts: { bars?: boolean } = {}): void {
    el.classList.remove("st-quiet");
    view = { ...view, ...patch };
    saveView();
    animateBars = opts.bars ?? ("range" in patch || "from" in patch);
    closePopover();
    paint();
  }

  // ---------------------------------------------------------------- skeleton
  // Built once; paint() fills it so number elements keep their count-up state.
  el.innerHTML = `
    <div class="st-bar">
      <div class="st-seg st-range" role="tablist" aria-label="Date range"></div>
      <div class="st-filters"></div>
      <div class="st-bar-spacer"></div>
      <span class="st-updated" aria-live="polite"><i></i><span></span></span>
      <div class="st-seg st-metric" role="tablist" aria-label="Measure"></div>
    </div>
    <div class="st-chips"></div>
    <div class="st-recap" hidden></div>
    <div class="st-kpis">
      ${["cost", "tokens", "prompts", "days"]
        .map(
          (k) => `<div class="st-kpi" data-k="${k}">
        <div class="st-kpi-label"></div>
        <div class="st-kpi-value">—</div>
        <div class="st-kpi-sub"></div>
      </div>`
        )
        .join("")}
    </div>
    <section class="st-card st-trend">
      <header class="st-card-head"><div><h3></h3><p></p></div><div class="st-legend"></div></header>
      <div class="st-chart"></div>
    </section>
    <div class="st-grid">
      <section class="st-card st-projects"><header class="st-card-head"><div><h3>Projects</h3><p></p></div></header><div class="st-rank"></div></section>
      <section class="st-card st-models"><header class="st-card-head"><div><h3>Models</h3><p></p></div></header><div class="st-ring-wrap"></div></section>
    </div>
    <section class="st-card st-heat"><header class="st-card-head"><div><h3>Activity</h3><p>Last 12 months</p></div><div class="st-heat-key"></div></header><div class="st-heat-body"></div></section>
    <div class="st-grid st-grid-sessions">
      <section class="st-card st-clock"><header class="st-card-head"><div><h3>Your hours</h3><p></p></div></header><div class="st-clock-body"></div></section>
      <section class="st-card st-sessions"><header class="st-card-head"><div><h3>Top sessions</h3><p></p></div></header><div class="st-session-list"></div></section>
    </div>
    <footer class="st-foot"><span class="st-foot-note"></span><button type="button" class="st-refresh" title="Rescan transcripts">${ICON.refresh}<span>Refresh</span></button></footer>
    <div class="st-empty" hidden></div>
    <div class="st-tip" role="tooltip"></div>
  `;
  const $ = <T extends HTMLElement = HTMLElement>(sel: string) => el.querySelector<T>(sel)!;
  const tip = $(".st-tip");
  $(".st-refresh").addEventListener("click", () => void refresh());

  {
    const range = $(".st-range");
    range.innerHTML =
      RANGES.map((r) => `<button type="button" role="tab" data-range="${r.id}">${r.label}</button>`).join("") +
      `<button type="button" role="tab" class="st-drop st-custom" data-range="custom">${ICON.calendar}<span>Custom</span></button>`;
    range.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-range]");
      if (!btn) return;
      const id = btn.dataset.range as RangeId;
      if (id === "custom") openPopover(btn, customPopover);
      else update({ range: id });
    });
    const metric = $(".st-metric");
    metric.innerHTML = METRICS.map((m) => `<button type="button" role="tab" data-metric="${m.id}">${m.label}</button>`).join("");
    metric.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-metric]");
      if (btn) update({ metric: btn.dataset.metric as Metric }, { bars: true });
    });
    attachSlider(range, "on");
    attachSlider(metric, "on");
    // Show the bar's veil only while content is scrolled under it. Scroll
    // doesn't bubble, so listen in the capture phase for the settings pane.
    const bar = $(".st-bar");
    document.addEventListener(
      "scroll",
      (e) => {
        const sc = e.target as HTMLElement;
        if (!(sc instanceof HTMLElement) || !sc.contains(el)) return;
        // Stuck = the tab's content has scrolled up past the pinned bar.
        const under = bar.getBoundingClientRect().top - el.getBoundingClientRect().top;
        bar.classList.toggle("stuck", under > 12);
      },
      { capture: true, passive: true }
    );
    // The cost / tokens / prompts tiles double as the measure switch.
    el.querySelectorAll<HTMLElement>(".st-kpi[data-k]").forEach((tile) => {
      const k = tile.dataset.k as Metric | "days";
      if (k === "days") return;
      tile.tabIndex = 0;
      tile.setAttribute("role", "button");
      tile.title = `Show ${k}`;
      const pick = () => {
        if (view.metric !== k) update({ metric: k }, { bars: true });
      };
      tile.addEventListener("click", pick);
      tile.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pick();
        }
      });
    });
  }

  // ---------------------------------------------------------------- tooltip
  function showTip(html: string, x: number, y: number): void {
    tip.innerHTML = html;
    tip.classList.add("visible");
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = x - r.left + 14;
    if (left + tw > r.width - 4) left = x - r.left - tw - 14;
    let top = y - r.top - th - 12;
    if (top < 4) top = y - r.top + 16;
    tip.style.transform = `translate(${Math.max(4, left)}px, ${top}px)`;
  }
  function hideTip(): void {
    tip.classList.remove("visible");
  }

  // ---------------------------------------------------------------- popovers
  let popover: HTMLElement | null = null;
  function closePopover(): void {
    popover?.remove();
    popover = null;
    el.querySelectorAll(".st-drop.open").forEach((b) => b.classList.remove("open"));
  }
  document.addEventListener("pointerdown", (e) => {
    if (popover && !popover.contains(e.target as Node) && !(e.target as HTMLElement).closest(".st-drop")) closePopover();
  });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && popover) {
      e.stopPropagation();
      closePopover();
    }
  });

  function openPopover(anchor: HTMLElement, build: (pop: HTMLElement) => void): void {
    const wasOpen = anchor.classList.contains("open");
    closePopover();
    if (wasOpen) return;
    anchor.classList.add("open");
    const pop = document.createElement("div");
    pop.className = "st-pop";
    build(pop);
    el.appendChild(pop);
    const r = el.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    const left = Math.min(a.left - r.left, r.width - pop.offsetWidth - 4);
    pop.style.left = `${Math.max(0, left)}px`;
    pop.style.top = `${a.bottom - r.top + 6}px`;
    popover = pop;
    pop.querySelector<HTMLInputElement>("input")?.focus();
  }

  /** Searchable multi-select list (projects, models). */
  function listPopover(
    pop: HTMLElement,
    items: { key: string; label: string; meta: string; value: string; color?: string }[],
    selected: string[],
    onToggle: (key: string) => void,
    onClear: () => void,
    placeholder: string
  ): void {
    pop.classList.add("st-pop-list");
    pop.innerHTML = `<input class="st-pop-search" type="search" placeholder="${placeholder}" spellcheck="false" /><div class="st-pop-items"></div><div class="st-pop-foot"><button type="button" class="st-pop-clear">Clear</button></div>`;
    const list = pop.querySelector<HTMLElement>(".st-pop-items")!;
    const input = pop.querySelector<HTMLInputElement>("input")!;
    const draw = () => {
      const q = input.value.trim().toLowerCase();
      const shown = items.filter((i) => !q || i.label.toLowerCase().includes(q) || i.meta.toLowerCase().includes(q));
      list.innerHTML = shown.length
        ? shown
            .map(
              (i) => `<button type="button" class="st-pop-item${selected.includes(i.key) ? " on" : ""}" data-key="${esc(i.key)}" title="${esc(i.meta)}">
            <span class="st-check"></span>
            ${i.color ? `<span class="st-swatch" style="background:${i.color}"></span>` : ""}
            <span class="st-pop-label">${esc(i.label)}<small>${esc(i.meta)}</small></span>
            <span class="st-pop-value">${esc(i.value)}</span>
          </button>`
            )
            .join("")
        : `<div class="st-pop-none">No matches</div>`;
    };
    draw();
    input.addEventListener("input", draw);
    list.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>(".st-pop-item");
      if (!b) return;
      const key = b.dataset.key!;
      onToggle(key);
      selected = toggleIn(selected, key);
      b.classList.toggle("on");
    });
    pop.querySelector(".st-pop-clear")!.addEventListener("click", () => {
      onClear();
      closePopover();
    });
  }

  // ---------------------------------------------------------------- colors
  function seriesFor(s: Stats): { colorOf: (m: number) => string; slotOf: (m: number) => number } {
    const pal = isLightTheme() ? SERIES_LIGHT : SERIES_DARK;
    const slot = new Map<number, number>();
    s.modelRank.slice(0, pal.length).forEach((m, i) => slot.set(m, i));
    return {
      slotOf: (m) => slot.get(m) ?? OTHER,
      colorOf: (m) => {
        const i = slot.get(m);
        return i === undefined ? "var(--st-other)" : pal[i];
      },
    };
  }

  // ---------------------------------------------------------------- paint
  function paint(): void {
    const s = stats;
    el.classList.toggle("st-loading", !s);
    paintBar(s);
    if (!s) {
      paintEmpty(loading ? null : error ?? "No agent activity found yet.");
      return;
    }
    const f = filter(s);
    const sl = slice(s, f, { fillDays: true });
    const hasData = sl.totals.msgs > 0 || sl.totals.prompts > 0;
    $(".st-empty").hidden = true;
    el.classList.toggle("st-nodata", !hasData);
    paintRecap(s);
    paintKpis(s, f, sl);
    paintTrend(s, sl, f);
    paintProjects(s, sl);
    paintModels(s, sl);
    paintHeat(s);
    paintClock(sl);
    paintSessions(s, sl);
    const d = s.raw;
    $(".st-foot-note").textContent =
      `Cost is what these tokens would cost at API list prices, not what a subscription charges. ` +
      `${d.files.toLocaleString("en-US")} transcripts on this computer.`;
    animateBars = false;
    paintUpdated();
  }

  function paintEmpty(msg: string | null): void {
    const e = $(".st-empty");
    e.hidden = msg === null;
    if (msg) e.innerHTML = `<strong>${esc(msg)}</strong><span>Stats come from the transcripts Claude Code, Codex and OpenCode keep on this computer.</span>`;
  }

  function paintBar(s: Stats | null): void {
    const range = $(".st-range");
    const b = bounds();
    const customLabel =
      view.range === "custom" && b.from !== null
        ? b.from === b.to
          ? fmtDay(b.from, { month: "short", day: "numeric", year: "numeric" })
          : `${fmtDay(b.from)} – ${fmtDay(b.to ?? b.from)}`
        : "Custom";
    // Buttons are built once (below) so the sliding thumb can glide between
    // them; a paint only moves the "on" class and the custom label.
    range.querySelectorAll<HTMLElement>("[data-range]").forEach((btn) => {
      const on = btn.dataset.range === view.range;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-selected", String(on));
    });
    range.querySelector(".st-custom span")!.textContent = customLabel;
    $(".st-metric").querySelectorAll<HTMLElement>("[data-metric]").forEach((btn) => {
      const on = btn.dataset.metric === view.metric;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-selected", String(on));
    });

    const filters = $(".st-filters");
    if (!s) {
      filters.innerHTML = "";
      $(".st-chips").innerHTML = "";
      return;
    }
    const n = (k: string[]) => (k.length ? `<b>${k.length}</b>` : "");
    filters.innerHTML = `
      <button type="button" class="st-drop${view.harnesses.length ? " active" : ""}" data-drop="agent">Agent ${n(view.harnesses)}${ICON.chevron}</button>
      <button type="button" class="st-drop${view.projects.length ? " active" : ""}" data-drop="project">Project ${n(view.projects)}${ICON.chevron}</button>
      <button type="button" class="st-drop${view.models.length ? " active" : ""}" data-drop="model">Model ${n(view.models)}${ICON.chevron}</button>`;
    filters.onclick = (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-drop]");
      if (!btn || !stats) return;
      const st = stats;
      // Popover values follow the current range and the *other* filters.
      const kind = btn.dataset.drop;
      const sl = slice(st, filter(st, kind === "project" ? { projects: new Set() } : kind === "model" ? { models: new Set() } : { harnesses: new Set() }));
      const val = (t?: Totals) => (t ? fmtMetric(metricOf(t, view.metric), view.metric) : "—");
      const { colorOf } = seriesFor(st);
      if (kind === "agent") {
        openPopover(btn, (pop) =>
          listPopover(
            pop,
            st.raw.harnesses.map((h, i) => ({ key: h, label: harnessName(h), meta: "", value: val(sl.byHarness.get(i)) })),
            view.harnesses,
            (k) => update({ harnesses: toggleIn(view.harnesses, k) }, { bars: false }),
            () => update({ harnesses: [] }),
            "Filter agents"
          )
        );
      } else if (kind === "project") {
        const order = [...st.raw.projects.keys()].sort((a, b) => metricOf(sl.byProject.get(b) ?? zero, view.metric) - metricOf(sl.byProject.get(a) ?? zero, view.metric));
        openPopover(btn, (pop) =>
          listPopover(
            pop,
            order.map((i) => ({ key: projectKey(st, i), label: st.raw.projects[i].name, meta: st.raw.projects[i].path, value: val(sl.byProject.get(i)) })),
            view.projects,
            (k) => update({ projects: toggleIn(view.projects, k) }, { bars: false }),
            () => update({ projects: [] }),
            "Search projects"
          )
        );
      } else {
        const order = [...st.raw.models.keys()].sort((a, b) => metricOf(sl.byModel.get(b) ?? zero, view.metric) - metricOf(sl.byModel.get(a) ?? zero, view.metric));
        openPopover(btn, (pop) =>
          listPopover(
            pop,
            order.map((i) => ({
              key: modelKey(st, i),
              label: modelName(st.raw.models[i].name),
              meta: `${harnessName(st.raw.models[i].harness)} · ${st.raw.models[i].name}`,
              value: val(sl.byModel.get(i)),
              color: colorOf(i),
            })),
            view.models,
            (k) => update({ models: toggleIn(view.models, k) }, { bars: false }),
            () => update({ models: [] }),
            "Search models"
          )
        );
      }
    };

    // Active filter chips.
    const chips: string[] = [];
    for (const h of view.harnesses) chips.push(chip("harnesses", h, harnessName(h)));
    for (const p of view.projects) chips.push(chip("projects", p, s.raw.projects.find((x) => (x.path || x.name) === p)?.name ?? p));
    for (const m of view.models) chips.push(chip("models", m, modelName(m.slice(m.indexOf("|") + 1))));
    const chipsEl = $(".st-chips");
    chipsEl.innerHTML = chips.length ? chips.join("") + `<button type="button" class="st-chip-reset">Clear all</button>` : "";
    chipsEl.onclick = (e) => {
      const t = e.target as HTMLElement;
      if (t.closest(".st-chip-reset")) return update({ harnesses: [], projects: [], models: [] }, { bars: true });
      const c = t.closest<HTMLElement>(".st-chip");
      if (!c) return;
      const field = c.dataset.field as "harnesses" | "projects" | "models";
      update({ [field]: view[field].filter((k) => k !== c.dataset.key) }, { bars: true });
    };
  }

  function chip(field: string, key: string, label: string): string {
    return `<button type="button" class="st-chip" data-field="${field}" data-key="${esc(key)}" title="Remove filter">${esc(label)}${ICON.x}</button>`;
  }

  function customPopover(pop: HTMLElement): void {
    const b = bounds();
    const iso = (ms: number | null) => {
      if (ms === null) return "";
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const parse = (v: string) => {
      const [y, m, d] = v.split("-").map(Number);
      return y ? new Date(y, m - 1, d).getTime() : null;
    };
    const first = stats?.firstDay ?? null;
    pop.classList.add("st-pop-dates");
    pop.innerHTML = `
      <div class="st-quick">
        <button type="button" data-q="today">Today</button>
        <button type="button" data-q="yesterday">Yesterday</button>
        <button type="button" data-q="week">This week</button>
        <button type="button" data-q="month">This month</button>
        <button type="button" data-q="lastmonth">Last month</button>
      </div>
      <div class="st-dates">
        <label>From<input type="date" class="st-from" value="${iso(b.from ?? first)}" min="${iso(first)}" max="${iso(Date.now())}" /></label>
        <label>To<input type="date" class="st-to" value="${iso(b.to ?? localMidnight(Date.now()))}" min="${iso(first)}" max="${iso(Date.now())}" /></label>
      </div>
      <button type="button" class="st-apply">Apply</button>`;
    const today = localMidnight(Date.now());
    pop.querySelector(".st-quick")!.addEventListener("click", (e) => {
      const q = (e.target as HTMLElement).closest<HTMLElement>("[data-q]")?.dataset.q;
      if (!q) return;
      const now = new Date();
      const ranges: Record<string, [number, number]> = {
        today: [today, today],
        yesterday: [addDays(today, -1), addDays(today, -1)],
        week: [addDays(today, -((now.getDay() + 6) % 7)), today],
        month: [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), today],
        lastmonth: [new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime(), new Date(now.getFullYear(), now.getMonth(), 0).getTime()],
      };
      const [from, to] = ranges[q];
      update({ range: "custom", from, to });
    });
    pop.querySelector(".st-apply")!.addEventListener("click", () => {
      let from = parse(pop.querySelector<HTMLInputElement>(".st-from")!.value);
      let to = parse(pop.querySelector<HTMLInputElement>(".st-to")!.value);
      if (from === null && to === null) return;
      if (from !== null && to !== null && from > to) [from, to] = [to, from];
      update({ range: "custom", from: from ?? to, to: to ?? from });
    });
  }

  // ---------------------------------------------------------------- recap banner
  function paintRecap(s: Stats): void {
    const now = new Date();
    // The recap is about a finished (or nearly finished) year: December and
    // January show it; the rest of the year it waits in the Recap button.
    const year = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
    const yearSlice = slice(s, {
      from: new Date(year, 0, 1).getTime(),
      to: new Date(year, 11, 31).getTime(),
      harnesses: new Set(),
      projects: new Set(),
      models: new Set(),
    });
    const box = $(".st-recap");
    const show = yearSlice.totals.prompts + yearSlice.totals.msgs > 0;
    box.hidden = !show;
    if (!show) return;
    const seasonal = now.getMonth() === 11 || now.getMonth() === 0;
    box.innerHTML = `
      <div class="st-recap-glow" aria-hidden="true"></div>
      <div class="st-recap-text">
        <span class="st-recap-eyebrow">${seasonal ? "Your year in review" : "So far this year"}</span>
        <strong>${year} Recap</strong>
        <span>${fmtCompact(yearSlice.totals.prompts)} prompts · ${fmtCompact(yearSlice.totals.tokens)} tokens · ${yearSlice.activeDays} active days</span>
      </div>
      <button type="button" class="st-recap-play">${ICON.play}<span>Play recap</span></button>`;
    box.querySelector(".st-recap-play")!.addEventListener("click", () => handlers.onOpenRecap(year));
  }

  // ---------------------------------------------------------------- KPIs
  function paintKpis(s: Stats, f: Filter, sl: Slice): void {
    const t = sl.totals;
    // Previous period of equal length, for bounded ranges.
    let prev: Totals | null = null;
    let prevLabel = "";
    if (f.from !== null && f.to !== null) {
      const len = Math.round((f.to - f.from) / DAY_MS) + 1;
      const pf = { ...f, from: addDays(f.from, -len), to: addDays(f.from, -1) };
      if (s.firstDay !== null && pf.to >= s.firstDay) {
        prev = slice(s, pf).totals;
        prevLabel = len === 1 ? "the day before" : `previous ${len} days`;
      }
    }
    const delta = (cur: number, before: number | undefined) => {
      if (!prev || before === undefined || before <= 0) return "";
      const pct = ((cur - before) / before) * 100;
      if (Math.abs(pct) < 0.5) return `<span class="st-delta">Flat vs ${prevLabel}</span>`;
      const up = pct > 0;
      // Past +200% a multiplier reads better than a four-digit percentage.
      const label = up && pct >= 200 ? `${(cur / before).toFixed(cur / before >= 10 ? 0 : 1)}×` : `${Math.abs(pct).toFixed(0)}%`;
      return `<span class="st-delta ${up ? "up" : "down"}">${up ? "▲" : "▼"} ${label}<em>vs ${prevLabel}</em></span>`;
    };
    const kpi = (k: string, label: string, value: number, fmt: (v: number) => string, sub: string) => {
      const box = el.querySelector<HTMLElement>(`.st-kpi[data-k="${k}"]`)!;
      box.querySelector(".st-kpi-label")!.textContent = label;
      countUp(box.querySelector<HTMLElement>(".st-kpi-value")!, value, fmt);
      box.querySelector(".st-kpi-sub")!.innerHTML = sub;
      box.classList.toggle("lead", k === (view.metric === "prompts" ? "prompts" : view.metric));
    };
    const unpriced = s.raw.models.some((m, i) => !m.priced && (sl.byModel.get(i)?.tokens ?? 0) > 0);
    kpi(
      "cost",
      "API value",
      t.cost,
      (v) => fmtMoney(v),
      delta(t.cost, prev?.cost) || `<span>${unpriced ? "Some models have no price yet" : `${fmtMoney(sl.activeDays ? t.cost / sl.activeDays : 0)} per active day`}</span>`
    );
    kpi("tokens", "Tokens", t.tokens, fmtCompact, delta(t.tokens, prev?.tokens) || `<span>${fmtCompact(t.freshTokens)} without cache reads</span>`);
    kpi(
      "prompts",
      "Prompts",
      t.prompts,
      fmtCompact,
      delta(t.prompts, prev?.prompts) || `<span>${fmtCompact(t.msgs)} responses · ${fmtCompact(t.tools)} tool calls</span>`
    );
    const streak = sl.longestStreak.len;
    kpi(
      "days",
      "Active days",
      sl.activeDays,
      (v) => Math.round(v).toLocaleString("en-US"),
      `<span>${streak > 1 ? `Best streak ${streak} days` : `${sl.activeHours} active hours`}${sl.currentStreak > 1 ? ` · ${sl.currentStreak} in a row now` : ""}</span>`
    );
  }

  // ---------------------------------------------------------------- trend chart
  let trendWidth = 0;
  new ResizeObserver(() => {
    const w = $(".st-chart").clientWidth;
    if (stats && Math.abs(w - trendWidth) > 8) paint();
  }).observe($(".st-chart"));

  function paintTrend(s: Stats, sl: Slice, f: Filter): void {
    const host = $(".st-chart");
    const W = (trendWidth = Math.max(320, host.clientWidth));
    const H = 220;
    const pad = { l: 4, r: 52, t: 10, b: 24 };
    const { colorOf, slotOf } = seriesFor(s);
    const metric = view.metric;
    const singleDay = f.from !== null && f.from === f.to;

    // Buckets: hours for one day, weeks past ~6 months, else days.
    interface Bucket {
      start: number;
      end: number;
      total: number;
      parts: Map<number, number>; // series slot → value (cost/tokens only)
      label: string;
      tip: string;
    }
    let buckets: Bucket[] = [];
    const stackable = metric !== "prompts";
    const splitParts = (d: { byModel: Map<number, number> }, value: number) => {
      const parts = new Map<number, number>();
      if (!stackable) return parts;
      // byModel holds cost (+ a token epsilon); rescale to the shown metric.
      let sum = 0;
      for (const v of d.byModel.values()) sum += v;
      if (sum <= 0) return parts;
      for (const [m, v] of d.byModel) {
        const k = slotOf(m);
        parts.set(k, (parts.get(k) ?? 0) + (v / sum) * value);
      }
      return parts;
    };
    if (singleDay) {
      // Hourly view of one day.
      const r = s.raw.rows;
      const hours = Array.from({ length: 24 }, (_, h) => ({ v: 0, byModel: new Map<number, number>() }));
      const hx = f.harnesses.size ? new Set([...f.harnesses].map((h) => s.harnessIndex.get(h))) : null;
      for (let i = 0; i < r.h.length; i++) {
        if (s.rowDay[i] !== f.from) continue;
        if (hx && !hx.has(s.rowHarness[i])) continue;
        if (f.projects.size && !f.projects.has(r.p[i])) continue;
        if (f.models.size && !f.models.has(r.m[i])) continue;
        const b = hours[s.rowHourOfDay[i]];
        const tok = r.input[i] + r.output[i] + r.cache_write[i] + r.cache_read[i];
        if (metric === "cost") b.v += r.cost[i];
        else if (metric === "tokens") b.v += tok;
        b.byModel.set(r.m[i], (b.byModel.get(r.m[i]) ?? 0) + r.cost[i] + tok * 1e-12);
      }
      if (metric === "prompts") {
        const p = s.raw.prompts;
        for (let i = 0; i < p.h.length; i++) {
          if (s.promptDay[i] !== f.from) continue;
          if (hx && !hx.has(p.x[i])) continue;
          if (f.projects.size && !f.projects.has(p.p[i])) continue;
          hours[s.promptHourOfDay[i]].v += p.n[i];
        }
      }
      buckets = hours.map((h, i) => ({
        start: f.from!,
        end: f.from!,
        total: h.v,
        parts: splitParts(h, h.v),
        label: i % 3 === 0 ? hourLabel(i) : "",
        tip: `${fmtDay(f.from!, { weekday: "short", month: "short", day: "numeric" })} · ${hourLabel(i)}–${hourLabel((i + 1) % 24)}`,
      }));
    } else {
      const days = sl.days;
      const weekly = days.length > 190;
      const groups: DayPoint[][] = [];
      if (weekly) {
        for (const d of days) {
          const wd = (new Date(d.day).getDay() + 6) % 7;
          if (!groups.length || wd === 0) groups.push([]);
          groups[groups.length - 1].push(d);
        }
      } else for (const d of days) groups.push([d]);
      const monthTicks = days.length > 45;
      let lastMonth = -1;
      buckets = groups.map((g, gi) => {
        const total = g.reduce((a, d) => a + metricOf(d, metric), 0);
        const merged = { byModel: new Map<number, number>() };
        for (const d of g) for (const [m, v] of d.byModel) merged.byModel.set(m, (merged.byModel.get(m) ?? 0) + v);
        const start = g[0].day;
        const end = g[g.length - 1].day;
        let label = "";
        const date = new Date(start);
        if (monthTicks) {
          if (date.getMonth() !== lastMonth && (weekly || date.getDate() <= 7)) {
            label = date.toLocaleDateString("en-US", date.getMonth() === 0 || gi === 0 ? { month: "short", year: "2-digit" } : { month: "short" });
            lastMonth = date.getMonth();
          }
        } else {
          const every = Math.ceil(groups.length / 8);
          if (gi % every === 0) label = fmtDay(start);
        }
        return {
          start,
          end,
          total,
          parts: splitParts(merged, total),
          label,
          tip: weekly ? `Week of ${fmtDay(start, { month: "short", day: "numeric", year: "numeric" })}` : fmtDay(start, { weekday: "short", month: "short", day: "numeric", year: "numeric" }),
        };
      });
    }

    const max = Math.max(...buckets.map((b) => b.total), 0);
    const niceMax = niceCeil(max || 1);
    const n = buckets.length;
    const cw = W - pad.l - pad.r;
    const ch = H - pad.t - pad.b;
    const step = cw / Math.max(1, n);
    const gap = step > 6 ? 2 : step > 3 ? 1 : 0.5;
    const bw = Math.max(1, step - gap);
    const y = (v: number) => pad.t + ch - (v / niceMax) * ch;
    const rad = Math.min(4, bw / 2);

    // Grid + y labels (3 lines, recessive).
    let g = "";
    for (let i = 0; i <= 3; i++) {
      const v = (niceMax / 3) * i;
      const yy = y(v);
      g += `<line x1="${pad.l}" x2="${W - pad.r + 6}" y1="${yy}" y2="${yy}" class="st-grid-line${i === 0 ? " base" : ""}"/>`;
      if (i > 0) g += `<text x="${W - pad.r + 10}" y="${yy + 4}" class="st-axis">${fmtMetric(v, metric)}</text>`;
    }

    // Bars: segments stacked bottom-up in slot order, rounded top only.
    let bars = "";
    const slots = [0, 1, 2, 3, 4, OTHER];
    buckets.forEach((b, i) => {
      if (b.total <= 0) return;
      const x = pad.l + i * step + gap / 2;
      const delay = animateBars && !reduceMotion() ? Math.min(380, i * (380 / Math.max(1, n))) : 0;
      let segs = "";
      if (stackable && b.parts.size) {
        let acc = 0;
        const present = slots.filter((k) => (b.parts.get(k) ?? 0) > 0);
        present.forEach((k, j) => {
          const v = b.parts.get(k)!;
          const y0 = y(acc);
          const y1 = y(acc + v);
          acc += v;
          const h = Math.max(0, y0 - y1 - (j < present.length - 1 ? 0 : 0));
          const top = j === present.length - 1;
          const color = k === OTHER ? "var(--st-other)" : (isLightTheme() ? SERIES_LIGHT : SERIES_DARK)[k];
          // 1px surface gap between stacked segments.
          const hh = Math.max(0, h - (j > 0 ? 1 : 0));
          segs += top ? roundedTop(x, y1, bw, hh, rad, color) : `<rect x="${x}" y="${y1 + (j > 0 ? 0 : 0)}" width="${bw}" height="${hh}" fill="${color}"/>`;
        });
      } else {
        const y1 = y(b.total);
        segs = roundedTop(x, y1, bw, y(0) - y1, rad, "var(--accent)");
      }
      bars += `<g class="st-bar-g" style="animation-delay:${delay}ms">${segs}</g>`;
    });

    // Hit targets wider than the marks.
    let hits = "";
    buckets.forEach((_, i) => {
      hits += `<rect class="st-hit" data-i="${i}" x="${pad.l + i * step}" y="${pad.t}" width="${step}" height="${ch + pad.b}"/>`;
    });

    let xl = "";
    buckets.forEach((b, i) => {
      if (b.label) xl += `<text x="${pad.l + i * step + step / 2}" y="${H - 6}" class="st-axis" text-anchor="${i === 0 ? "start" : "middle"}">${esc(b.label)}</text>`;
    });

    host.innerHTML = `<svg class="st-svg${animateBars ? " grow" : ""}" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
      ${g}${bars}<line class="st-cursor" x1="0" x2="0" y1="${pad.t}" y2="${pad.t + ch}"/>${xl}${hits}</svg>`;

    // Head + legend.
    const metricWord = metric === "cost" ? "cost" : metric === "tokens" ? "tokens" : "prompts";
    const per = singleDay ? "Hourly" : n && buckets[0].start !== buckets[0].end ? "Weekly" : "Daily";
    $(".st-trend h3").textContent = `${per} ${metricWord}`;
    const peak = buckets.reduce((a, b) => (b.total > a.total ? b : a), buckets[0] ?? { total: 0, tip: "" } as Bucket);
    $(".st-trend .st-card-head p").textContent =
      peak && peak.total > 0 ? `Peak ${fmtMetric(peak.total, metric)} · ${peak.tip}${singleDay ? "" : " — click a bar to zoom in"}` : "No activity in this range";
    const legend = $(".st-trend .st-legend");
    if (stackable) {
      const seen = new Set<number>();
      for (const b of buckets) for (const k of b.parts.keys()) seen.add(k);
      const pal = isLightTheme() ? SERIES_LIGHT : SERIES_DARK;
      legend.innerHTML = slots
        .filter((k) => seen.has(k))
        .map((k) => {
          const name = k === OTHER ? "Other" : modelName(s.raw.models[s.modelRank[k]].name);
          return `<span><i style="background:${k === OTHER ? "var(--st-other)" : pal[k]}"></i>${esc(name)}</span>`;
        })
        .join("");
    } else legend.innerHTML = "";

    // Hover + click.
    const svg = host.querySelector("svg")!;
    const cursor = svg.querySelector<SVGLineElement>(".st-cursor")!;
    svg.addEventListener("pointermove", (e) => {
      const t = (e.target as Element).closest(".st-hit") as SVGRectElement | null;
      if (!t) return hideTip();
      const i = Number(t.dataset.i);
      const b = buckets[i];
      const cx = pad.l + i * step + step / 2;
      cursor.setAttribute("x1", String(cx));
      cursor.setAttribute("x2", String(cx));
      cursor.classList.add("on");
      const pal = isLightTheme() ? SERIES_LIGHT : SERIES_DARK;
      const parts = [...b.parts.entries()].filter(([, v]) => v > 0).sort((a, z) => z[1] - a[1]);
      const lines = parts
        .slice(0, 6)
        .map(([k, v]) => {
          const name = k === OTHER ? "Other models" : modelName(s.raw.models[s.modelRank[k]].name);
          return `<div class="st-tip-row"><i style="background:${k === OTHER ? "var(--st-other)" : pal[k]}"></i><span>${esc(name)}</span><b>${fmtMetric(v, metric)}</b></div>`;
        })
        .join("");
      showTip(`<div class="st-tip-head">${esc(b.tip)}</div><div class="st-tip-total">${fmtMetric(b.total, metric)}</div>${lines}`, e.clientX, e.clientY);
    });
    svg.addEventListener("pointerleave", () => {
      hideTip();
      cursor.classList.remove("on");
    });
    svg.addEventListener("click", (e) => {
      const t = (e.target as Element).closest(".st-hit") as SVGRectElement | null;
      if (!t || singleDay) return;
      const b = buckets[Number(t.dataset.i)];
      if (b.total <= 0) return;
      hideTip();
      update({ range: "custom", from: b.start, to: b.end });
    });
    void colorOf;
  }

  // ---------------------------------------------------------------- projects
  const zero: Totals = { cost: 0, tokens: 0, freshTokens: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, msgs: 0, prompts: 0, tools: 0 };

  function paintProjects(s: Stats, sl: Slice): void {
    const m = view.metric;
    const entries = [...sl.byProject.entries()].filter(([, t]) => metricOf(t, m) > 0).sort((a, b) => metricOf(b[1], m) - metricOf(a[1], m));
    const total = metricOf(sl.totals, m) || 1;
    const top = entries.slice(0, 7);
    const rest = entries.slice(7);
    const max = top.length ? metricOf(top[0][1], m) : 1;
    const sessionsBy = new Map<number, number>();
    for (const x of sl.sessions) sessionsBy.set(x.project, (sessionsBy.get(x.project) ?? 0) + 1);
    $(".st-projects .st-card-head p").textContent = entries.length ? `${entries.length} project${entries.length === 1 ? "" : "s"}` : "";
    const row = (i: number | null, name: string, path: string, v: number, sessions: number, k: number) => {
      const on = i !== null && view.projects.includes(projectKey(s, i));
      return `<button type="button" class="st-rank-row${on ? " on" : ""}" ${i !== null ? `data-p="${i}"` : "disabled"} title="${esc(path)}" style="--w:${Math.max(1.5, (v / max) * 100)}%;--d:${k * 35}ms">
        <span class="st-rank-name">${esc(name)}<small>${sessions ? `${sessions} session${sessions === 1 ? "" : "s"}` : ""}</small></span>
        <span class="st-rank-val">${fmtMetric(v, m)}<small>${((v / total) * 100).toFixed(v / total < 0.1 ? 1 : 0)}%</small></span>
        <span class="st-rank-track"><span class="st-rank-fill"></span></span>
      </button>`;
    };
    const rows = top.map(([i, t], k) => row(i, s.raw.projects[i].name, s.raw.projects[i].path, metricOf(t, m), sessionsBy.get(i) ?? 0, k));
    if (rest.length) {
      const v = rest.reduce((a, [, t]) => a + metricOf(t, m), 0);
      rows.push(row(null, `${rest.length} more`, "", v, 0, top.length));
    }
    const box = $(".st-projects .st-rank");
    box.innerHTML = rows.join("") || `<div class="st-none">Nothing in this range</div>`;
    box.onclick = (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>("[data-p]");
      if (b) update({ projects: toggleIn(view.projects, projectKey(s, Number(b.dataset.p))) }, { bars: true });
    };
  }

  // ---------------------------------------------------------------- models ring
  function paintModels(s: Stats, sl: Slice): void {
    // Prompts have no model, so the ring always shows cost (or tokens).
    const m: Metric = view.metric === "prompts" ? "cost" : view.metric;
    const { slotOf } = seriesFor(s);
    const pal = isLightTheme() ? SERIES_LIGHT : SERIES_DARK;
    const bySlot = new Map<number, { v: number; models: number[] }>();
    for (const [mi, t] of sl.byModel) {
      const v = metricOf(t, m) || (m === "cost" ? t.tokens * 1e-12 : 0);
      if (v <= 0) continue;
      const k = slotOf(mi);
      const e = bySlot.get(k) ?? { v: 0, models: [] };
      e.v += v;
      e.models.push(mi);
      bySlot.set(k, e);
    }
    const order = [0, 1, 2, 3, 4, OTHER].filter((k) => bySlot.has(k)).sort((a, b) => bySlot.get(b)!.v - bySlot.get(a)!.v);
    const total = order.reduce((a, k) => a + bySlot.get(k)!.v, 0);
    $(".st-models .st-card-head p").textContent = view.metric === "prompts" ? "Share of cost" : `Share of ${m === "cost" ? "cost" : "tokens"}`;
    const wrap = $(".st-models .st-ring-wrap");
    if (!total) {
      wrap.innerHTML = `<div class="st-none">Nothing in this range</div>`;
      return;
    }
    const R = 62;
    const SW = 14;
    const C = 2 * Math.PI * R;
    let acc = 0;
    const gapLen = order.length > 1 ? 3 : 0;
    const arcs = order
      .map((k, j) => {
        const v = bySlot.get(k)!.v;
        const len = (v / total) * C;
        const dash = Math.max(0.01, len - gapLen);
        const color = k === OTHER ? "var(--st-other)" : pal[k];
        const a = `<circle class="st-arc" data-k="${k}" r="${R}" cx="80" cy="80" fill="none" stroke="${color}" stroke-width="${SW}"
          stroke-dasharray="${dash} ${C - dash}" stroke-dashoffset="${-acc}" style="--len:${dash};--d:${j * 70}ms"/>`;
        acc += len;
        return a;
      })
      .join("");
    const lead = order[0];
    const leadName = lead === OTHER ? "Other" : modelName(s.raw.models[s.modelRank[lead]].name);
    const name = (k: number) => {
      if (k === OTHER) {
        const ms = bySlot.get(k)!.models;
        return ms.length === 1 ? modelName(s.raw.models[ms[0]].name) : `${ms.length} other models`;
      }
      return modelName(s.raw.models[s.modelRank[k]].name);
    };
    const harnessOf = (k: number) => (k === OTHER ? "" : harnessName(s.raw.models[s.modelRank[k]].harness));
    wrap.innerHTML = `
      <svg class="st-ring" viewBox="0 0 160 160" width="160" height="160">
        <circle r="${R}" cx="80" cy="80" fill="none" class="st-ring-track" stroke-width="${SW}"/>
        <g transform="rotate(-90 80 80)">${arcs}</g>
      </svg>
      <div class="st-ring-center"><b>${Math.round((bySlot.get(lead)!.v / total) * 100)}%</b><span>${esc(leadName)}</span></div>
      <div class="st-ring-legend">
        ${order
          .map((k) => {
            const v = bySlot.get(k)!.v;
            const single = k !== OTHER ? s.modelRank[k] : bySlot.get(k)!.models.length === 1 ? bySlot.get(k)!.models[0] : null;
            const on = single !== null && view.models.includes(modelKey(s, single));
            return `<button type="button" class="st-ring-row${on ? " on" : ""}" data-k="${k}" ${single !== null ? `data-m="${single}"` : ""}>
              <i style="background:${k === OTHER ? "var(--st-other)" : pal[k]}"></i>
              <span>${esc(name(k))}<small>${esc(harnessOf(k))}</small></span>
              <b>${fmtMetric(v, m)}</b><em>${((v / total) * 100).toFixed(0)}%</em>
            </button>`;
          })
          .join("")}
      </div>`;
    const center = wrap.querySelector<HTMLElement>(".st-ring-center")!;
    const setCenter = (k: number | null) => {
      const kk = k ?? lead;
      center.innerHTML = `<b>${Math.round((bySlot.get(kk)!.v / total) * 100)}%</b><span>${esc(name(kk))}</span>`;
      wrap.querySelectorAll<SVGElement>(".st-arc").forEach((a) => a.classList.toggle("dim", k !== null && a.dataset.k !== String(k)));
      wrap.querySelectorAll<HTMLElement>(".st-ring-row").forEach((r) => r.classList.toggle("dim", k !== null && r.dataset.k !== String(k)));
    };
    wrap.addEventListener("pointerover", (e) => {
      const t = (e.target as Element).closest<HTMLElement | SVGElement>("[data-k]");
      setCenter(t ? Number((t as HTMLElement).dataset.k) : null);
    });
    wrap.addEventListener("pointerleave", () => setCenter(null));
    wrap.addEventListener("click", (e) => {
      const t = (e.target as Element).closest<HTMLElement>("[data-m]");
      if (t) update({ models: toggleIn(view.models, modelKey(s, Number(t.dataset.m))) }, { bars: true });
    });
  }

  // ---------------------------------------------------------------- heatmap
  function paintHeat(s: Stats): void {
    // Last 53 weeks ending this week, honoring every filter but the dates.
    const f = filter(s, { from: null, to: null });
    const today = localMidnight(Date.now());
    const endWeekStart = addDays(today, -((new Date(today).getDay() + 6) % 7));
    const start = addDays(endWeekStart, -52 * 7);
    const sl = slice(s, { ...f, from: start, to: today });
    const m = view.metric;
    const byDay = new Map(sl.days.map((d) => [d.day, metricOf(d, m)]));
    const vals = [...byDay.values()].filter((v) => v > 0).sort((a, b) => a - b);
    // Quantile steps so one monster day doesn't flatten the rest.
    const q = (p: number) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] ?? 0;
    const steps = [q(0.25), q(0.5), q(0.75), q(0.93)];
    const level = (v: number) => (v <= 0 ? 0 : v <= steps[0] ? 1 : v <= steps[1] ? 2 : v <= steps[2] ? 3 : v <= steps[3] ? 4 : 5);
    const b = bounds();
    const cell = 14;
    const gap = 4;
    let cells = "";
    let months = "";
    let lastMonth = -1;
    for (let w = 0; w < 53; w++) {
      const ws = addDays(start, w * 7);
      const md = new Date(ws);
      if (md.getMonth() !== lastMonth) {
        if (w < 51) months += `<text x="${30 + w * (cell + gap)}" y="10" class="st-axis">${md.toLocaleDateString("en-US", { month: "short" })}</text>`;
        lastMonth = md.getMonth();
      }
      for (let d = 0; d < 7; d++) {
        const day = addDays(ws, d);
        if (day > today) continue;
        const v = byDay.get(day) ?? 0;
        const inSel = (b.from === null || day >= b.from) && (b.to === null || day <= b.to);
        cells += `<rect class="st-cell l${level(v)}${inSel ? "" : " out"}" data-day="${day}" x="${30 + w * (cell + gap)}" y="${18 + d * (cell + gap)}" width="${cell}" height="${cell}" rx="3.5"/>`;
      }
    }
    const dayLabels = ["Mon", "", "Wed", "", "Fri", "", ""]
      .map((l, d) => (l ? `<text x="0" y="${18 + d * (cell + gap) + 11}" class="st-axis">${l}</text>` : ""))
      .join("");
    const width = 30 + 53 * (cell + gap);
    const body = $(".st-heat-body");
    body.innerHTML = `<svg class="st-heatmap" viewBox="0 0 ${width} ${18 + 7 * (cell + gap)}" width="${width}" height="${18 + 7 * (cell + gap)}">${months}${dayLabels}${cells}</svg>`;
    $(".st-heat .st-card-head p").textContent = `${sl.activeDays} active days in the last 12 months`;
    $(".st-heat-key").innerHTML = `<span>Less</span>${[0, 1, 2, 3, 4, 5].map((l) => `<i class="st-cell-key l${l}"></i>`).join("")}<span>More</span>`;
    const svg = body.querySelector("svg")!;
    svg.addEventListener("pointermove", (e) => {
      const t = (e.target as Element).closest<SVGRectElement>(".st-cell");
      if (!t) return hideTip();
      const day = Number(t.dataset.day);
      const v = byDay.get(day) ?? 0;
      showTip(
        `<div class="st-tip-head">${fmtDay(day, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}</div><div class="st-tip-total">${v > 0 ? fmtMetric(v, m) : "No activity"}</div>`,
        e.clientX,
        e.clientY
      );
    });
    svg.addEventListener("pointerleave", hideTip);
    svg.addEventListener("click", (e) => {
      const t = (e.target as Element).closest<SVGRectElement>(".st-cell");
      if (!t || !(byDay.get(Number(t.dataset.day)) ?? 0)) return;
      hideTip();
      update({ range: "custom", from: Number(t.dataset.day), to: Number(t.dataset.day) });
    });
  }

  // ---------------------------------------------------------------- clock wheel
  function paintClock(sl: Slice): void {
    const m = view.metric;
    const vals = sl.hourOfDay.map((t) => metricOf(t, m));
    const max = Math.max(...vals);
    const body = $(".st-clock-body");
    if (max <= 0) {
      body.innerHTML = `<div class="st-none">Nothing in this range</div>`;
      $(".st-clock .st-card-head p").textContent = "";
      return;
    }
    const peak = vals.indexOf(max);
    const cx = 90;
    const cy = 90;
    const r0 = 34;
    const r1 = 84;
    let wedges = "";
    for (let h = 0; h < 24; h++) {
      const v = vals[h];
      const len = v > 0 ? 4 + ((r1 - r0 - 4) * Math.sqrt(v / max)) : 0;
      const a0 = ((h / 24) * 360 - 90 + 1.6) * (Math.PI / 180);
      const a1 = (((h + 1) / 24) * 360 - 90 - 1.6) * (Math.PI / 180);
      const ro = r0 + Math.max(len, 1.5);
      const p = (r: number, a: number) => `${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`;
      const path = `M ${p(r0, a0)} L ${p(ro, a0)} A ${ro} ${ro} 0 0 1 ${p(ro, a1)} L ${p(r0, a1)} A ${r0} ${r0} 0 0 0 ${p(r0, a0)} Z`;
      wedges += `<path class="st-wedge${h === peak ? " peak" : ""}${v <= 0 ? " empty" : ""}" data-h="${h}" d="${path}" style="--d:${h * 18}ms"/>`;
    }
    const ticks = [0, 6, 12, 18]
      .map((h) => {
        const a = ((h / 24) * 360 - 90) * (Math.PI / 180);
        const r = r0 - 10;
        return `<text class="st-axis" x="${cx + r * Math.cos(a)}" y="${cy + r * Math.sin(a) + 3.5}" text-anchor="middle">${h}</text>`;
      })
      .join("");
    const wk = sl.weekday.map((t) => metricOf(t, m));
    const wmax = Math.max(...wk, 1);
    const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const busiest = wk.indexOf(Math.max(...wk));
    body.innerHTML = `
      <div class="st-clock-wheel">
        <svg viewBox="0 0 180 180" width="180" height="180">${wedges}${ticks}</svg>
      </div>
      <div class="st-clock-side">
        <div class="st-persona"><span>Peak hour</span><b>${hourLabel(peak)}</b><em>${persona(peak)}</em></div>
        <div class="st-week">
          ${wk
            .map(
              (v, i) => `<div class="st-week-col${i === busiest ? " peak" : ""}" title="${names[i]}: ${fmtMetric(v, m)}">
              <span class="st-week-bar" style="--h:${Math.max(4, (v / wmax) * 100)}%"></span><small>${names[i][0]}</small></div>`
            )
            .join("")}
        </div>
      </div>`;
    $(".st-clock .st-card-head p").textContent = `Busiest on ${names[busiest]}s`;
    const svg = body.querySelector("svg")!;
    svg.addEventListener("pointermove", (e) => {
      const t = (e.target as Element).closest<SVGPathElement>(".st-wedge");
      if (!t) return hideTip();
      const h = Number(t.dataset.h);
      showTip(`<div class="st-tip-head">${hourLabel(h)}–${hourLabel((h + 1) % 24)}</div><div class="st-tip-total">${fmtMetric(vals[h], m)}</div>`, e.clientX, e.clientY);
    });
    svg.addEventListener("pointerleave", hideTip);
  }

  // ---------------------------------------------------------------- sessions
  function paintSessions(s: Stats, sl: Slice): void {
    const m = view.metric;
    const val = (x: Slice["sessions"][number]) => (m === "cost" ? x.cost : m === "tokens" ? x.tokens : x.prompts);
    const top = [...sl.sessions].sort((a, b) => val(b) - val(a)).slice(0, 6).filter((x) => val(x) > 0);
    $(".st-sessions .st-card-head p").textContent = sl.sessions.length ? `${sl.sessions.length.toLocaleString("en-US")} sessions in this range` : "";
    const max = top.length ? val(top[0]) : 1;
    $(".st-session-list").innerHTML =
      top
        .map((x, i) => {
          const p = s.raw.projects[x.project];
          const model = s.raw.models[x.model];
          return `<div class="st-session" style="--w:${(val(x) / max) * 100}%;--d:${i * 40}ms">
            <span class="st-session-rank">${i + 1}</span>
            <div class="st-session-main">
              <div class="st-session-title">${esc(x.title || "Untitled session")}</div>
              <div class="st-session-meta">${esc(p?.name ?? "")} · ${esc(model ? modelName(model.name) : harnessName(s.raw.harnesses[x.harness]))} · ${fmtDay(x.start, { month: "short", day: "numeric", year: "numeric" })} · ${fmtDuration(x.end - x.start)} · ${x.prompts} prompt${x.prompts === 1 ? "" : "s"}</div>
              <span class="st-session-track"><span></span></span>
            </div>
            <b class="st-session-val">${fmtMetric(val(x), m)}</b>
          </div>`;
        })
        .join("") || `<div class="st-none">Nothing in this range</div>`;
  }

  // ---------------------------------------------------------------- loading
  /** Rescans transcripts. `quiet` (the periodic refresh) repaints without
   *  replaying the charts' entrance animations; only changed numbers move. */
  async function refresh(quiet = false): Promise<void> {
    if (loading) return;
    loading = true;
    el.classList.add("st-refreshing");
    paintUpdated();
    if (!stats) paint();
    const hadStats = !!stats;
    try {
      stats = await loadStats();
      error = null;
      animateBars = !hadStats;
    } catch (e) {
      if (!hadStats) error = `Couldn't read usage: ${String(e)}`;
    } finally {
      loading = false;
      el.classList.remove("st-refreshing");
      el.classList.toggle("st-quiet", quiet && hadStats);
      paint();
    }
  }

  // ---------------------------------------------------------------- live
  // While the tab is on screen the numbers follow new agent activity: a
  // rescan every two minutes (incremental, a fraction of a second), and one
  // when the window comes back into focus after a while away.
  const LIVE_MS = 120_000;
  const isShown = () => el.isConnected && el.offsetParent !== null && document.visibilityState === "visible";
  const stale = () => !stats || Date.now() - stats.raw.generated_at > LIVE_MS - 5_000;
  window.setInterval(() => {
    if (isShown() && stale()) void refresh(true);
    paintUpdated();
  }, 30_000);
  window.addEventListener("focus", () => {
    if (isShown() && stats && Date.now() - stats.raw.generated_at > 60_000) void refresh(true);
  });

  function paintUpdated(): void {
    const box = $(".st-updated");
    const label = box.querySelector("span")!;
    if (loading) {
      box.classList.add("busy");
      label.textContent = stats ? "Updating…" : "Reading transcripts…";
      return;
    }
    box.classList.remove("busy");
    if (!stats) {
      label.textContent = "";
      return;
    }
    const at = stats.raw.generated_at;
    const mins = Math.floor((Date.now() - at) / 60_000);
    label.textContent = mins < 1 ? "Updated just now" : mins < 60 ? `Updated ${mins} min ago` : `Updated ${new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
    box.title = `Last scan ${new Date(at).toLocaleString("en-US")} · refreshes every 2 minutes while open`;
  }

  paint();
  return {
    el,
    /** Called when the tab is shown: paints cached data, then rescans. */
    refresh: () => {
      animateBars = true;
      el.classList.remove("st-quiet");
      paint();
      void refresh();
    },
  };
}

function niceCeil(v: number): number {
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  for (const k of [1, 1.5, 2, 3, 4, 5, 6, 8, 10]) if (k * exp >= v) return k * exp;
  return 10 * exp;
}

function roundedTop(x: number, y: number, w: number, h: number, r: number, fill: string): string {
  if (h <= 0) return "";
  const rr = Math.min(r, h, w / 2);
  return `<path d="M${x} ${y + h}V${y + rr}Q${x} ${y} ${x + rr} ${y}H${x + w - rr}Q${x + w} ${y} ${x + w} ${y + rr}V${y + h}Z" fill="${fill}"/>`;
}
