import {
  addDays,
  fmtCompact,
  fmtMoney,
  harnessName,
  loadStats,
  cachedStats,
  localMidnight,
  modelName,
  slice,
  type Slice,
  type Stats,
} from "./statsData";
import { countUp, persona } from "./statsTab";

/** The yearly Recap: a short full-screen story of the year's agent work.
 *  Space/→ next, ← back, Esc closes; slides advance on their own unless the
 *  pointer holds them. */

const SLIDE_MS = 6500;
/** ~587k words ≈ 780k tokens. */
const WAR_AND_PEACE_TOKENS = 780_000;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

interface Facts {
  year: number;
  sl: Slice;
  prompts: number;
  tokens: number;
  cost: number;
  activeDays: number;
  perDay: number;
  cacheShare: number;
  topProjects: { name: string; v: number }[];
  topModels: { name: string; harness: string; share: number }[];
  harnessSplit: { name: string; share: number }[];
  peakHour: number;
  hourVals: number[];
  busiestDay: { day: number; prompts: number; cost: number } | null;
  busiestMonth: { month: number; cost: number } | null;
  streak: Slice["longestStreak"];
  sessions: number;
  longestSession: { title: string; ms: number } | null;
  topTool: { name: string; n: number } | null;
  days: Map<number, number>;
}

function facts(s: Stats, year: number): Facts {
  const from = new Date(year, 0, 1).getTime();
  const to = Math.min(localMidnight(Date.now()), new Date(year, 11, 31).getTime());
  const sl = slice(s, { from, to, harnesses: new Set(), projects: new Set(), models: new Set() });
  const t = sl.totals;
  const weight = (x: { cost: number; tokens: number }) => x.cost + x.tokens * 1e-9;

  const projects = [...sl.byProject.entries()].sort((a, b) => weight(b[1]) - weight(a[1]));
  const projTotal = projects.reduce((a, [, x]) => a + weight(x), 0) || 1;
  const models = [...sl.byModel.entries()].sort((a, b) => weight(b[1]) - weight(a[1]));
  const modelTotal = models.reduce((a, [, x]) => a + weight(x), 0) || 1;
  const harnesses = [...sl.byHarness.entries()].sort((a, b) => weight(b[1]) - weight(a[1]));

  const hourVals = sl.hourOfDay.map((h) => h.prompts || h.msgs);
  const peakHour = hourVals.indexOf(Math.max(...hourVals));

  let busiestDay: Facts["busiestDay"] = null;
  for (const d of sl.days) {
    const score = d.prompts || d.msgs;
    if (!busiestDay || score > (busiestDay.prompts || 0)) busiestDay = { day: d.day, prompts: score, cost: d.cost };
  }
  const months = new Array(12).fill(0);
  for (const d of sl.days) months[new Date(d.day).getMonth()] += d.cost;
  const bm = months.indexOf(Math.max(...months));

  let longest: Facts["longestSession"] = null;
  for (const x of sl.sessions) {
    // Long-lived sessions left open for days aren't "a session"; cap at 16h.
    const ms = x.end - x.start;
    if (ms < 16 * 3_600_000 && (!longest || ms > longest.ms)) longest = { title: x.title || "Untitled session", ms };
  }
  const tools = [...sl.tools.entries()].sort((a, b) => b[1] - a[1]);

  return {
    year,
    sl,
    prompts: t.prompts,
    tokens: t.tokens,
    cost: t.cost,
    activeDays: sl.activeDays,
    perDay: sl.activeDays ? t.prompts / sl.activeDays : 0,
    cacheShare: t.tokens ? t.cacheRead / t.tokens : 0,
    topProjects: projects.slice(0, 5).map(([i, x]) => ({ name: s.raw.projects[i].name, v: weight(x) / projTotal })),
    topModels: models.slice(0, 4).map(([i, x]) => ({ name: modelName(s.raw.models[i].name), harness: harnessName(s.raw.models[i].harness), share: weight(x) / modelTotal })),
    harnessSplit: harnesses
      .map(([i, x]) => ({ name: harnessName(s.raw.harnesses[i]), share: weight(x) / modelTotal }))
      .filter((h) => h.share >= 0.01),
    peakHour,
    hourVals,
    busiestDay,
    busiestMonth: months[bm] > 0 ? { month: bm, cost: months[bm] } : null,
    streak: sl.longestStreak,
    sessions: sl.sessions.length,
    longestSession: longest,
    topTool: tools.length ? { name: s.raw.tool_names[tools[0][0]], n: tools[0][1] } : null,
    days: new Map(sl.days.map((d) => [d.day, d.prompts || d.msgs])),
  };
}

const fmtDate = (ms: number, o: Intl.DateTimeFormatOptions = { month: "long", day: "numeric" }) => new Date(ms).toLocaleDateString("en-US", o);
const monthName = (m: number) => new Date(2000, m, 1).toLocaleDateString("en-US", { month: "long" });
const pct = (v: number) => `${Math.round(v * 100)}%`;

function fmtLen(ms: number): string {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Big number markup that counts up when its slide appears. */
const num = (v: number, kind: "int" | "compact" | "money", cls = "") => `<span class="rc-num ${cls}" data-to="${v}" data-kind="${kind}">0</span>`;

function wheel(vals: number[], peak: number): string {
  const max = Math.max(...vals, 1);
  const cx = 110;
  const r0 = 40;
  const r1 = 104;
  let out = "";
  for (let h = 0; h < 24; h++) {
    const v = vals[h];
    const ro = r0 + (v > 0 ? 6 + (r1 - r0 - 6) * Math.sqrt(v / max) : 2);
    const a0 = ((h / 24) * 360 - 90 + 1.8) * (Math.PI / 180);
    const a1 = (((h + 1) / 24) * 360 - 90 - 1.8) * (Math.PI / 180);
    const p = (r: number, a: number) => `${(cx + r * Math.cos(a)).toFixed(2)} ${(cx + r * Math.sin(a)).toFixed(2)}`;
    out += `<path class="rc-wedge${h === peak ? " peak" : ""}" style="--d:${300 + h * 30}ms" d="M ${p(r0, a0)} L ${p(ro, a0)} A ${ro} ${ro} 0 0 1 ${p(ro, a1)} L ${p(r0, a1)} A ${r0} ${r0} 0 0 0 ${p(r0, a0)} Z"/>`;
  }
  return `<svg class="rc-wheel" viewBox="0 0 220 220" width="220" height="220">${out}<text x="110" y="106" text-anchor="middle" class="rc-wheel-h">${String(peak).padStart(2, "0")}:00</text><text x="110" y="124" text-anchor="middle" class="rc-wheel-s">peak hour</text></svg>`;
}

function yearGrid(f: Facts): string {
  const start = new Date(f.year, 0, 1).getTime();
  const firstWd = (new Date(start).getDay() + 6) % 7;
  const vals = [...f.days.values()].filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p: number) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] ?? 0;
  const steps = [q(0.3), q(0.6), q(0.85)];
  const end = new Date(f.year, 11, 31).getTime();
  let cells = "";
  const sz = 9;
  const g = 3;
  let i = 0;
  for (let d = start; d <= end; d = addDays(d, 1), i++) {
    const idx = i + firstWd;
    const w = Math.floor(idx / 7);
    const wd = idx % 7;
    const v = f.days.get(d) ?? 0;
    const inStreak = f.streak.len > 1 && d >= f.streak.start && d <= f.streak.end;
    const l = v <= 0 ? 0 : v <= steps[0] ? 1 : v <= steps[1] ? 2 : v <= steps[2] ? 3 : 4;
    cells += `<rect x="${w * (sz + g)}" y="${wd * (sz + g)}" width="${sz}" height="${sz}" rx="2.5" class="rc-cell l${l}${inStreak ? " streak" : ""}" style="--d:${Math.round(w * 12)}ms"/>`;
  }
  return `<svg class="rc-year" viewBox="0 0 ${53 * (sz + g)} ${7 * (sz + g)}">${cells}</svg>`;
}

function slides(f: Facts): string[] {
  const s: string[] = [];
  s.push(`
    <div class="rc-slide rc-intro">
      <div class="rc-eyebrow rc-in">OpenTerm Recap</div>
      <div class="rc-year-big rc-in">${f.year}</div>
      <p class="rc-lead rc-in">A year of building with agents.<br/>Here's what you made of it.</p>
    </div>`);

  s.push(`
    <div class="rc-slide">
      <div class="rc-eyebrow rc-in">This year you sent</div>
      <div class="rc-hero rc-in">${num(f.prompts, "int")}</div>
      <div class="rc-unit rc-in">prompts</div>
      <p class="rc-lead rc-in">That's <b>${f.perDay.toFixed(f.perDay < 10 ? 1 : 0)}</b> a day on the ${f.activeDays} days you showed up${f.sessions ? `, across <b>${f.sessions.toLocaleString("en-US")}</b> sessions` : ""}.</p>
    </div>`);

  const books = f.tokens / WAR_AND_PEACE_TOKENS;
  s.push(`
    <div class="rc-slide">
      <div class="rc-eyebrow rc-in">Your agents read and wrote</div>
      <div class="rc-hero rc-in">${num(f.tokens, "compact")}</div>
      <div class="rc-unit rc-in">tokens</div>
      <p class="rc-lead rc-in">About <b>${books >= 10 ? fmtCompact(books) : books.toFixed(1)}</b> copies of <i>War and Peace</i>.${f.cacheShare > 0.3 ? `<br/><span class="rc-soft">${pct(f.cacheShare)} were cache reads, context your agents remembered instead of re-sending.</span>` : ""}</p>
    </div>`);

  if (f.cost > 0) {
    s.push(`
    <div class="rc-slide">
      <div class="rc-eyebrow rc-in">At API prices, that's</div>
      <div class="rc-hero rc-money rc-in">${num(f.cost, "money")}</div>
      <div class="rc-unit rc-in">of AI work</div>
      <p class="rc-lead rc-in">What those tokens would cost pay-as-you-go.${f.busiestMonth ? `<br/><span class="rc-soft">Biggest month: <b>${monthName(f.busiestMonth.month)}</b>, ${fmtMoney(f.busiestMonth.cost)}.</span>` : ""}</p>
    </div>`);
  }

  if (f.topProjects.length) {
    const max = f.topProjects[0].v || 1;
    s.push(`
    <div class="rc-slide">
      <div class="rc-eyebrow rc-in">Where your year went</div>
      <h2 class="rc-title rc-in">${esc(f.topProjects[0].name)}</h2>
      <p class="rc-lead rc-in">was your #1 project, with <b>${pct(f.topProjects[0].v)}</b> of all the work.</p>
      <div class="rc-bars">
        ${f.topProjects
          .map(
            (p, i) => `<div class="rc-bar rc-in${i === 0 ? " first" : ""}" style="--w:${(p.v / max) * 100}%;--i:${i}">
            <span class="rc-bar-rank">${i + 1}</span><span class="rc-bar-name">${esc(p.name)}</span><span class="rc-bar-val">${pct(p.v)}</span>
            <span class="rc-bar-fill"></span></div>`
          )
          .join("")}
      </div>
    </div>`);
  }

  if (f.topModels.length) {
    const m = f.topModels[0];
    s.push(`
    <div class="rc-slide">
      <div class="rc-eyebrow rc-in">Your go-to model</div>
      <h2 class="rc-title rc-model rc-in">${esc(m.name)}</h2>
      <p class="rc-lead rc-in"><b>${pct(m.share)}</b> of everything ran on it, through ${esc(m.harness)}.</p>
      <div class="rc-pills rc-in">
        ${f.topModels
          .slice(1)
          .map((x) => `<span>${esc(x.name)} <b>${pct(x.share)}</b></span>`)
          .join("")}
      </div>
      ${f.harnessSplit.length > 1 ? `<p class="rc-soft rc-in">${f.harnessSplit.map((h) => `${esc(h.name)} ${pct(h.share)}`).join(" · ")}</p>` : ""}
    </div>`);
  }

  s.push(`
    <div class="rc-slide rc-split">
      <div class="rc-split-art rc-in">${wheel(f.hourVals, f.peakHour)}</div>
      <div class="rc-split-text">
        <div class="rc-eyebrow rc-in">You're a</div>
        <h2 class="rc-title rc-in">${persona(f.peakHour)}</h2>
        <p class="rc-lead rc-in">Most of your prompts landed around <b>${String(f.peakHour).padStart(2, "0")}:00</b>.</p>
        ${f.busiestDay ? `<p class="rc-soft rc-in">Busiest day: <b>${fmtDate(f.busiestDay.day, { weekday: "long", month: "long", day: "numeric" })}</b>, ${f.busiestDay.prompts.toLocaleString("en-US")} prompts.</p>` : ""}
        ${f.longestSession ? `<p class="rc-soft rc-in">Longest session: <b>${fmtLen(f.longestSession.ms)}</b> on “${esc(f.longestSession.title)}”.</p>` : ""}
      </div>
    </div>`);

  s.push(`
    <div class="rc-slide">
      <div class="rc-eyebrow rc-in">Longest streak</div>
      <div class="rc-hero rc-in">${num(f.streak.len, "int")}</div>
      <div class="rc-unit rc-in">days in a row</div>
      ${f.streak.len > 1 ? `<p class="rc-soft rc-in">${fmtDate(f.streak.start)} – ${fmtDate(f.streak.end)}. You showed up on <b>${f.activeDays}</b> days this year.</p>` : `<p class="rc-soft rc-in">You showed up on <b>${f.activeDays}</b> days this year.</p>`}
      <div class="rc-in rc-year-wrap">${yearGrid(f)}</div>
    </div>`);

  const top = f.topProjects[0]?.name ?? "—";
  const model = f.topModels[0]?.name ?? "—";
  s.push(`
    <div class="rc-slide rc-summary">
      <div class="rc-card rc-in">
        <div class="rc-card-head"><span>OpenTerm</span><b>${f.year} Recap</b></div>
        <div class="rc-card-grid">
          <div><span>Prompts</span><b>${f.prompts.toLocaleString("en-US")}</b></div>
          <div><span>Tokens</span><b>${fmtCompact(f.tokens)}</b></div>
          <div><span>API value</span><b>${fmtMoney(f.cost)}</b></div>
          <div><span>Active days</span><b>${f.activeDays}</b></div>
          <div class="wide"><span>Top project</span><b>${esc(top)}</b></div>
          <div class="wide"><span>Top model</span><b>${esc(model)}</b></div>
          <div><span>Peak hour</span><b>${String(f.peakHour).padStart(2, "0")}:00</b></div>
          <div><span>Best streak</span><b>${f.streak.len}d</b></div>
        </div>
        ${f.topTool ? `<div class="rc-card-foot">Most-used tool: <b>${esc(f.topTool.name)}</b> · ${f.topTool.n.toLocaleString("en-US")} calls</div>` : ""}
      </div>
      <div class="rc-actions rc-in">
        <button type="button" class="rc-btn" data-act="copy">Copy as image</button>
        <button type="button" class="rc-btn ghost" data-act="replay">Replay</button>
        <button type="button" class="rc-btn ghost" data-act="close">Done</button>
      </div>
    </div>`);
  return s;
}

/** Draws the summary card for sharing (1080×1350, the Instagram portrait size). */
async function cardImage(f: Facts): Promise<Blob | null> {
  const W = 1080;
  const H = 1350;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d");
  if (!g) return null;
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue("--accent").trim() || "#4fc3f7";
  const bg = g.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#0b0d14");
  bg.addColorStop(1, "#141a2a");
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  const glow = g.createRadialGradient(W * 0.8, H * 0.1, 0, W * 0.8, H * 0.1, W * 0.8);
  glow.addColorStop(0, accent + "55");
  glow.addColorStop(1, "transparent");
  g.fillStyle = glow;
  g.fillRect(0, 0, W, H);
  const font = (w: number, s: number) => `${w} ${s}px "Segoe UI Variable Display", "Segoe UI", sans-serif`;
  g.fillStyle = "#9aa0ae";
  g.font = font(600, 34);
  g.fillText("OpenTerm", 90, 140);
  g.fillStyle = "#ffffff";
  g.font = font(700, 120);
  g.fillText(`${f.year} Recap`, 84, 270);

  const cells: [string, string][] = [
    ["Prompts", f.prompts.toLocaleString("en-US")],
    ["Tokens", fmtCompact(f.tokens)],
    ["API value", fmtMoney(f.cost)],
    ["Active days", String(f.activeDays)],
    ["Top project", f.topProjects[0]?.name ?? "—"],
    ["Top model", f.topModels[0]?.name ?? "—"],
    ["Peak hour", `${String(f.peakHour).padStart(2, "0")}:00`],
    ["Best streak", `${f.streak.len} days`],
  ];
  const fit = (text: string, max: number, size: number) => {
    let s = size;
    g.font = font(700, s);
    while (g.measureText(text).width > max && s > 30) g.font = font(700, (s -= 4));
    return text;
  };
  cells.forEach(([label, value], i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const x = 90 + col * 470;
    const y = 400 + row * 210;
    g.fillStyle = "rgba(255,255,255,0.06)";
    g.beginPath();
    g.roundRect(x - 24, y - 64, 440, 180, 32);
    g.fill();
    g.fillStyle = "#9aa0ae";
    g.font = font(500, 30);
    g.fillText(label, x, y - 6);
    g.fillStyle = i === 0 ? accent : "#ffffff";
    fit(value, 390, 64);
    g.fillText(value, x, y + 72);
  });
  g.fillStyle = "#646b7a";
  g.font = font(500, 28);
  g.fillText("openterm.app", 90, H - 70);
  return new Promise((r) => c.toBlob((b) => r(b), "image/png"));
}

export function createRecap() {
  const el = document.createElement("div");
  el.className = "rc";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  el.setAttribute("aria-label", "Year recap");
  el.innerHTML = `
    <div class="rc-bg" aria-hidden="true"><i class="b1"></i><i class="b2"></i><i class="b3"></i></div>
    <div class="rc-progress"></div>
    <button type="button" class="rc-close" aria-label="Close recap" title="Close (Esc)"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg></button>
    <div class="rc-stage"></div>
    <div class="rc-hint">Space or → to continue · hold to pause</div>`;
  document.body.appendChild(el);

  const stage = el.querySelector<HTMLElement>(".rc-stage")!;
  const progress = el.querySelector<HTMLElement>(".rc-progress")!;
  let deck: string[] = [];
  let f: Facts | null = null;
  let index = 0;
  let timer = 0;
  let started = 0;
  let elapsed = 0;
  let paused = false;
  let raf = 0;

  function show(i: number, dir = 1): void {
    index = Math.max(0, Math.min(deck.length - 1, i));
    stage.innerHTML = deck[index];
    const slide = stage.firstElementChild as HTMLElement;
    slide.classList.add(dir >= 0 ? "fwd" : "back");
    slide.querySelectorAll<HTMLElement>(".rc-in").forEach((n, k) => n.style.setProperty("--k", String(k)));
    slide.querySelectorAll<HTMLElement>(".rc-num").forEach((n) => {
      const to = Number(n.dataset.to);
      const kind = n.dataset.kind;
      const fmt = kind === "money" ? (v: number) => fmtMoney(v) : kind === "compact" ? fmtCompact : (v: number) => Math.round(v).toLocaleString("en-US");
      n.dataset.v = "0";
      window.setTimeout(() => countUp(n, to, fmt, 1400), 250);
    });
    progress.innerHTML = deck.map((_, k) => `<span class="${k < index ? "done" : ""}"><i></i></span>`).join("");
    el.classList.toggle("rc-last", index === deck.length - 1);
    elapsed = 0;
    started = performance.now();
    tick();
  }

  function tick(): void {
    cancelAnimationFrame(raf);
    const bar = progress.children[index]?.querySelector<HTMLElement>("i");
    const step = (now: number) => {
      if (!el.classList.contains("visible")) return;
      const t = paused ? elapsed : elapsed + (now - started);
      if (bar) bar.style.transform = `scaleX(${Math.min(1, t / SLIDE_MS)})`;
      if (!paused && t >= SLIDE_MS && index < deck.length - 1) {
        show(index + 1);
        return;
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  }

  function setPaused(p: boolean): void {
    if (p === paused) return;
    if (p) elapsed += performance.now() - started;
    else started = performance.now();
    paused = p;
    el.classList.toggle("paused", p);
  }

  function close(): void {
    el.classList.remove("visible");
    cancelAnimationFrame(raf);
    window.clearTimeout(timer);
    window.setTimeout(() => {
      if (!el.classList.contains("visible")) stage.innerHTML = "";
    }, 300);
  }

  // Tap left third = back, elsewhere = next; holding pauses.
  let downAt = 0;
  stage.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    downAt = performance.now();
    setPaused(true);
  });
  stage.addEventListener("pointerup", (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    setPaused(false);
    if (performance.now() - downAt > 300) return; // that was a hold
    const r = el.getBoundingClientRect();
    if (e.clientX - r.left < r.width / 3) show(index - 1, -1);
    else if (index < deck.length - 1) show(index + 1);
  });
  stage.addEventListener("click", async (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "close") close();
    else if (act === "replay") show(0, -1);
    else if (act === "copy" && f) {
      const btn = e.target as HTMLButtonElement;
      try {
        const blob = await cardImage(f);
        if (!blob) throw new Error("no canvas");
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        btn.textContent = "Copied";
      } catch {
        btn.textContent = "Couldn't copy";
      }
      window.setTimeout(() => (btn.textContent = "Copy as image"), 1800);
    }
  });
  el.querySelector(".rc-close")!.addEventListener("click", close);

  window.addEventListener(
    "keydown",
    (e) => {
      if (!el.classList.contains("visible")) return;
      if (e.key === "Escape") close();
      else if (e.key === "ArrowRight" || e.key === " " || e.key === "Enter") show(index + 1);
      else if (e.key === "ArrowLeft") show(index - 1, -1);
      else return;
      e.preventDefault();
      e.stopPropagation();
    },
    true
  );

  return {
    el,
    isOpen: () => el.classList.contains("visible"),
    async open(year: number): Promise<void> {
      el.classList.add("visible");
      paused = false;
      el.classList.remove("paused");
      let s = cachedStats();
      if (!s) {
        stage.innerHTML = `<div class="rc-slide rc-loading"><div class="rc-eyebrow">Gathering your year…</div><div class="rc-spinner"></div></div>`;
        try {
          s = await loadStats();
        } catch (err) {
          stage.innerHTML = `<div class="rc-slide"><p class="rc-lead">Couldn't read your usage: ${esc(String(err))}</p></div>`;
          return;
        }
      }
      f = facts(s, year);
      deck = slides(f);
      show(0);
    },
    close,
  };
}
