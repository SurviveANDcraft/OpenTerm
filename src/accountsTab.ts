// Settings → Accounts: every subscription saved per agent CLI, and one click
// to make another one the login that CLI uses. The backend (accounts.rs) does
// the saving and swapping; this is the list.

import { invoke } from "@tauri-apps/api/core";
import { markSvg } from "./paneIcons";
import type { ConfirmOptions } from "./confirm";
import type { UsageLimit, UsageWindow } from "./usage";
import "./accounts.css";

/** Providers whose subscriptions report a usage limit. */
const HAS_USAGE: ReadonlySet<ProviderId> = new Set<ProviderId>(["claude", "codex"]);
/** How often the limits are re-read while the page is open. The backend caches
 *  per account, so this mostly just picks up what it already knows. */
const USAGE_POLL_MS = 60_000;

function fmtDuration(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h}h ${mins % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function windowName(w: UsageWindow, fallback: string): string {
  const m = w.window_minutes;
  if (m == null) return fallback;
  if (m === 10_080) return "Week";
  if (m % 1440 === 0) return `${m / 1440}-day`;
  if (m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}

/** Red at 0% left, green at 100%: same scale as the pane pill. */
function leftColor(left: number): string {
  return `hsl(${Math.round(Math.max(0, Math.min(100, left)) * 1.4)}, 70%, 55%)`;
}

function meter(w: UsageWindow, fallback: string): HTMLElement {
  const left = Math.max(0, Math.min(100, Math.round(100 - w.used_percent)));
  const name = windowName(w, fallback);
  const m = document.createElement("div");
  m.className = "acct-meter";
  m.style.setProperty("--acct-left", `${left}%`);
  m.style.setProperty("--acct-color", leftColor(left));
  const label = document.createElement("span");
  label.className = "acct-meter-label";
  label.textContent = name;
  const bar = document.createElement("span");
  bar.className = "acct-meter-bar";
  const value = document.createElement("span");
  value.className = "acct-meter-value";
  value.textContent = `${left}% left`;
  m.append(label, bar, value);
  const resetIn = w.resets_at ? w.resets_at - Date.now() : null;
  if (resetIn != null) {
    const reset = document.createElement("span");
    reset.className = "acct-meter-reset";
    reset.textContent = resetIn > 0 ? `resets in ${fmtDuration(resetIn)}` : "resets soon";
    m.appendChild(reset);
  }
  m.title = `${name === "Week" ? "Weekly" : name} limit: ${Math.round(w.used_percent)}% used, ${left}% left`;
  return m;
}

type ProviderId = "claude" | "codex" | "gemini";

interface Account {
  id: string;
  email: string;
  plan: string;
  org: string;
  active: boolean;
  addedAt: number;
}

interface ProviderAccounts {
  provider: ProviderId;
  installed: boolean;
  accounts: Account[];
}

const PROVIDERS: Record<ProviderId, { name: string; desc: string; keywords: string }> = {
  claude: {
    name: "Claude Code",
    desc: "Claude Pro, Max, Team and Enterprise subscriptions.",
    keywords: "anthropic claude subscription login account switch usage limit",
  },
  codex: {
    name: "Codex",
    desc: "ChatGPT Plus, Pro and Business subscriptions.",
    keywords: "openai chatgpt codex subscription login account switch usage limit",
  },
  gemini: {
    name: "Gemini CLI",
    desc: "Google accounts signed in to Gemini.",
    keywords: "google gemini subscription login account switch usage limit",
  },
};

export interface AccountsTabOptions {
  confirm(opts: ConfirmOptions): Promise<boolean>;
  /** Leave settings and run a command in a new terminal pane. */
  runInTerminal(command: string): void;
}

export function createAccountsTab(opts: AccountsTabOptions) {
  const el = document.createElement("div");
  el.className = "accounts-tab";

  let data: ProviderAccounts[] = [];
  let seen = "";
  let busy = false;
  const notices = new Map<ProviderId, { text: string; tone: "ok" | "bad" | "" }>();
  /** Last usage read per `${provider}:${id}`. */
  const usage = new Map<string, UsageLimit>();
  const usageKey = (p: ProviderId, a: Account) => `${p}:${a.id}`;

  function fillUsage(box: HTMLElement, u: UsageLimit | undefined): void {
    box.replaceChildren();
    box.classList.remove("note");
    box.title = "";
    if (!u) {
      box.classList.add("note");
      box.textContent = "Checking usage…";
      return;
    }
    const windows = u.available
      ? [
          u.primary && meter(u.primary, "5h"),
          u.secondary && meter(u.secondary, "Week"),
        ].filter((x): x is HTMLElement => !!x)
      : [];
    if (!windows.length) {
      box.classList.add("note");
      box.textContent = u.error || "No usage reported for this account.";
      return;
    }
    box.append(...windows);
    if (u.error) {
      // Numbers from an earlier read, kept while a newer one can't be had.
      const stale = document.createElement("span");
      stale.className = "acct-usage-stale";
      stale.textContent = `as of ${fmtDuration(Date.now() - u.fetched_at)} ago`;
      stale.title = u.error;
      box.appendChild(stale);
    }
  }

  function paintUsage(key: string): void {
    const box = el.querySelector<HTMLElement>(`.acct-usage[data-key="${CSS.escape(key)}"]`);
    if (box) fillUsage(box, usage.get(key));
  }

  let usageRunning = false;
  let usageAgain = false;
  /** Reads every account's limits one after another (gentle on the APIs). */
  async function refreshUsage(): Promise<void> {
    if (usageRunning) {
      usageAgain = true;
      return;
    }
    usageRunning = true;
    usageAgain = false;
    try {
      for (const p of data) {
        if (!HAS_USAGE.has(p.provider)) continue;
        for (const a of p.accounts) {
          const key = usageKey(p.provider, a);
          try {
            usage.set(key, await invoke<UsageLimit>("accounts_usage", { provider: p.provider, id: a.id }));
          } catch (e) {
            const last = usage.get(key);
            usage.set(
              key,
              last?.available
                ? { ...last, error: String(e) }
                : { harness: p.provider, primary: null, secondary: null, available: false, error: String(e), fetched_at: Date.now() }
            );
          }
          paintUsage(key);
        }
      }
    } finally {
      usageRunning = false;
      if (usageAgain) void refreshUsage();
    }
  }

  function say(provider: ProviderId, text: string, tone: "ok" | "bad" | "" = ""): void {
    notices.set(provider, { text, tone });
  }

  async function run(provider: ProviderId, call: () => Promise<ProviderAccounts[] | void>): Promise<void> {
    if (busy) return;
    busy = true;
    el.classList.add("busy");
    try {
      const next = await call();
      if (next) data = next;
    } catch (e) {
      say(provider, String(e), "bad");
    } finally {
      busy = false;
      el.classList.remove("busy");
      seen = JSON.stringify(data);
      draw();
    }
  }

  function switchTo(p: ProviderAccounts, a: Account): void {
    void run(p.provider, async () => {
      const next = await invoke<ProviderAccounts[]>("accounts_switch", { provider: p.provider, id: a.id });
      say(
        p.provider,
        `Now using ${a.email}. New ${PROVIDERS[p.provider].name} sessions start on it; restart ones already running to move them over.`,
        "ok"
      );
      return next;
    });
  }

  async function remove(p: ProviderAccounts, a: Account): Promise<void> {
    const ok = await opts.confirm({
      title: `Remove ${a.email}?`,
      message: `OpenTerm forgets this ${PROVIDERS[p.provider].name} login. The subscription itself isn't affected, and you can add it again by signing in.`,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    notices.delete(p.provider);
    void run(p.provider, () => invoke<ProviderAccounts[]>("accounts_remove", { provider: p.provider, id: a.id }));
  }

  function addAccount(p: ProviderAccounts): void {
    void run(p.provider, async () => {
      const command = await invoke<string>("accounts_begin_login", { provider: p.provider });
      say(p.provider, "Finish signing in in the terminal. The new account appears here on its own.");
      opts.runInTerminal(command);
    });
  }

  function row(p: ProviderAccounts, a: Account): HTMLElement {
    const r = document.createElement("div");
    r.className = "acct-row";
    r.classList.toggle("active", a.active);
    r.dataset.search = `${a.email} ${a.plan} ${a.org}`.toLowerCase();

    const avatar = document.createElement("span");
    avatar.className = "acct-avatar";
    avatar.textContent = (a.email.trim()[0] ?? "?").toUpperCase();

    const main = document.createElement("div");
    main.className = "acct-main";
    const email = document.createElement("div");
    email.className = "acct-email";
    email.textContent = a.email || "Unknown account";
    email.title = a.email;
    main.appendChild(email);
    const meta = [a.plan, a.org].filter(Boolean).join(" · ");
    if (meta) {
      const sub = document.createElement("div");
      sub.className = "acct-meta";
      sub.textContent = meta;
      main.appendChild(sub);
    }
    if (HAS_USAGE.has(p.provider)) {
      const box = document.createElement("div");
      box.className = "acct-usage";
      box.dataset.key = usageKey(p.provider, a);
      fillUsage(box, usage.get(box.dataset.key));
      main.appendChild(box);
    }

    const side = document.createElement("div");
    side.className = "acct-side";
    if (a.active) {
      const pill = document.createElement("span");
      pill.className = "acct-active";
      pill.textContent = "In use";
      side.appendChild(pill);
    } else {
      const use = document.createElement("button");
      use.type = "button";
      use.className = "btn-secondary";
      use.textContent = "Switch";
      use.title = `Use ${a.email} for ${PROVIDERS[p.provider].name}`;
      use.addEventListener("click", () => switchTo(p, a));
      const del = document.createElement("button");
      del.type = "button";
      del.className = "acct-remove";
      del.title = "Remove this account";
      del.setAttribute("aria-label", `Remove ${a.email}`);
      del.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
      del.addEventListener("click", () => void remove(p, a));
      side.append(use, del);
    }

    r.append(avatar, main, side);
    return r;
  }

  function section(p: ProviderAccounts): HTMLElement {
    const info = PROVIDERS[p.provider];
    const s = document.createElement("section");
    s.className = "settings-section acct-section";
    s.dataset.search = `${info.name} ${info.keywords}`.toLowerCase();

    const head = document.createElement("div");
    head.className = "settings-section-head";
    const brand = document.createElement("span");
    brand.className = "acct-brand";
    brand.innerHTML = markSvg(p.provider);
    const text = document.createElement("div");
    text.className = "settings-section-text";
    const h = document.createElement("h2");
    h.textContent = info.name;
    const d = document.createElement("p");
    d.className = "settings-section-desc";
    d.textContent = info.desc;
    text.append(h, d);
    head.append(brand, text);

    if (p.installed) {
      const actions = document.createElement("div");
      actions.className = "settings-section-actions";
      const add = document.createElement("button");
      add.type = "button";
      add.className = p.accounts.length ? "btn-secondary" : "btn-primary";
      add.textContent = p.accounts.length ? "Add account" : "Sign in";
      add.title = `Sign in to another ${info.name} account in a new terminal`;
      add.addEventListener("click", () => addAccount(p));
      actions.appendChild(add);
      head.appendChild(actions);
    }

    const body = document.createElement("div");
    body.className = "settings-section-body";
    if (p.accounts.length) {
      body.append(...p.accounts.map((a) => row(p, a)));
    } else {
      const empty = document.createElement("div");
      empty.className = "settings-empty-note";
      empty.textContent = p.installed
        ? `Not signed in. Sign in once and ${info.name} shows up here.`
        : `${info.name} isn't set up on this computer.`;
      body.appendChild(empty);
    }

    const n = notices.get(p.provider);
    if (n?.text) {
      const note = document.createElement("div");
      note.className = `field-hint acct-notice ${n.tone}`;
      note.textContent = n.text;
      body.appendChild(note);
    }

    s.append(head, body);
    return s;
  }

  function draw(): void {
    // Settings search hides rows it doesn't match; a redraw must not undo that.
    const hidden = new Set(
      Array.from(el.querySelectorAll<HTMLElement>("[data-search][hidden]")).map((x) => x.dataset.search)
    );
    el.replaceChildren(...data.map(section));
    for (const x of Array.from(el.querySelectorAll<HTMLElement>("[data-search]"))) {
      if (hidden.has(x.dataset.search)) x.hidden = true;
    }
  }

  /** Re-reads the accounts. Cheap, and it's also what notices a new sign-in. */
  async function refresh(): Promise<void> {
    if (busy) return;
    try {
      const next = await invoke<ProviderAccounts[]>("accounts_list");
      const key = JSON.stringify(next);
      if (busy || key === seen) return;
      // A new account just landed: the "finish signing in" hint has done its job.
      for (const p of next) {
        const before = data.find((d) => d.provider === p.provider);
        if (before && p.accounts.length > before.accounts.length) notices.delete(p.provider);
      }
      const added = next.some((p) =>
        p.accounts.some((a) => HAS_USAGE.has(p.provider) && !usage.has(usageKey(p.provider, a)))
      );
      data = next;
      seen = key;
      draw();
      // A new sign-in or a switch elsewhere: read the limits it brings.
      if (added && visible()) maybeUsage(true);
    } catch {
      /* the next tick tries again */
    }
  }

  // Only while the page is on screen: a sign-in finishing in a terminal or the
  // browser should show up without the user having to ask.
  const visible = () => el.offsetParent !== null;
  // Usage is re-read on opening the page and then once a minute while it's open.
  let usageAt = 0;
  let wasVisible = false;
  function maybeUsage(force = false): void {
    const now = Date.now();
    if (!force && now - usageAt < USAGE_POLL_MS) return;
    usageAt = now;
    void refreshUsage();
  }
  setInterval(() => {
    const shown = visible();
    if (shown && !wasVisible) maybeUsage(true);
    wasVisible = shown;
    if (shown && document.hasFocus()) {
      void refresh();
      maybeUsage();
    }
  }, 3000);
  window.addEventListener("focus", () => {
    if (visible()) void refresh();
  });
  void refresh();

  return { el, refresh };
}
