import { addDays, fmtCompact, fmtMoney, type Slice } from "./statsData";
import { countUp } from "./statsTab";

/** The once-a-year "your Recap is ready" card shown on launch: a teaser of
 *  the year with Play / Open Stats / Not now. Dismissing it leaves an Inbox
 *  item behind, so it's never lost and never shown twice. */

export interface RecapPopupHandlers {
  onPlay(year: number): void;
  onOpenStats(): void;
  /** Closed without playing (Not now, ×, Esc or a click outside). */
  onDismiss(year: number): void;
}

function strip(year: number, sl: Slice): string {
  // One cell per week of the year, height by that week's prompts.
  const start = new Date(year, 0, 1).getTime();
  const weeks = new Array(53).fill(0);
  for (const d of sl.days) {
    const w = Math.floor((d.day - start) / (7 * 86_400_000));
    if (w >= 0 && w < 53) weeks[w] += d.prompts || d.msgs;
  }
  const max = Math.max(...weeks, 1);
  const today = Date.now();
  return weeks
    .map((v, i) => {
      const future = addDays(start, i * 7) > today;
      const h = v > 0 ? 18 + 82 * Math.sqrt(v / max) : 8;
      return `<i class="${future ? "future" : v > 0 ? "on" : ""}" style="--h:${h}%;--d:${i * 9}ms"></i>`;
    })
    .join("");
}

export function createRecapPopup(handlers: RecapPopupHandlers) {
  const el = document.createElement("div");
  el.className = "rp";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  el.setAttribute("aria-labelledby", "rp-title");
  document.body.appendChild(el);
  let year = 0;

  function close(played: boolean): void {
    if (!el.classList.contains("visible")) return;
    el.classList.add("leaving");
    window.setTimeout(() => {
      el.classList.remove("visible", "leaving");
      el.innerHTML = "";
    }, 220);
    if (!played) handlers.onDismiss(year);
  }

  el.addEventListener("pointerdown", (e) => {
    if (e.target === el) close(false);
  });
  window.addEventListener(
    "keydown",
    (e) => {
      if (!el.classList.contains("visible")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(false);
      }
    },
    true
  );

  return {
    isOpen: () => el.classList.contains("visible"),
    show(y: number, sl: Slice): void {
      year = y;
      const t = sl.totals;
      el.innerHTML = `
        <div class="rp-card">
          <div class="rp-glow" aria-hidden="true"><i></i><i></i></div>
          <button type="button" class="rp-x" aria-label="Close" title="Not now (Esc)"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
          <div class="rp-eyebrow"><span class="rp-new">New</span>Stats &amp; Recap</div>
          <h2 id="rp-title">Your ${y} with agents<br/>is ready.</h2>
          <p class="rp-lead">A one-minute look back at everything you built, plus a new Stats tab that keeps counting.</p>
          <div class="rp-stats">
            <div><b data-n="${t.prompts}">0</b><span>prompts</span></div>
            <div><b data-n="${t.tokens}" data-f="c">0</b><span>tokens</span></div>
            <div><b data-n="${sl.activeDays}">0</b><span>active days</span></div>
          </div>
          <div class="rp-strip" aria-hidden="true">${strip(y, sl)}</div>
          <div class="rp-actions">
            <button type="button" class="rp-play"><svg viewBox="0 0 12 12" width="11" height="11"><path d="M3.5 2.2v7.6L9.8 6z" fill="currentColor"/></svg>Play my Recap</button>
            <button type="button" class="rp-stats-btn">Open Stats</button>
            <button type="button" class="rp-later">Not now</button>
          </div>
          <div class="rp-foot">${t.cost > 0 ? `${fmtMoney(t.cost)} of AI work at API prices · ` : ""}You can replay it any time from Settings → Stats.</div>
        </div>`;
      el.classList.add("visible");
      el.querySelectorAll<HTMLElement>(".rp-stats b").forEach((b, i) => {
        const n = Number(b.dataset.n);
        const fmt = b.dataset.f === "c" ? fmtCompact : (v: number) => Math.round(v).toLocaleString("en-US");
        window.setTimeout(() => countUp(b, n, fmt, 1300), 380 + i * 90);
      });
      el.querySelector(".rp-play")!.addEventListener("click", () => {
        close(true);
        handlers.onPlay(year);
      });
      el.querySelector(".rp-stats-btn")!.addEventListener("click", () => {
        close(true);
        handlers.onOpenStats();
      });
      el.querySelector(".rp-later")!.addEventListener("click", () => close(false));
      el.querySelector(".rp-x")!.addEventListener("click", () => close(false));
      requestAnimationFrame(() => el.querySelector<HTMLElement>(".rp-play")?.focus({ preventScroll: true }));
    },
  };
}
