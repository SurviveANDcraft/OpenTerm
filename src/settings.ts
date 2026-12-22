import { invoke } from "@tauri-apps/api/core";
import { TOOL_GROUPS } from "./threads/toolGroups";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { store } from "./store";
import {
  ACTIONS,
  Action,
  AssistantPerm,
  DEFAULT_KEYBINDS,
  openTaskCount,
  Session,
  Settings,
  SOUND_PRESETS,
  TITLEBAR_WIDGETS,
  type TitlebarWidgetId,
} from "./types";
import { activeSource } from "./media";
import handleSvg from "@phosphor-icons/core/bold/dots-six-vertical-bold.svg?raw";
import wSessionSvg from "@phosphor-icons/core/fill/terminal-window-fill.svg?raw";
import wPathSvg from "@phosphor-icons/core/fill/folder-simple-fill.svg?raw";
import wMediaSvg from "@phosphor-icons/core/fill/music-notes-simple-fill.svg?raw";
import wClockSvg from "@phosphor-icons/core/fill/clock-fill.svg?raw";
import wTimerSvg from "@phosphor-icons/core/fill/timer-fill.svg?raw";
import { collectLeaves } from "./tree";
import { cancelRecording, chordFromEvent, prettyChord, recorder } from "./keybinds";
import { Theme, THEMES } from "./themes";
import { checkForUpdate, installUpdate, onUpdateState } from "./updater";
import { InboxKind, KIND_HINT, KIND_TITLE } from "./inbox";
import { onHarnessState, runHarnessCheck } from "./harnessUpdates";
import type { ConfirmOptions } from "./confirm";
import { createDictationTab } from "./dictation/settingsTab";
import { createAccountsTab } from "./accountsTab";
import { createStatsTab } from "./statsTab";
import { attachSlider } from "./segSlide";
import { DEFAULT_LIVE_MODEL, DEFAULT_VOICE, VOICES } from "./voice/liveSession";
import { previewVoice, type VoicePreview } from "./voice/preview";
import { clearSecret, hasSecret, saveSecret, secretInfo, storageLabel, testSecret, type SecretName } from "./secrets";
import {
  detectedApps,
  listApps,
  onStreamerChange,
  refreshDetection,
  setSensitiveScreen,
  streamerActive,
  streamerReason,
  toggleCaptureHidden,
} from "./streamer";
import { captureHidden } from "./streamer/state";

/** One backup on disk, as described by the `list_backups` command. */
export interface BackupInfo {
  filename: string;
  kind: "ring" | "daily" | "pre-restore";
  createdAt: number;
  sizeBytes: number;
  sessionNames: string[];
  paneCount: number;
  ringSlot: number | null;
  valid: boolean;
}

export interface SettingsHandlers {
  /** Called when the user clicks Save — commit the draft, apply it live, and persist. */
  onSave(draft: Settings): void;
  onResetData(): void;
  /** Close settings and run the first-run welcome again. */
  onReplayWelcome(): void;
  /** Confirm with the user, then swap state.json for this backup and reload.
   *  Resolves false when the user backed out. */
  onRestoreBackup(backup: BackupInfo): Promise<boolean>;
  /** Un-archive a session — puts it back in the sidebar with its panes relaunched. */
  onRestoreArchived(id: string): void;
  /** Confirm with the user, then permanently close an archived session. */
  onDeleteArchived(id: string): Promise<void>;
  /** Called when the user clicks the X in the top-right corner. */
  onClose(): void;
  /** Opens the full-screen yearly Recap. */
  onOpenRecap(year: number): void;
  /** The app's confirmation modal. */
  onConfirm(opts: ConfirmOptions): Promise<boolean>;
  /** Close settings and run a command in a new terminal pane. */
  onRunInTerminal(command: string): void;
}

type CatId = "appearance" | "accounts" | "ai" | "stats" | "threads" | "dictation" | "notifications" | "keyboard" | "sessions" | "about";

const svg = (body: string) =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const CATEGORIES: { id: CatId; label: string; desc: string; icon: string }[] = [
  {
    id: "appearance",
    label: "Appearance",
    desc: "Theme, fonts, shell, streamer mode and how your terminals look.",
    icon: svg('<circle cx="8" cy="8" r="5.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor"/>'),
  },
  {
    id: "accounts",
    label: "Accounts",
    desc: "Keep several subscriptions per agent and switch between them in one click.",
    icon: svg('<circle cx="8" cy="5.8" r="2.6"/><path d="M3 13.2c.7-2.3 2.6-3.6 5-3.6s4.3 1.3 5 3.6"/>'),
  },
  {
    id: "ai",
    label: "AI & Agents",
    desc: "Agent conversations, OpenRouter and agent CLI versions.",
    icon: svg('<path d="M8 2l1.3 3.7L13 7l-3.7 1.3L8 12l-1.3-3.7L3 7l3.7-1.3z"/>'),
  },
  {
    id: "stats",
    label: "Stats",
    desc: "Everything your agents did on this computer: cost, tokens and prompts by day, project and model.",
    icon: svg('<path d="M2.5 13.5h11"/><path d="M4.5 11V8M8 11V4.5M11.5 11V6.5"/>'),
  },
  {
    id: "threads",
    label: "Threads",
    desc: "Agents as conversations: show or hide the mode, and pick the tools its agents get.",
    icon: svg('<path d="M2.5 4.3a1.8 1.8 0 0 1 1.8-1.8h7.4a1.8 1.8 0 0 1 1.8 1.8v4.9a1.8 1.8 0 0 1-1.8 1.8H7.2L4.3 13.3V11h0a1.8 1.8 0 0 1-1.8-1.8z"/><path d="M5.5 6h5M5.5 8.2h3"/>'),
  },
  {
    id: "dictation",
    label: "Dictation",
    desc: "Hold a shortcut anywhere in Windows, speak, and your words appear.",
    icon: svg('<rect x="5.5" y="1.8" width="5" height="8" rx="2.5"/><path d="M3.2 7.6a4.8 4.8 0 0 0 9.6 0M8 12.4v1.8"/>'),
  },
  {
    id: "notifications",
    label: "Notifications",
    desc: "How OpenTerm gets your attention, and what reaches the inbox.",
    icon: svg('<path d="M4 11V7a4 4 0 0 1 8 0v4l1 1.5H3z"/><path d="M6.5 14h3"/>'),
  },
  {
    id: "keyboard",
    label: "Keyboard",
    desc: "Shortcuts for every action.",
    icon: svg('<rect x="1.5" y="4" width="13" height="8" rx="1.5"/><path d="M4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M5 9.5h6"/>'),
  },
  {
    id: "sessions",
    label: "Sessions & Backups",
    desc: "Archived sessions and restore points for your whole workspace.",
    icon: svg('<path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9"/><path d="M2.5 2.5V5H5"/><path d="M8 5v3l2 1.5"/>'),
  },
  {
    id: "about",
    label: "About & Data",
    desc: "Version, updates and where your data lives.",
    icon: svg('<circle cx="8" cy="8" r="5.5"/><path d="M8 7.5V11M8 5.2h.01"/>'),
  },
];

const CAT_STORAGE_KEY = "openterm.settings.category";

export function createSettingsView(handlers: SettingsHandlers) {
  const el = document.createElement("div");
  el.className = "settings-page";

  // Edits happen on a working copy so nothing takes effect (or gets written to
  // disk) until the user explicitly saves. `reset()` re-syncs this from the
  // live settings — called whenever the settings page is opened, so it never
  // shows stale data and never carries over an old unsaved draft.
  let draft: Settings = structuredClone(store.state.settings);
  let dirty = false;
  let justSaved = false;
  let savedTimer: number | undefined;
  let fieldSeq = 0;
  let query = "";
  let activeCat: CatId = loadCategory();

  function loadCategory(): CatId {
    try {
      const v = localStorage.getItem(CAT_STORAGE_KEY);
      if (CATEGORIES.some((c) => c.id === v)) return v as CatId;
    } catch {
      /* storage unavailable — fall through */
    }
    return "appearance";
  }

  function btn(className: string, text: string, onClick?: () => void): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.className = className;
    b.textContent = text;
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }

  // ---------------------------------------------------------------- API keys
  // Keys aren't part of the draft. Saving one writes it straight to the OS
  // keystore (src/secrets.ts), so it never sits in state.json and never waits
  // on the page's Save button. These two outlive render(): which keys are
  // being replaced, and the last result each key's row showed.
  const replacingKey = new Set<SecretName>();
  const keyNotice = new Map<SecretName, { text: string; tone: "" | "ok" | "bad" }>();

  const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  /** A saved key shows as a status line with Test, Replace and Remove; with
   *  none saved (or while replacing) it's a password box with Save and Test. */
  function keyControl(name: SecretName, label: string, placeholder: string): HTMLElement {
    const info = secretInfo(name);
    const row = document.createElement("div");
    row.className = "key-input-row";
    const where = document.createElement("span");
    const notice = document.createElement("span");
    const say = (text: string, tone: "" | "ok" | "bad" = ""): void => {
      keyNotice.set(name, { text, tone });
      notice.className = `field-hint ${tone}`.trim();
      notice.textContent = text;
      notice.hidden = !text;
    };
    const busy = (on: boolean): void => {
      row.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input").forEach((c) => (c.disabled = on));
    };
    // OpenRouter tells us the key's name in the account, which is how most
    // people tell their keys apart.
    const worked = (account: string | null, lead = "✓ Key works"): string =>
      account ? `${lead} · "${account}" in your account` : lead;
    const test = (value?: string): void => {
      busy(true);
      say("Checking the key…");
      testSecret(name, value)
        .then((account) => say(worked(account), "ok"))
        .catch((e: unknown) => say(`Failed: ${errText(e)}`, "bad"))
        .finally(() => busy(false));
    };

    if (info && !replacingKey.has(name)) {
      // The start and end of the key, to match against the provider's key
      // list. The rest never leaves the keystore.
      const saved = document.createElement("span");
      saved.className = "key-saved";
      saved.textContent = info.hint;
      saved.title = "The start and end of your saved key";
      const remove = async (): Promise<void> => {
        const ok = await handlers.onConfirm({
          title: `Remove the ${label}?`,
          message: "It's deleted from this computer. Features that use it stop working until you add a key again.",
          confirmLabel: "Remove",
          danger: true,
        });
        if (!ok) return;
        busy(true);
        try {
          await clearSecret(name);
          keyNotice.delete(name);
          render();
        } catch (e) {
          say(errText(e), "bad");
          busy(false);
        }
      };
      row.append(
        saved,
        btn("btn-secondary", "Test key", () => test()),
        btn("btn-ghost", "Replace", () => {
          replacingKey.add(name);
          keyNotice.delete(name);
          render();
        }),
        btn("btn-ghost", "Remove", () => void remove())
      );
      where.className = info.storage === "plaintext" ? "field-hint bad" : "field-hint";
      where.textContent = storageLabel(info.storage);
    } else {
      const input = document.createElement("input");
      input.type = "password";
      input.placeholder = placeholder;
      input.autocomplete = "off";
      input.spellcheck = false;
      const save = async (): Promise<void> => {
        const value = input.value.trim();
        if (!value) {
          say("Enter a key first.");
          return;
        }
        busy(true);
        say("Saving…");
        try {
          await saveSecret(name, value);
        } catch (e) {
          say(errText(e), "bad");
          busy(false);
          return;
        }
        replacingKey.delete(name);
        keyNotice.set(name, { text: "Saved. Checking the key…", tone: "" });
        render();
        // A typo is better caught now than the first time a feature needs it.
        testSecret(name)
          .then((account) => keyNotice.set(name, { text: worked(account, "✓ Saved, and the key works"), tone: "ok" }))
          .catch((e: unknown) => keyNotice.set(name, { text: `Saved, but the check failed: ${errText(e)}`, tone: "bad" }))
          .finally(() => render());
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void save();
        }
      });
      const reveal = btn("btn-ghost", "Show", () => {
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        reveal.textContent = show ? "Hide" : "Show";
      });
      row.append(
        input,
        reveal,
        btn("btn-primary", "Save", () => void save()),
        btn("btn-secondary", "Test key", () => {
          if (input.value.trim()) test(input.value);
          else say("Enter a key first.");
        })
      );
      if (info) {
        row.append(
          btn("btn-ghost", "Cancel", () => {
            replacingKey.delete(name);
            keyNotice.delete(name);
            render();
          })
        );
      }
      where.className = "field-hint";
      where.textContent = "Saved encrypted on this computer, never in OpenTerm's settings files.";
    }

    const last = keyNotice.get(name);
    say(last?.text ?? "", last?.tone ?? "");
    const wrap = document.createElement("div");
    wrap.className = "control-stack";
    wrap.append(row, where, notice);
    return wrap;
  }

  // ---------------------------------------------------------------- layout
  // Everything here is built once. render() only rebuilds `content`, so the
  // search box keeps focus and the scroll position survives re-renders.
  const nav = document.createElement("header");
  nav.className = "settings-nav";

  const navTitle = document.createElement("div");
  navTitle.className = "settings-nav-title";
  navTitle.textContent = "Settings";

  const searchWrap = document.createElement("label");
  searchWrap.className = "settings-search";
  searchWrap.innerHTML = svg('<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/>');
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "Search settings";
  search.spellcheck = false;
  search.addEventListener("input", () => {
    query = search.value;
    applyFilter();
    body.scrollTop = 0;
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && search.value) {
      e.stopPropagation();
      search.value = "";
      query = "";
      applyFilter();
    }
  });
  // Collapsed to an icon until focused (click or Ctrl+F) or holding a query.
  searchWrap.title = "Search settings (Ctrl+F)";
  searchWrap.appendChild(search);

  const navList = document.createElement("nav");
  navList.className = "settings-nav-list";
  // One glass pill that glides between tabs instead of each tab repainting.
  const navIndicator = document.createElement("span");
  navIndicator.className = "settings-nav-indicator";
  navIndicator.setAttribute("aria-hidden", "true");
  navList.appendChild(navIndicator);
  const navButtons = new Map<CatId, HTMLButtonElement>();
  const navBadges = new Map<CatId, HTMLElement>();
  for (const cat of CATEGORIES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "settings-nav-item";
    b.innerHTML = cat.icon;
    const label = document.createElement("span");
    label.className = "settings-nav-label";
    label.textContent = cat.label;
    const badge = document.createElement("span");
    badge.className = "settings-nav-badge";
    badge.hidden = true;
    b.append(label, badge);
    b.addEventListener("click", () => selectCategory(cat.id));
    navButtons.set(cat.id, b);
    navBadges.set(cat.id, badge);
    navList.appendChild(b);
  }

  const navFoot = document.createElement("div");
  navFoot.className = "settings-nav-foot";
  navFoot.textContent = "OpenTerm";


  const mainCol = document.createElement("div");
  mainCol.className = "settings-main";
  const body = document.createElement("div");
  body.className = "settings-body";
  const content = document.createElement("div");
  content.className = "settings-content";
  body.appendChild(content);

  const emptyEl = document.createElement("div");
  emptyEl.className = "settings-no-results";
  emptyEl.hidden = true;

  // Floating bar that appears only while there's something to save.
  const savebar = document.createElement("div");
  savebar.className = "settings-savebar";
  const saveMsg = document.createElement("span");
  saveMsg.className = "settings-savebar-msg";
  const discardBtn = btn("btn-ghost", "Discard", discard);
  const saveBtn = btn("btn-primary", "Save changes", save);
  saveBtn.title = "Save (Ctrl+S)";
  savebar.append(saveMsg, discardBtn, saveBtn);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "settings-close";
  closeBtn.title = "Close settings";
  closeBtn.setAttribute("aria-label", "Close settings");
  closeBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>`;
  closeBtn.addEventListener("click", () => handlers.onClose());

  // One capsule: tabs | search + close. The search pill lives in a fixed 32px
  // slot and unfurls leftward over the tabs, so opening it never shifts layout.
  const navSep = document.createElement("span");
  navSep.className = "settings-nav-sep";
  const searchSlot = document.createElement("div");
  searchSlot.className = "settings-search-slot";
  searchSlot.appendChild(searchWrap);
  const navDock = document.createElement("div");
  navDock.className = "settings-nav-dock";
  navDock.append(navList, navSep, searchSlot, closeBtn);
  nav.setAttribute("aria-label", navTitle.textContent ?? "Settings");
  nav.appendChild(navDock);

  mainCol.append(body, savebar);
  el.append(nav, mainCol);

  function moveIndicator(): void {
    const active = navButtons.get(activeCat)!;
    const show = !el.classList.contains("searching") && active.offsetWidth > 0;
    navIndicator.classList.toggle("visible", show);
    if (!show) {
      delete navIndicator.dataset.placed;
      return;
    }
    // First placement (page just opened / search cleared) snaps, later ones glide.
    navIndicator.classList.toggle("instant", !navIndicator.dataset.placed);
    navIndicator.dataset.placed = "1";
    navIndicator.style.width = `${active.offsetWidth}px`;
    navIndicator.style.transform = `translateX(${active.offsetLeft}px)`;
    active.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }
  new ResizeObserver(() => moveIndicator()).observe(navList);

  window.addEventListener(
    "keydown",
    (e) => {
      if (el.offsetParent === null || recorder.active) return; // settings closed / rebinding
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const k = e.key.toLowerCase();
      if (k === "s") {
        e.preventDefault();
        e.stopPropagation();
        save();
      } else if (k === "f") {
        e.preventDefault();
        e.stopPropagation();
        search.focus();
        search.select();
      }
    },
    true
  );

  function setBadge(cat: CatId, text: string | null): void {
    const b = navBadges.get(cat)!;
    b.hidden = text === null;
    b.textContent = text ?? "";
    b.classList.toggle("dot", text === "");
  }

  function selectCategory(id: CatId): void {
    activeCat = id;
    try {
      localStorage.setItem(CAT_STORAGE_KEY, id);
    } catch {
      /* not critical */
    }
    if (query) {
      query = "";
      search.value = "";
    }
    applyFilter();
    body.scrollTop = 0;
    if (id === "accounts") void accountsTab.refresh();
    if (id === "stats") statsTab.refresh();
    el.classList.toggle("stats-active", id === "stats");
  }

  /** Shows the active category — or, while searching, every section/row whose
   *  text matches, grouped under its category. Pure DOM toggling, no re-render. */
  function applyFilter(): void {
    const q = query.trim().toLowerCase();
    const searching = q.length > 0;
    el.classList.toggle("searching", searching);
    let total = 0;
    for (const catEl of Array.from(content.querySelectorAll<HTMLElement>(".settings-cat"))) {
      const id = catEl.dataset.cat as CatId;
      let hits = 0;
      for (const sec of Array.from(catEl.querySelectorAll<HTMLElement>(".settings-section"))) {
        const rows = Array.from(sec.querySelectorAll<HTMLElement>("[data-search]"));
        if (!searching) {
          sec.hidden = false;
          for (const r of rows) r.hidden = false;
          continue;
        }
        const secMatch = (sec.dataset.search ?? "").includes(q);
        let rowHits = 0;
        for (const r of rows) {
          const m = secMatch || (r.dataset.search ?? "").includes(q);
          r.hidden = !m;
          if (m) rowHits++;
        }
        sec.hidden = !(secMatch || rowHits > 0);
        if (!sec.hidden) hits++;
      }
      catEl.hidden = searching ? hits === 0 : id !== activeCat;
      navButtons.get(id)!.classList.toggle("active", !searching && id === activeCat);
      navButtons.get(id)!.classList.toggle("no-match", searching && hits === 0);
      total += hits;
    }
    emptyEl.hidden = !searching || total > 0;
    moveIndicator();
    emptyEl.textContent = `No settings match “${query.trim()}”.`;
    syncSensitive();
  }

  // ---------------------------------------------------------------- streamer mode
  // Pages that show API keys or account emails. While one is on screen and
  // streamer mode is on, the window is taken out of screen capture.
  const SENSITIVE_CATS: CatId[] = ["accounts", "ai"];
  let shown = false;
  function syncSensitive(): void {
    let sensitive = false;
    if (shown) {
      if (el.classList.contains("searching")) {
        sensitive = SENSITIVE_CATS.some((c) => {
          const catEl = content.querySelector<HTMLElement>(`.settings-cat[data-cat="${c}"]`);
          return !!catEl && !catEl.hidden;
        });
      } else {
        sensitive = SENSITIVE_CATS.includes(activeCat);
      }
    }
    setSensitiveScreen("settings", sensitive);
  }

  // Built once: it follows live streamer state while Settings is open.
  const streamerStatus = document.createElement("span");
  streamerStatus.className = "streamer-status";
  const captureBtn = btn("btn-secondary", "Hide now", () => toggleCaptureHidden());
  const paintStreamerStatus = () => {
    const on = streamerActive();
    streamerStatus.classList.toggle("on", on);
    const apps = detectedApps();
    streamerStatus.textContent = on
      ? `Active: ${streamerReason()}`
      : apps.length
        ? `${listApps(apps)} running, but streamer mode is off`
        : streamerReason();
    captureBtn.textContent = captureHidden() ? "Show again" : "Hide now";
  };
  onStreamerChange(paintStreamerStatus);
  paintStreamerStatus();

  function markDirty(): void {
    dirty = true;
    justSaved = false;
    updateSaveState();
  }

  function updateSaveState(): void {
    savebar.classList.toggle("visible", dirty || justSaved);
    savebar.classList.toggle("saved", justSaved && !dirty);
    saveBtn.disabled = !dirty;
    saveMsg.textContent = dirty ? "You have unsaved changes" : justSaved ? "Settings saved" : "";
  }

  function reset(): void {
    cancelRecording(); // in case a previous visit left a recording in progress
    draft = structuredClone(store.state.settings);
    dirty = false;
    justSaved = false;
    query = "";
    search.value = "";
    replacingKey.clear();
    keyNotice.clear();
    render();
    body.scrollTop = 0;
    el.classList.toggle("stats-active", activeCat === "stats");
    if (activeCat === "stats") statsTab.refresh();
    void refreshDetection();
    // Opening settings is the moment the list needs to be current — a backup
    // written a second ago should already be in it.
    void loadBackups();
  }

  function discard(): void {
    cancelRecording();
    draft = structuredClone(store.state.settings);
    dirty = false;
    render();
  }

  function save(): void {
    if (!dirty) return;
    handlers.onSave(structuredClone(draft));
    dirty = false;
    justSaved = true;
    window.clearTimeout(savedTimer);
    savedTimer = window.setTimeout(() => {
      justSaved = false;
      updateSaveState();
    }, 1600);
    updateSaveState();
  }

  // ---------------------------------------------------------------- building blocks
  /** A small "i" badge that reveals `text` in a tooltip on hover/focus — for
   *  the long explanations that would otherwise crowd a row. */
  function infoIcon(text: string): HTMLElement {
    const i = document.createElement("span");
    i.className = "info-icon";
    i.textContent = "i";
    i.tabIndex = 0;
    i.dataset.tip = text;
    // Inside a <label>, a click would otherwise toggle the associated switch.
    i.addEventListener("click", (e) => e.preventDefault());
    return i;
  }

  interface FieldOpts {
    /** Short, always-visible explanation under the label. */
    desc?: string;
    /** Longer explanation behind an info icon. */
    tip?: string;
    /** Put the control on its own full-width line below the label. */
    stack?: boolean;
    /** Extra search terms. */
    keywords?: string;
  }

  function field(label: string, control: HTMLElement, opts: FieldOpts = {}): HTMLElement {
    const row = document.createElement("div");
    row.className = "field";
    if (opts.stack) row.classList.add("field-stack");

    const text = document.createElement("div");
    text.className = "field-text";
    const l = document.createElement("label");
    l.textContent = label;
    if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement) {
      if (!control.id) control.id = `settings-field-${++fieldSeq}`;
      l.htmlFor = control.id;
    }
    if (opts.tip) l.appendChild(infoIcon(opts.tip));
    text.appendChild(l);
    if (opts.desc) {
      const p = document.createElement("p");
      p.className = "field-desc";
      p.textContent = opts.desc;
      text.appendChild(p);
    }

    const ctl = document.createElement("div");
    ctl.className = "field-control";
    ctl.appendChild(control);

    row.append(text, ctl);
    row.dataset.search = [label, opts.desc, opts.tip, opts.keywords].filter(Boolean).join(" ").toLowerCase();
    return row;
  }

  function toggle(checked: boolean, onChange: (v: boolean) => void): HTMLInputElement {
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "switch";
    cb.setAttribute("role", "switch");
    cb.checked = checked;
    cb.addEventListener("change", () => onChange(cb.checked));
    return cb;
  }

  function segmented<T extends string>(
    options: { value: T; label: string }[],
    current: T,
    onChange: (v: T) => void
  ): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "segmented";
    wrap.setAttribute("role", "radiogroup");
    for (const o of options) {
      const b = btn("", o.label);
      b.setAttribute("role", "radio");
      const select = (on: boolean) => {
        b.classList.toggle("selected", on);
        b.setAttribute("aria-checked", String(on));
      };
      select(o.value === current);
      b.addEventListener("click", () => {
        for (const other of Array.from(wrap.children)) {
          other.classList.remove("selected");
          other.setAttribute("aria-checked", "false");
        }
        select(true);
        onChange(o.value);
      });
      wrap.appendChild(b);
    }
    attachSlider(wrap, "selected");
    return wrap;
  }

  function range(value: number, min: number, max: number, onInput: (v: number) => void): HTMLElement {
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(min);
    input.max = String(max);
    input.value = String(value);
    const val = document.createElement("span");
    val.className = "range-val";
    val.textContent = `${value}px`;
    input.addEventListener("input", () => {
      val.textContent = `${input.value}px`;
      onInput(Number(input.value));
    });
    const wrap = document.createElement("div");
    wrap.className = "range-wrap";
    wrap.append(input, val);
    return wrap;
  }

  interface SectionOpts {
    /** Search terms that reveal the whole section. The title always counts. */
    keywords?: string;
    /** Buttons shown on the right of the section header. */
    actions?: HTMLElement[];
    className?: string;
  }

  function section(title: string, desc: string | null, rows: HTMLElement[], opts: SectionOpts = {}): HTMLElement {
    const s = document.createElement("section");
    s.className = "settings-section";
    if (opts.className) s.classList.add(opts.className);

    const head = document.createElement("div");
    head.className = "settings-section-head";
    const text = document.createElement("div");
    text.className = "settings-section-text";
    const h = document.createElement("h2");
    h.textContent = title;
    text.appendChild(h);
    if (desc) {
      const p = document.createElement("p");
      p.className = "settings-section-desc";
      p.textContent = desc;
      text.appendChild(p);
    }
    head.appendChild(text);
    if (opts.actions?.length) {
      const a = document.createElement("div");
      a.className = "settings-section-actions";
      a.append(...opts.actions);
      head.appendChild(a);
    }

    const sb = document.createElement("div");
    sb.className = "settings-section-body";
    sb.append(...rows);

    s.append(head, sb);
    s.dataset.search = [title, opts.keywords].filter(Boolean).join(" ").toLowerCase();
    return s;
  }

  function themeCard(theme: Theme): HTMLElement {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "theme-card";
    card.classList.toggle("selected", draft.theme === theme.id);

    const preview = document.createElement("div");
    preview.className = "theme-preview";
    preview.style.background = theme.vars["--bg-app"];
    preview.style.borderColor = theme.vars["--border"];
    for (const key of ["--bg-sidebar", "--accent", "--text-dim"] as const) {
      const dot = document.createElement("span");
      dot.className = "theme-preview-dot";
      dot.style.background = theme.vars[key];
      preview.appendChild(dot);
    }

    const name = document.createElement("span");
    name.className = "theme-name";
    name.textContent = theme.name;

    card.append(preview, name);
    card.addEventListener("click", () => {
      draft.theme = theme.id;
      markDirty();
      render();
    });
    return card;
  }

  // ---------------------------------------------------------------- updates
  // Built once, not per render(): these subscribe to updater state, and
  // rebuilding them on every render would stack up duplicate listeners.
  const updatesSection = buildUpdatesSection();
  // Built once like the sections above: it owns a live simulator, a level
  // meter and history polling that must not stack up across re-renders.
  const dictationTab = createDictationTab({
    draft: () => draft,
    markDirty,
    openAiCategory: () => selectCategory("ai"),
    confirm: (opts) => handlers.onConfirm(opts),
    ui: { field, section, toggle, segmented, btn },
  });
  const harnessSection = buildHarnessSection();
  // Built once too: it polls for new sign-ins while it's on screen.
  const accountsTab = createAccountsTab({
    confirm: (opts) => handlers.onConfirm(opts),
    runInTerminal: (command) => handlers.onRunInTerminal(command),
  });

  // Built once: keeps its filters and count-up state between visits.
  const statsTab = createStatsTab({ onOpenRecap: (year) => handlers.onOpenRecap(year) });

  function buildUpdatesSection(): HTMLElement {
    const versionEl = document.createElement("code");
    versionEl.className = "state-path";

    const status = document.createElement("span");
    status.className = "field-hint";

    const checkBtn = btn("btn-secondary", "Check for updates", () => void checkForUpdate());
    const installBtn = btn("btn-primary", "Download & install", () => void installUpdate());

    const row = document.createElement("div");
    row.className = "update-actions";
    row.append(checkBtn, installBtn, status);

    onUpdateState((s) => {
      versionEl.textContent = s.currentVersion;
      navFoot.textContent = s.currentVersion ? `OpenTerm ${s.currentVersion}` : "OpenTerm";
      installBtn.style.display = s.phase === "available" || s.phase === "downloading" ? "" : "none";
      const busy = s.phase === "checking" || s.phase === "downloading";
      checkBtn.disabled = busy;
      installBtn.disabled = s.phase === "downloading";
      setBadge("about", s.phase === "available" || s.phase === "downloading" || s.phase === "ready" ? "" : null);
      status.textContent =
        s.phase === "checking"
          ? "Checking…"
          : s.phase === "available"
            ? `Version ${s.newVersion} is available`
            : s.phase === "uptodate"
              ? "You're on the latest version"
              : s.phase === "downloading"
                ? `Downloading… ${s.progress != null ? Math.round(s.progress * 100) + "%" : ""}`
                : s.phase === "ready"
                  ? "Installing — restarting shortly"
                  : s.phase === "error"
                    ? `Couldn't check: ${s.error}`
                    : "";
    });

    return section(
      "Updates",
      null,
      [field("Installed version", versionEl), field("App updates", row, { keywords: "upgrade release" })],
      { keywords: "version update upgrade release" }
    );
  }

  /** Versions of the installed agent CLIs, plus a manual re-check. Purely a
   *  read-out: the check itself lives in `harnessUpdates.ts` and raising the
   *  inbox item (with its update button) is main.ts's job, so triggering a
   *  check here produces exactly what the background timer would. */
  function buildHarnessSection(): HTMLElement {
    const list = document.createElement("div");
    list.className = "harness-list";

    const status = document.createElement("span");
    status.className = "field-hint";

    const checkBtn = btn("btn-ghost", "Check now", () => void runHarnessCheck());

    onHarnessState((st) => {
      checkBtn.disabled = st.phase === "checking";
      setBadge("ai", st.results.some((h) => h.outdated) ? "" : null);
      status.textContent =
        st.phase === "checking"
          ? "Checking…"
          : st.phase === "error"
            ? `Couldn't check: ${st.error}`
            : st.phase === "done" && st.results.length === 0
              ? "No supported agent CLIs found on PATH"
              : "";
      status.hidden = !status.textContent;

      list.replaceChildren(
        ...st.results.map((h) => {
          const rowEl = document.createElement("div");
          rowEl.className = "harness-row";
          rowEl.classList.toggle("outdated", h.outdated);
          const name = document.createElement("span");
          name.className = "harness-name";
          name.textContent = h.label;
          const ver = document.createElement("code");
          ver.className = "state-path";
          ver.textContent = h.outdated ? `${h.current} → ${h.latest}` : h.current;
          const note = document.createElement("span");
          note.className = "harness-note";
          note.textContent = h.outdated ? "Update available — see Inbox" : "Up to date";
          rowEl.append(name, ver, note);
          return rowEl;
        })
      );
    });

    return section(
      "Agent CLIs",
      "Claude Code, Codex and other agent CLIs on your PATH. Outdated ones also show up in the Inbox with a one-click update.",
      [list, status],
      { keywords: "claude codex cli version harness update", actions: [checkBtn] }
    );
  }

  // ---------------------------------------------------------------- backups
  // Built once (like the updates section): render() re-appends it, so the
  // search box keeps its text and the list keeps its scroll across renders.
  let backups: BackupInfo[] = [];
  let backupsLoaded = false;
  let expanded: string | null = null;
  interface AiPick {
    /** Filename of the winning backup, or null when nothing matched. */
    filename: string | null;
    confidence: string;
    reason: string;
    runnersUp: string[];
  }
  let aiPick: AiPick | null = null;

  const backupSearch = document.createElement("input");
  const backupList = document.createElement("div");
  const backupStatus = document.createElement("span");
  const aiStatus = document.createElement("div");
  const aiQuery = document.createElement("input");
  const aiRow = document.createElement("div");
  const aiBtn = document.createElement("button");
  const aiGoBtn = document.createElement("button");

  function relTime(ms: number): string {
    const diff = Date.now() - ms;
    const min = Math.round(diff / 60_000);
    if (min < 1) return "just now";
    if (min < 60) return `${min} min ago`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr} hour${hr === 1 ? "" : "s"} ago`;
    const d = Math.round(hr / 24);
    return d < 30 ? `${d} day${d === 1 ? "" : "s"} ago` : new Date(ms).toLocaleDateString();
  }

  function exactTime(ms: number): string {
    return new Date(ms).toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function kindLabel(b: BackupInfo): string {
    return b.kind === "daily" ? "daily" : b.kind === "pre-restore" ? "pre-restore" : "auto";
  }

  async function loadBackups(): Promise<void> {
    backupStatus.textContent = "Loading…";
    try {
      backups = await invoke<BackupInfo[]>("list_backups");
      backupsLoaded = true;
      backupStatus.textContent = "";
    } catch (e) {
      backupStatus.textContent = `Couldn't read backups: ${e instanceof Error ? e.message : String(e)}`;
    }
    renderBackups();
  }

  /** What changed between a backup's session line-up and the live one. */
  function diffSessions(b: BackupInfo): { gone: string[]; added: string[] } {
    const now = store.state.sessions.map((s) => s.name);
    const count = (names: string[]) =>
      names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map<string, number>());
    const inBackup = count(b.sessionNames);
    const inNow = count(now);
    const gone: string[] = [];
    const added: string[] = [];
    for (const [n, c] of inBackup) for (let i = 0; i < c - (inNow.get(n) ?? 0); i++) gone.push(n);
    for (const [n, c] of inNow) for (let i = 0; i < c - (inBackup.get(n) ?? 0); i++) added.push(n);
    return { gone, added };
  }

  function backupRow(b: BackupInfo): HTMLElement {
    const row = document.createElement("div");
    row.className = "backup-row";
    row.classList.toggle("ai-pick", aiPick?.filename === b.filename);
    if (!b.valid) row.classList.add("invalid");

    const head = document.createElement("div");
    head.className = "backup-head";

    const when = document.createElement("span");
    when.className = "backup-when";
    when.textContent = relTime(b.createdAt);
    when.title = b.filename;

    const meta = document.createElement("span");
    meta.className = "backup-meta";
    const sizeKb = Math.max(1, Math.round(b.sizeBytes / 1024));
    meta.textContent = b.valid
      ? `${exactTime(b.createdAt)} · ${kindLabel(b)} · ${b.sessionNames.length} session${
          b.sessionNames.length === 1 ? "" : "s"
        }, ${b.paneCount} pane${b.paneCount === 1 ? "" : "s"} · ${sizeKb} KB`
      : `${exactTime(b.createdAt)} · ${kindLabel(b)} · unreadable`;

    const names = document.createElement("span");
    names.className = "backup-names";
    names.textContent = b.sessionNames.join(" · ") || "—";
    names.title = names.textContent;

    const actions = document.createElement("div");
    actions.className = "backup-actions";
    const previewBtn = btn("btn-ghost", expanded === b.filename ? "Hide" : "Preview", () => {
      expanded = expanded === b.filename ? null : b.filename;
      renderBackups();
    });
    const restoreBtn = btn("btn-secondary", "Restore");
    restoreBtn.disabled = !b.valid;
    restoreBtn.addEventListener("click", () => {
      restoreBtn.disabled = true;
      void handlers.onRestoreBackup(b).then((ok) => {
        // On success the app reloads, so only a cancelled restore comes back.
        if (!ok) restoreBtn.disabled = false;
      });
    });
    actions.append(previewBtn, restoreBtn);

    head.append(when, meta, names, actions);
    row.appendChild(head);

    if (expanded === b.filename) {
      const { gone, added } = diffSessions(b);
      const detail = document.createElement("div");
      detail.className = "backup-detail";
      const line = (cls: string, label: string, items: string[]) => {
        const p = document.createElement("p");
        p.className = `backup-diff ${cls}`;
        p.textContent = `${label} ${items.join(", ")}`;
        return p;
      };
      if (gone.length) detail.appendChild(line("gone", "Restores (not open now):", gone));
      if (added.length) detail.appendChild(line("added", "Would disappear (opened since):", added));
      if (!gone.length && !added.length) {
        const p = document.createElement("p");
        p.className = "backup-diff same";
        p.textContent = "Same sessions as right now — only layout, tasks and settings may differ.";
        detail.appendChild(p);
      }
      const full = document.createElement("p");
      full.className = "backup-diff all";
      full.textContent = `Contains: ${b.sessionNames.join(", ") || "no sessions"}`;
      detail.appendChild(full);
      row.appendChild(detail);
    }
    return row;
  }

  function renderBackups(): void {
    backupList.replaceChildren();

    if (aiPick) {
      const banner = document.createElement("div");
      banner.className = "backup-ai-result";
      const found = aiPick.filename ? backups.find((b) => b.filename === aiPick!.filename) : undefined;
      banner.textContent = found
        ? `Best match: ${relTime(found.createdAt)} (${exactTime(found.createdAt)}) — confidence ${aiPick.confidence}. ${aiPick.reason}`
        : `No backup looks like a match. ${aiPick.reason}`;
      backupList.appendChild(banner);
    }

    const q = backupSearch.value.trim().toLowerCase();
    const rows = backups.filter((b) => {
      if (!q) return true;
      const hay = [b.filename, kindLabel(b), relTime(b.createdAt), exactTime(b.createdAt), ...b.sessionNames]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });

    // AI's pick (and its runners-up) float to the top so the answer is visible
    // without hunting through 37 rows.
    if (aiPick) {
      const rank = (b: BackupInfo) =>
        b.filename === aiPick!.filename ? 0 : aiPick!.runnersUp.includes(b.filename) ? 1 : 2;
      rows.sort((a, b) => rank(a) - rank(b));
    }

    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "backup-empty";
      empty.textContent = backupsLoaded
        ? q
          ? "No backup matches that search."
          : "No backups yet — they appear as you use the app."
        : "…";
      backupList.appendChild(empty);
      return;
    }
    for (const b of rows) backupList.appendChild(backupRow(b));
  }

  function parseAiJson(raw: string): AiPick {
    const cleaned = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const obj = JSON.parse(cleaned) as Record<string, unknown>;
    const filename = typeof obj.bestBackup === "string" ? obj.bestBackup : null;
    return {
      // Guard against a hallucinated name: only accept one we actually sent.
      filename: filename && backups.some((b) => b.filename === filename) ? filename : null,
      confidence: typeof obj.confidence === "string" ? obj.confidence : "low",
      reason: typeof obj.reason === "string" ? obj.reason : "",
      runnersUp: Array.isArray(obj.runnersUp)
        ? obj.runnersUp.filter((f): f is string => typeof f === "string")
        : [],
    };
  }

  async function runAiFinder(): Promise<void> {
    const q = aiQuery.value.trim();
    if (!hasSecret("openrouter") || !q) return;
    aiGoBtn.disabled = true;
    aiStatus.textContent = "Searching your backups…";
    try {
      // Metadata only — timestamps and session names. No terminal content and
      // no file bodies ever leave the machine.
      const candidates = JSON.stringify(
        backups
          .filter((b) => b.valid)
          .map((b) => ({
            filename: b.filename,
            time: new Date(b.createdAt).toISOString(),
            sessions: b.sessionNames,
          }))
      );
      const raw = await invoke<string>("find_in_backups", { query: q, candidates });
      aiPick = parseAiJson(raw);
      aiStatus.textContent = aiPick.filename
        ? "Top result is highlighted below."
        : "Nothing matched — the full list is below.";
    } catch (e) {
      aiPick = null;
      aiStatus.textContent = `Search failed: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      aiGoBtn.disabled = false;
      renderBackups();
    }
  }

  function buildBackupsSection(): HTMLElement {
    backupSearch.type = "search";
    backupSearch.placeholder = "Filter by session name or time…";
    backupSearch.className = "backup-search";
    backupSearch.addEventListener("input", renderBackups);

    const refreshBtn = btn("btn-ghost", "Refresh", () => void loadBackups());

    aiBtn.type = "button";
    aiBtn.className = "btn-ghost";
    aiBtn.textContent = "Find with AI";
    aiBtn.addEventListener("click", () => {
      aiRow.classList.toggle("open");
      if (aiRow.classList.contains("open")) aiQuery.focus();
    });

    backupStatus.className = "field-hint";

    const toolbar = document.createElement("div");
    toolbar.className = "backup-toolbar";
    toolbar.append(backupSearch, refreshBtn, aiBtn, backupStatus);

    aiQuery.type = "text";
    aiQuery.placeholder = "What are you looking for? e.g. “the OpenTerm session”";
    aiQuery.className = "backup-ai-query";
    aiQuery.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void runAiFinder();
    });
    aiGoBtn.type = "button";
    aiGoBtn.className = "btn-secondary";
    aiGoBtn.textContent = "Search";
    aiGoBtn.addEventListener("click", () => void runAiFinder());
    aiStatus.className = "field-hint backup-ai-status";
    aiRow.className = "backup-ai-row";
    aiRow.append(aiQuery, aiGoBtn, aiStatus);

    backupList.className = "backup-list";

    return section(
      "Backups",
      "Your last 30 changes plus one snapshot per day. Restoring saves a safety copy of the current state first, so a restore can itself be undone.",
      [toolbar, aiRow, backupList],
      { keywords: "backup restore snapshot history undo recover" }
    );
  }

  // ------------------------------------------------------- archived sessions
  function archivedRow(a: Session): HTMLElement {
    const row = document.createElement("div");
    row.className = "backup-row archived-row";
    row.dataset.search = `${a.name} ${a.cwd ?? ""}`.toLowerCase();

    const head = document.createElement("div");
    head.className = "backup-head";

    const name = document.createElement("span");
    name.className = "backup-when archived-name";
    const dot = document.createElement("span");
    dot.className = "archived-dot";
    dot.style.background = a.color;
    const label = document.createElement("span");
    label.textContent = a.name;
    name.append(dot, label);

    const paneCount = collectLeaves(a.tree).length;
    const openTasks = openTaskCount(a);
    const meta = document.createElement("span");
    meta.className = "backup-meta";
    meta.textContent = [
      a.archivedAt ? `archived ${relTime(a.archivedAt)}` : "archived",
      `${paneCount} pane${paneCount === 1 ? "" : "s"}`,
      openTasks ? `${openTasks} open task${openTasks === 1 ? "" : "s"}` : "",
      a.cwd ?? "",
    ]
      .filter(Boolean)
      .join(" · ");
    meta.title = meta.textContent;

    const actions = document.createElement("div");
    actions.className = "backup-actions";
    const restoreBtn = btn("btn-secondary", "Restore", () => {
      handlers.onRestoreArchived(a.id);
      render();
    });
    const deleteBtn = btn("btn-ghost", "Delete", () => {
      void handlers.onDeleteArchived(a.id).then(render);
    });
    actions.append(restoreBtn, deleteBtn);

    head.append(name, meta, actions);
    row.appendChild(head);
    return row;
  }

  // After the elements it wires up — this runs at construction time, so the
  // consts above must already exist.
  const backupsSection = buildBackupsSection();

  // ---------------------------------------------------------------- title bar
  const WIDGET_ICONS: Record<TitlebarWidgetId, string> = {
    session: wSessionSvg,
    path: wPathSvg,
    media: wMediaSvg,
    timer: wTimerSvg,
    clock: wClockSvg,
  };
  const sized = (raw: string, n: number) => raw.replace("<svg ", `<svg width="${n}" height="${n}" aria-hidden="true" `);
  const esc = (t: string) =>
    t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

  /** A live preview of the title bar over a list of its widgets: switch each
   *  on or off, and drag the handles to reorder them. */
  function titlebarEditor(s: Settings): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "tbw";
    wrap.dataset.search = "title bar widgets now playing music spotify youtube clock session folder path";
    const preview = document.createElement("div");
    preview.className = "tbw-preview";
    preview.setAttribute("aria-hidden", "true");
    const list = document.createElement("div");
    list.className = "tbw-list";
    wrap.append(preview, list);

    const paintPreview = (): void => {
      const session = store.state.sessions.find((x) => x.id === store.state.activeSessionId);
      const song = activeSource();
      const parts: string[] = [];
      let prev: TitlebarWidgetId | null = null;
      for (const w of s.titlebarWidgets) {
        if (!w.on) continue;
        const pillish = (id: TitlebarWidgetId | null) => id === "media" || id === "timer";
        if (prev && !pillish(prev) && !pillish(w.id)) parts.push(`<span class="tbw-pv-sep"></span>`);
        prev = w.id;
        if (w.id === "session")
          parts.push(
            `<span class="tbw-pv"><span class="tbw-pv-dot" style="background:${session?.color ?? "var(--accent)"}"></span><span class="tbw-pv-name">${esc(session?.name ?? "OpenTerm")}</span></span>`
          );
        else if (w.id === "path") parts.push(`<span class="tbw-pv tbw-pv-path">~\\dev\\project</span>`);
        else if (w.id === "timer")
          parts.push(
            `<span class="tbw-pv tbw-pv-media tbw-pv-timer"><svg viewBox="0 0 20 20" width="18" height="18"><circle cx="10" cy="10" r="7.4" fill="none" stroke="color-mix(in srgb, var(--text) 14%, transparent)" stroke-width="2.2"/><circle cx="10" cy="10" r="7.4" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="31 47" transform="rotate(-90 10 10)"/></svg><b>18:42</b><span>Deep work</span></span>`
          );
        else if (w.id === "clock")
          parts.push(
            `<span class="tbw-pv tbw-pv-clock">${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>`
          );
        else
          parts.push(
            `<span class="tbw-pv tbw-pv-media"><span class="tbw-pv-art"></span><b>${esc(song?.title || "Song title")}</b><span>${esc(song?.artist || "Artist")}</span><span class="tbw-pv-eq"><i></i><i></i><i></i><i></i></span></span>`
          );
      }
      preview.innerHTML = parts.length ? parts.join("") : `<span class="tbw-empty">Nothing, just the window controls</span>`;
    };

    const rows = (): HTMLElement[] => Array.from(list.children) as HTMLElement[];

    for (const w of s.titlebarWidgets) {
      const def = TITLEBAR_WIDGETS.find((d) => d.id === w.id)!;
      const row = document.createElement("div");
      row.className = "tbw-row";
      row.classList.toggle("off", !w.on);
      const handle = document.createElement("span");
      handle.className = "tbw-handle";
      handle.title = "Drag to reorder";
      handle.innerHTML = sized(handleSvg, 14);
      const icon = document.createElement("span");
      icon.className = "tbw-icon";
      icon.innerHTML = sized(WIDGET_ICONS[w.id], 15);
      const text = document.createElement("div");
      text.className = "tbw-row-text";
      text.innerHTML = `<b>${def.label}</b><span>${def.desc}</span>`;
      const sw = toggle(w.on, (v) => {
        w.on = v;
        row.classList.toggle("off", !v);
        paintPreview();
        markDirty();
      });
      sw.setAttribute("aria-label", `Show ${def.label}`);
      row.append(handle, icon, text, sw);
      list.appendChild(row);

      handle.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        const all = rows();
        const from = all.indexOf(row);
        const rects = all.map((r) => r.getBoundingClientRect());
        const pitch = rects.length > 1 ? rects[1].top - rects[0].top : rects[0].height + 6;
        const startY = e.clientY;
        let to = from;
        row.classList.add("lifted");
        for (const r of all) if (r !== row) r.style.transition = "transform 260ms cubic-bezier(0.32, 0.72, 0, 1)";

        const move = (ev: PointerEvent): void => {
          const minDy = rects[0].top - rects[from].top;
          const maxDy = rects[rects.length - 1].top - rects[from].top;
          const dy = Math.max(minDy - 8, Math.min(maxDy + 8, ev.clientY - startY));
          row.style.transform = `translateY(${dy}px) scale(1.015)`;
          to = Math.max(0, Math.min(all.length - 1, from + Math.round(dy / pitch)));
          all.forEach((r, i) => {
            if (r === row) return;
            let shift = 0;
            if (from < to && i > from && i <= to) shift = -pitch;
            else if (from > to && i >= to && i < from) shift = pitch;
            r.style.transform = shift ? `translateY(${shift}px)` : "";
          });
        };
        const up = (): void => {
          handle.removeEventListener("pointermove", move);
          handle.removeEventListener("pointerup", up);
          handle.removeEventListener("pointercancel", up);
          const dropped = row.getBoundingClientRect().top;
          for (const r of all) {
            r.style.transition = "none";
            r.style.transform = "";
          }
          row.classList.remove("lifted");
          if (to !== from) {
            const [moved] = s.titlebarWidgets.splice(from, 1);
            s.titlebarWidgets.splice(to, 0, moved);
            const order = all.slice();
            order.splice(from, 1);
            order.splice(to, 0, row);
            list.append(...order);
            paintPreview();
            markDirty();
          }
          // Settle from where it was let go into its slot.
          const settled = row.getBoundingClientRect().top;
          row.animate([{ transform: `translateY(${dropped - settled}px) scale(1.015)` }, { transform: "none" }], {
            duration: 380,
            easing: "cubic-bezier(0.34, 1.36, 0.5, 1)",
          });
          requestAnimationFrame(() => all.forEach((r) => (r.style.transition = "")));
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", up);
        handle.addEventListener("pointercancel", up);
      });
    }
    paintPreview();
    return wrap;
  }

  // ---------------------------------------------------------------- streamer section
  function streamerSection(s: Settings): HTMLElement {
    const st = s.streamer;

    const notice = document.createElement("div");
    notice.className = "streamer-notice";
    notice.innerHTML =
      "<span><b>Beta: a safety net, not a guarantee.</b> Streamer mode is still being improved. It catches common keys, tokens, passwords " +
      "and personal details, but it can miss things it doesn't recognise, and anything shown before it " +
      "turns on was already shown. Keep real secrets off screen when you can, and rotate any key that leaks.</span>";

    // What it looks like, drawn statically so it shows even while it's off.
    const sample = document.createElement("div");
    sample.className = "streamer-preview";
    sample.dataset.otNoredact = "";
    sample.setAttribute("aria-hidden", "true");
    const line = (k: string, v: string) =>
      `<div><span class="k">${k}</span><span class="streamer-sample-blur">${v}</span></div>`;
    sample.innerHTML =
      line("ANTHROPIC_API_KEY=", "sk-ant-api03-Zx81kQe7Lp0Wn5") +
      line("DATABASE_URL=postgres://app:", "Hq7vTr29xM") +
      `<div><span class="k">git config user.email </span><span class="streamer-sample-blur">you@example.com</span></div>`;

    const mode = segmented(
      [
        { value: "auto", label: "Auto" },
        { value: "on", label: "Always on" },
        { value: "off", label: "Off" },
      ],
      st.mode,
      (v) => {
        st.mode = v;
        markDirty();
      }
    );

    const flag = (key: "terminals" | "editor" | "app" | "keys" | "secrets" | "emails" | "cards" | "ips" | "userPaths") =>
      toggle(st[key], (v) => {
        st[key] = v;
        markDirty();
      });

    // Custom words, as chips.
    const chips = document.createElement("div");
    chips.className = "dict-chips";
    const chipInput = document.createElement("input");
    chipInput.type = "text";
    chipInput.className = "dict-chip-input";
    chipInput.placeholder = "Add a name, client, address…";
    chipInput.spellcheck = false;
    chipInput.dataset.otNoredact = "";
    const renderChips = () => {
      chips.replaceChildren(
        ...st.customTerms.map((word, i) => {
          const chip = document.createElement("span");
          chip.className = "dict-chip";
          // The words themselves are what must never be on stream.
          chip.dataset.otNoredact = "";
          const t = document.createElement("span");
          t.textContent = word;
          const x = btn("streamer-chip-x", "×", () => {
            st.customTerms.splice(i, 1);
            markDirty();
            renderChips();
            chipInput.focus();
          });
          x.title = `Remove ${word}`;
          chip.append(t, x);
          return chip;
        }),
        chipInput
      );
    };
    const addTerms = (raw: string) => {
      const have = new Set(st.customTerms.map((w) => w.toLowerCase()));
      let changed = false;
      for (const w of raw.split(/[,\n]/).map((x) => x.trim()).filter((x) => x.length >= 2)) {
        if (have.has(w.toLowerCase())) continue;
        have.add(w.toLowerCase());
        st.customTerms.push(w);
        changed = true;
      }
      if (changed) {
        markDirty();
        renderChips();
      }
      chipInput.value = "";
      chipInput.focus();
    };
    chipInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === ",") {
        e.preventDefault();
        addTerms(chipInput.value);
      } else if (e.key === "Backspace" && !chipInput.value && st.customTerms.length) {
        st.customTerms.pop();
        markDirty();
        renderChips();
        chipInput.focus();
      }
    });
    chipInput.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text") ?? "";
      if (/[,\n]/.test(text)) {
        e.preventDefault();
        addTerms(text);
      }
    });
    chipInput.addEventListener("blur", () => {
      if (chipInput.value.trim()) addTerms(chipInput.value);
    });
    chips.addEventListener("click", (e) => {
      if (e.target === chips) chipInput.focus();
    });
    renderChips();

    // Texts marked "Not a secret" from the hover menu. Marked live (saved
    // straight away), so the draft follows the store here.
    st.notSecrets ??= [];
    const allowed = document.createElement("div");
    allowed.className = "dict-chips streamer-allowed";
    const renderAllowed = () => {
      if (!st.notSecrets.length) {
        const empty = document.createElement("span");
        empty.className = "streamer-allowed-empty";
        empty.textContent = "Nothing yet. Rest the pointer on hidden text for a moment and choose Not a secret.";
        allowed.replaceChildren(empty);
        return;
      }
      allowed.replaceChildren(
        ...st.notSecrets.map((word, i) => {
          const chip = document.createElement("span");
          chip.className = "dict-chip";
          chip.dataset.otNoredact = "";
          const t = document.createElement("span");
          t.textContent = word.length > 48 ? word.slice(0, 22) + "…" + word.slice(-22) : word;
          t.title = word;
          const x = btn("streamer-chip-x", "×", () => {
            st.notSecrets.splice(i, 1);
            markDirty();
            renderAllowed();
          });
          x.title = "Hide it again";
          chip.append(t, x);
          return chip;
        })
      );
    };
    renderAllowed();
    let seenAllowed = new Set(store.state.settings.streamer.notSecrets ?? []);
    const offAllowed = onStreamerChange(() => {
      // The section is rebuilt on every render: let go of old copies.
      if (sectionBuilt && !sec.isConnected) return void offAllowed();
      const now = new Set(store.state.settings.streamer.notSecrets ?? []);
      let changed = false;
      for (const v of now) if (!seenAllowed.has(v) && !st.notSecrets.includes(v)) (st.notSecrets.push(v), (changed = true));
      for (const v of seenAllowed) {
        const i = now.has(v) ? -1 : st.notSecrets.indexOf(v);
        if (i >= 0) (st.notSecrets.splice(i, 1), (changed = true));
      }
      seenAllowed = now;
      if (changed) renderAllowed();
    });

    const sensitive = toggle(st.hideSensitiveScreens, (v) => {
      st.hideSensitiveScreens = v;
      markDirty();
    });

    const kb = (a: "toggleStreamer" | "toggleCaptureHidden") => prettyChord(s.keybinds[a]);

    const sub = (text: string) => {
      const h = document.createElement("h3");
      h.className = "streamer-subhead";
      h.textContent = text;
      h.dataset.search = `streamer ${text}`.toLowerCase();
      return h;
    };

    let sectionBuilt = false;
    const sec: HTMLElement = section(
      "Streamer mode",
      "Hides keys, passwords and personal details on screen while you stream or record. Hover hidden text and click to see it for a moment.",
      [
        notice,
        sample,
        field("Turn on", mode, {
          desc: "Auto turns it on while OBS, Streamlabs, XSplit, Twitch Studio, vMix, Bandicam, Camtasia, Loom or a similar app is running.",
          keywords: "obs stream recording twitch youtube live",
        }),
        field("Status", streamerStatus, { keywords: "detected running" }),
        sub("Where"),
        field("Terminals", flag("terminals"), { desc: "Every pane, including agents and full-screen apps." }),
        field("Editor and files", flag("editor"), {
          desc: "Code, Markdown and previews. In .env files every value is hidden.",
          keywords: "env dotenv",
        }),
        field("Threads and panels", flag("app"), {
          desc: "Threads, the Agents panel, the inbox, tasks and the rest of the app.",
        }),
        sub("What"),
        field("API keys and tokens", flag("keys"), {
          desc: "OpenAI, Anthropic, OpenRouter, GitHub, AWS, Google, Stripe, Supabase, Slack, JWTs, private keys and 40+ more.",
        }),
        field("Passwords and secrets", flag("secrets"), {
          desc: "Values of password=, token:, secret… plus database URLs, Bearer tokens and secret URL parameters.",
        }),
        field("Email addresses", flag("emails")),
        field("Card numbers", flag("cards"), { desc: "Only numbers that pass the card checksum." }),
        field("Public IP addresses", flag("ips"), { desc: "Off by default: it can catch version numbers like 1.2.3.4." }),
        field("Your username in paths", flag("userPaths"), {
          desc: "C:\\Users\\you shows as C:\\Users\\•••. Off by default: it's in every prompt.",
        }),
        field("Always hide", chips, {
          stack: true,
          desc: "Your real name, clients, an address: any word here is hidden wherever it shows up.",
          keywords: "custom words names terms",
        }),
        field("Not secrets", allowed, {
          stack: true,
          desc: "Text you marked as a false positive is never hidden. Remove one to hide it again.",
          keywords: "false positive allow whitelist ignore not a secret",
        }),
        sub("Screen capture"),
        field("Hide key and account settings", sensitive, {
          desc: "While streamer mode is on and Settings shows API keys or accounts, OpenTerm vanishes from OBS and screen shares. An amber frame shows you when it's hidden.",
          keywords: "capture obs window exclude",
        }),
        field("Hide the whole window", captureBtn, {
          desc: `Works any time, even with streamer mode off. Shortcut: ${kb("toggleCaptureHidden")}. Streamer mode on/off: ${kb("toggleStreamer")}.`,
          keywords: "panic capture obs hide window",
        }),
      ],
      { keywords: "streamer stream obs twitch youtube recording privacy secrets blur hide keys capture", className: "streamer-section" }
    );
    sec.id = "settings-streamer";
    const secTitle = sec.querySelector(".settings-section-head h2");
    if (secTitle) {
      const beta = document.createElement("span");
      beta.className = "streamer-beta";
      beta.textContent = "Beta";
      secTitle.appendChild(beta);
    }
    sectionBuilt = true;
    return sec;
  }

  // ---------------------------------------------------------------- render
  function render(): void {
    const s = draft;
    const cats: Record<CatId, HTMLElement[]> = {
      appearance: [],
      accounts: [],
      ai: [],
      stats: [],
      threads: [],
      dictation: [],
      notifications: [],
      keyboard: [],
      sessions: [],
      about: [],
    };

    // ==================== Appearance ====================
    const themeGrid = document.createElement("div");
    themeGrid.className = "theme-picker";
    const categories: Theme["category"][] = ["Minimal", "Classic", "Wild"];
    for (const category of categories) {
      const group = document.createElement("div");
      group.className = "theme-group";
      const groupLabel = document.createElement("h3");
      groupLabel.className = "theme-group-label";
      groupLabel.textContent = category;
      const cards = document.createElement("div");
      cards.className = "theme-cards";
      for (const theme of THEMES.filter((t) => t.category === category)) cards.appendChild(themeCard(theme));
      group.append(groupLabel, cards);
      themeGrid.appendChild(group);
    }
    themeGrid.dataset.search = ["theme color dark light", ...THEMES.map((t) => t.name)].join(" ").toLowerCase();
    cats.appearance.push(
      section("Theme", "Colors for the whole app.", [themeGrid], { keywords: "theme colors palette dark light" })
    );

    cats.appearance.push(
      section(
        "Title bar",
        "What sits in the middle of the window's title bar. Drag to reorder.",
        [
          titlebarEditor(s),
          field(
            "Hide Now playing while paused",
            toggle(s.mediaOnlyWhilePlaying, (v) => {
              s.mediaOnlyWhilePlaying = v;
              markDirty();
            }),
            {
              desc: "Now playing follows Spotify, YouTube Music in your browser, and anything else in Windows' media controls. Click it for the full player; scroll over it for volume.",
              keywords: "music spotify youtube media paused",
            }
          ),
        ],
        { keywords: "title bar titlebar widgets now playing music spotify youtube media player clock session folder path" }
      )
    );

    // Live preview of the terminal text settings, drawn in the selected theme.
    const theme = THEMES.find((t) => t.id === s.theme) ?? THEMES[0];
    const preview = document.createElement("div");
    preview.className = "term-preview";
    preview.setAttribute("aria-hidden", "true");
    preview.style.setProperty("--pv-bg", theme.vars["--bg-pane"]);
    preview.style.setProperty("--pv-text", theme.vars["--text"]);
    preview.style.setProperty("--pv-dim", theme.vars["--text-dim"]);
    preview.style.setProperty("--pv-accent", theme.vars["--accent"]);
    preview.style.setProperty("--pv-border", theme.vars["--border"]);
    preview.innerHTML =
      `<div><span class="pv-prompt">PS C:\\dev\\openterm&gt;</span> git status</div>` +
      `<div class="pv-dim">On branch main — nothing to commit, working tree clean</div>` +
      `<div><span class="pv-prompt">PS C:\\dev\\openterm&gt;</span> <span class="pv-cursor"></span></div>`;
    const paintPreview = () => {
      preview.style.fontFamily = s.fontFamily;
      preview.style.fontSize = `${s.fontSize}px`;
      preview.style.padding = `${s.padding}px`;
      preview.querySelector<HTMLElement>(".pv-cursor")!.className =
        `pv-cursor ${s.cursorStyle}${s.cursorBlink ? " blink" : ""}`;
    };
    paintPreview();

    const fontSize = range(s.fontSize, 9, 24, (v) => {
      s.fontSize = v;
      paintPreview();
      markDirty();
    });

    const fontFamily = document.createElement("input");
    fontFamily.type = "text";
    fontFamily.value = s.fontFamily;
    fontFamily.spellcheck = false;
    const fontList = document.createElement("datalist");
    fontList.id = "settings-font-stacks";
    for (const f of [
      '"Cascadia Mono", Consolas, monospace',
      '"Cascadia Code", Consolas, monospace',
      '"JetBrains Mono", Consolas, monospace',
      '"Fira Code", Consolas, monospace',
      "Consolas, monospace",
      '"Courier New", monospace',
    ]) {
      const o = document.createElement("option");
      o.value = f;
      fontList.appendChild(o);
    }
    fontFamily.setAttribute("list", fontList.id);
    fontFamily.addEventListener("input", () => {
      s.fontFamily = fontFamily.value.trim() || '"Cascadia Mono", Consolas, monospace';
      paintPreview();
      markDirty();
    });
    const fontWrap = document.createElement("div");
    fontWrap.className = "control-wide";
    fontWrap.append(fontFamily, fontList);

    const cursorStyle = segmented(
      [
        { value: "bar", label: "Bar" },
        { value: "block", label: "Block" },
        { value: "underline", label: "Underline" },
      ],
      s.cursorStyle,
      (v) => {
        s.cursorStyle = v;
        paintPreview();
        markDirty();
      }
    );

    const cursorBlink = toggle(s.cursorBlink, (v) => {
      s.cursorBlink = v;
      paintPreview();
      markDirty();
    });

    const padding = range(s.padding, 0, 24, (v) => {
      s.padding = v;
      paintPreview();
      markDirty();
    });

    const editorFontSize = range(s.editorFontSize, 9, 28, (v) => {
      s.editorFontSize = v;
      markDirty();
    });

    cats.appearance.push(
      section(
        "Terminal text",
        "Font, cursor and spacing inside every pane.",
        [
          preview,
          field("Font size", fontSize, { keywords: "text zoom" }),
          field("Font family", fontWrap, { desc: "Any installed monospace font stack.", keywords: "typeface" }),
          field("Cursor style", cursorStyle, { keywords: "caret" }),
          field("Blinking cursor", cursorBlink, { keywords: "caret blink" }),
          field("Pane padding", padding, { desc: "Space between a pane's edge and its text.", keywords: "spacing margin" }),
        ],
        { keywords: "font cursor appearance" }
      )
    );

    cats.appearance.push(
      section(
        "Editor text",
        "Text size inside the file editor — code, Markdown preview and WYSIWYG.",
        [
          field("Editor text size", editorFontSize, {
            desc: "Ctrl+= and Ctrl+− change this while a file is in front of you.",
            keywords: "file editor font zoom code markdown",
          }),
        ],
        { keywords: "editor file font zoom" }
      )
    );

    cats.appearance.push(streamerSection(s));

    // ==================== Terminal ====================
    const SHELL_PRESETS: { label: string; value: string }[] = [
      { label: "Windows PowerShell", value: "powershell.exe" },
      { label: "PowerShell 7", value: "pwsh.exe" },
      { label: "Command Prompt", value: "cmd.exe" },
      { label: "Git Bash", value: "C:\\Program Files\\Git\\bin\\bash.exe" },
    ];
    const CUSTOM_SHELL = "__custom__";

    const shellPreset = document.createElement("select");
    for (const { label, value } of SHELL_PRESETS) {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = label;
      shellPreset.appendChild(o);
    }
    const customOpt = document.createElement("option");
    customOpt.value = CUSTOM_SHELL;
    customOpt.textContent = "Custom…";
    shellPreset.appendChild(customOpt);

    const shellCustom = document.createElement("input");
    shellCustom.type = "text";
    shellCustom.placeholder = "Path to shell executable";
    shellCustom.spellcheck = false;

    const isPreset = SHELL_PRESETS.some((p) => p.value === s.shell);
    shellPreset.value = isPreset ? s.shell : CUSTOM_SHELL;
    shellCustom.value = s.shell;
    shellCustom.hidden = isPreset;

    shellPreset.addEventListener("change", () => {
      if (shellPreset.value === CUSTOM_SHELL) {
        shellCustom.hidden = false;
        shellCustom.focus();
      } else {
        shellCustom.hidden = true;
        s.shell = shellPreset.value;
        markDirty();
      }
    });
    shellCustom.addEventListener("input", () => {
      s.shell = shellCustom.value.trim() || "powershell.exe";
      markDirty();
    });

    const shellWrap = document.createElement("div");
    shellWrap.className = "shell-select-wrap";
    shellWrap.append(shellPreset, shellCustom);

    const scrollback = document.createElement("input");
    scrollback.type = "number";
    scrollback.min = "500";
    scrollback.max = "100000";
    scrollback.step = "500";
    scrollback.value = String(s.scrollback);
    scrollback.addEventListener("change", () => {
      s.scrollback = Math.max(500, Math.min(100000, Number(scrollback.value) || 8000));
      scrollback.value = String(s.scrollback);
      markDirty();
    });
    const scrollWrap = document.createElement("div");
    scrollWrap.className = "input-suffix";
    const scrollUnit = document.createElement("span");
    scrollUnit.textContent = "lines";
    scrollWrap.append(scrollback, scrollUnit);

    cats.appearance.push(
      section(
        "Shell",
        null,
        [
          field("Default shell", shellWrap, {
            desc: "What new terminals run. Existing terminals keep their shell.",
            keywords: "powershell cmd bash pwsh",
          }),
          field("Scrollback", scrollWrap, { desc: "How much history each pane keeps (500–100,000).", keywords: "history buffer lines" }),
        ],
        { keywords: "shell" }
      )
    );

    const externalTerminalDrag = toggle(s.externalTerminalDrag, (v) => {
      s.externalTerminalDrag = v;
      markDirty();
    });
    const shellIntegration = toggle(s.shellIntegration, (v) => {
      s.shellIntegration = v;
      markDirty();
    });

    cats.appearance.push(
      section(
        "Windows integration",
        null,
        [
          field("Open folders in OpenTerm", shellIntegration, {
            desc: "Adds OpenTerm to Explorer's address bar and folder right-click menu.",
            tip:
              "Type “OpenTerm” in any folder's address bar (or right-click a folder → " +
              "Open in OpenTerm) to get a session rooted there. If OpenTerm is already " +
              "running it reuses that window, and a folder that already has a session " +
              "just brings it forward. Registers under your own user account only.",
            keywords: "explorer context menu shell integration",
          }),
          field("Drag in external terminals", externalTerminalDrag, {
            desc: "Drag terminal windows opened outside OpenTerm straight into a pane.",
            keywords: "window dock",
          }),
        ],
        { keywords: "windows explorer" }
      )
    );

    // ==================== Accounts ====================
    cats.accounts.push(accountsTab.el);
    cats.stats.push(statsTab.el);

    // ==================== AI & Agents ====================
    const resumeAgents = toggle(s.resumeAgentSessions, (v) => {
      s.resumeAgentSessions = v;
      markDirty();
      render(); // refresh the explanation for the new state
    });

    cats.ai.push(
      section(
        "Agent conversations",
        null,
        [
          field("Resume conversations on restart", resumeAgents, {
            desc: s.resumeAgentSessions
              ? "Each pane reopens the exact conversation it was running."
              : "Agent CLIs start a brand-new conversation when the app reopens.",
            tip: s.resumeAgentSessions
              ? "Each pane reopens the specific conversation it was running, by session id " +
                "(`claude --resume <id>`), so panes that ran different chats each get their own back. " +
                "Panes with no recorded session fall back to `--continue`."
              : "A pane that last ran `claude` relaunches as plain `claude`, starting a brand-new " +
                "conversation with no memory of the previous one. Your old sessions aren't deleted — just not reopened.",
            keywords: "claude codex resume continue session",
          }),
        ],
        { keywords: "agent" }
      )
    );

    const keyWrap = keyControl("openrouter", "OpenRouter API key", "sk-or-…");

    const hasKey = hasSecret("openrouter");
    const aiInbox = toggle(s.aiInboxSummaries, (v) => {
      s.aiInboxSummaries = v;
      markDirty();
    });

    const aiCards = toggle(s.agentCardSummaries, (v) => {
      s.agentCardSummaries = v;
      markDirty();
    });

    // Each mode that lets the assistant act is its own opt-in. Auto builds on
    // Act, so turning Act off takes Auto with it.
    const allowAct = toggle(s.assistantAllowAct, (v) => {
      s.assistantAllowAct = v;
      if (!v) s.assistantAllowAuto = false;
      markDirty();
      render();
    });
    const allowAuto = toggle(s.assistantAllowAct && s.assistantAllowAuto, (v) => {
      s.assistantAllowAuto = v;
      markDirty();
    });
    allowAuto.disabled = !s.assistantAllowAct;
    const autoField = field("Allow Auto mode", allowAuto, {
      desc: s.assistantAllowAct
        ? "The assistant acts without asking. Setting changes, risky commands, closing busy terminals and prompts that ask an agent to do something risky still need your approval."
        : "Needs Act mode first.",
      keywords: "agents panel assistant auto mode actions autonomous",
    });
    autoField.classList.toggle("is-disabled", !s.assistantAllowAct);

    const assistantModel = document.createElement("input");
    assistantModel.type = "text";
    assistantModel.value = s.assistantModel;
    assistantModel.placeholder = "deepseek/deepseek-v4-flash";
    assistantModel.spellcheck = false;
    assistantModel.addEventListener("input", () => {
      s.assistantModel = assistantModel.value.trim();
      markDirty();
    });

    cats.ai.push(
      section(
        "OpenRouter",
        "Optional. Powers the Agents panel assistant, prompt refinement before delegating tasks, AI-named inbox items and AI backup search.",
        [
          field("API key", keyWrap, {
            stack: true,
            tip:
              "Used to have an AI clarify a task's prompt before it's delegated to an agent. " +
              "Without a key, tasks are delegated exactly as written.",
            keywords: "openrouter token secret llm",
          }),
          field("Name inbox notifications with AI", aiInbox, {
            desc: hasKey
              ? "Approval prompts and errors get a short name and description. The original text stays on hover."
              : "Needs an API key — without one, notifications show the raw terminal text.",
            keywords: "summaries summary inbox",
          }),
          field("Summarize agents with AI", aiCards, {
            desc: hasKey
              ? "While the Agents panel is open, each agent gets a one-line name for its task and current state. Refreshes when an agent gets a new prompt or changes state."
              : "Needs an API key. Without one, the list shows the last prompt and screen line.",
            keywords: "agents panel cards summary sidebar assistant",
          }),
          field("Allow Act mode", allowAct, {
            desc: "The Agents panel assistant can arrange panes, run commands in idle shells, prompt idle agents and manage tasks, sessions and settings. You approve every action first, except task edits.",
            keywords: "agents panel assistant act mode actions approve",
          }),
          autoField,
          field("Assistant model", assistantModel, {
            desc: "Any OpenRouter model id. Leave empty for DeepSeek V4 Flash (cheap and fast). A stronger model follows multi-step Act and Auto requests more reliably, at a higher cost per question.",
            keywords: "agents panel assistant model openrouter llm deepseek claude",
          }),
        ],
        { keywords: "openrouter ai api key" }
      )
    );

    // Voice mode talks to Google directly (Gemini Live), so it has its own key.
    const geminiWrap = keyControl("gemini", "Gemini API key", "AIza…");

    const voiceName = document.createElement("select");
    for (const v of VOICES) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = v;
      voiceName.appendChild(o);
    }
    voiceName.value = VOICES.includes(s.voiceName) ? s.voiceName : DEFAULT_VOICE;
    voiceName.addEventListener("change", () => {
      s.voiceName = voiceName.value;
      markDirty();
    });

    // Hear the selected voice before committing to it. Uses the saved key and
    // the model currently in the box, saved or not.
    const voiceStatus = document.createElement("span");
    voiceStatus.className = "field-hint";
    let sample: VoicePreview | null = null;
    const voicePreview = btn("btn-secondary", "Preview", () => {
      if (sample) {
        sample.stop();
        return;
      }
      voiceStatus.className = "field-hint";
      if (!hasSecret("gemini")) {
        voiceStatus.textContent = "Save a Gemini API key first.";
        return;
      }
      voiceStatus.textContent = "";
      voicePreview.textContent = "Stop";
      const mine = previewVoice(voiceModel.value.trim() || DEFAULT_LIVE_MODEL, voiceName.value);
      sample = mine;
      mine.done
        .catch((e: unknown) => {
          voiceStatus.textContent = `Failed: ${e instanceof Error ? e.message : String(e)}`;
          voiceStatus.classList.add("bad");
        })
        .finally(() => {
          if (sample !== mine) return;
          sample = null;
          voicePreview.textContent = "Preview";
        });
    });
    // Picking another voice mid-sample plays the new one straight away.
    voiceName.addEventListener("change", () => {
      if (!sample) return;
      sample.stop();
      sample = null;
      voicePreview.click();
    });
    const voiceRow = document.createElement("div");
    voiceRow.className = "key-input-row";
    voiceRow.append(voiceName, voicePreview);
    const voiceWrap = document.createElement("div");
    voiceWrap.className = "control-stack";
    voiceWrap.append(voiceRow, voiceStatus);

    const voiceAvatar = document.createElement("select");
    for (const [value, label] of [["orb", "Orb"], ["buddy", "Buddy"], ["byte", "Byte"]]) {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = label;
      voiceAvatar.appendChild(o);
    }
    voiceAvatar.value = s.voiceAvatar;
    voiceAvatar.addEventListener("change", () => {
      const v = voiceAvatar.value;
      s.voiceAvatar = v === "buddy" || v === "byte" ? v : "orb";
      markDirty();
    });

    const voiceModel = document.createElement("input");
    voiceModel.type = "text";
    voiceModel.value = s.voiceModel;
    voiceModel.placeholder = DEFAULT_LIVE_MODEL;
    voiceModel.spellcheck = false;
    voiceModel.addEventListener("input", () => {
      s.voiceModel = voiceModel.value.trim();
      markDirty();
    });

    cats.ai.push(
      section(
        "Voice assistant",
        "Optional. Talk to the Agents panel assistant out loud: the waveform button in its chat starts a live conversation. Runs on Google's Gemini Live with your own key.",
        [
          field("Gemini API key", geminiWrap, {
            stack: true,
            desc: "Free to create at aistudio.google.com/apikey, no card needed. On Google's free tier your conversations may be used to improve their products; the paid tier isn't.",
            tip: "While a voice conversation runs, your microphone audio goes to Google, along with the terminal text the assistant reads to answer you.",
            keywords: "gemini google voice live token secret speech talk microphone",
          }),
          field("Voice", voiceWrap, {
            stack: true,
            desc: "Applies from the next conversation.",
            keywords: "voice assistant speech speaker gemini",
          }),
          field("Avatar", voiceAvatar, {
            desc: "Buddy is a blob and Byte a tiny retro monitor. Both lip-sync to the assistant, follow your cursor, doze off when you mute and react when you poke them.",
            keywords: "voice assistant avatar orb buddy byte character face animation robot monitor",
          }),
          field("Voice model", voiceModel, {
            desc: `Any Gemini Live model id. Leave empty for ${DEFAULT_LIVE_MODEL}.`,
            keywords: "voice assistant model gemini live",
          }),
        ],
        { keywords: "voice gemini google live talk speech microphone api key" }
      )
    );

    // Each area the assistant can reach is its own switch. A missing key
    // counts as on.
    const perms: [AssistantPerm, string, string][] = [
      ["layout", "Arrange panes", "Open, split, close, resize and rename terminals."],
      ["input", "Type into terminals", "Run commands in idle shells and prompt idle agents."],
      ["tasks", "Create and edit tasks", "Add tasks to the Tasks panel and edit them. Runs without asking, in Act and Auto."],
      ["sessions", "Create and edit sessions", "Start new sessions, rename them, change their colour or folder."],
      ["ui", "Show and hide panels", "Toggle the sidebar, Tasks panel, inbox and Settings page, and switch sessions."],
      ["media", "Music and timers", "See what's playing and control it (play, pause, skip, volume), and set, pause and cancel timers. Runs without asking, in Act and Auto."],
      ["usage", "Read usage and cost", "See tokens, cost and active time per terminal and session."],
      [
        "settings",
        "Change settings",
        "Appearance, terminal and notification settings only, and you approve every change, even in Auto. API keys, the assistant's own modes, model and permissions, the shell, dictation and keybinds are always off limits.",
      ],
    ];
    cats.ai.push(
      section(
        "Assistant permissions",
        "What the Agents panel assistant may touch. Acting still needs Act or Auto mode; these switches narrow it further.",
        perms.map(([key, label, desc]) =>
          field(
            label,
            toggle(s.assistantPerms[key] !== false, (v) => {
              s.assistantPerms = { ...s.assistantPerms, [key]: v };
              markDirty();
            }),
            { desc, keywords: "agents panel assistant permissions allow access" }
          )
        ),
        { keywords: "assistant permissions agents access" }
      )
    );

    cats.ai.push(harnessSection);

    // ==================== Threads ====================
    const th = {
      enabled: s.threads?.enabled !== false,
      sessionsTab: s.threads?.sessionsTab !== false,
      tools: { ...(s.threads?.tools ?? {}) },
    };
    const setTh = (p: Partial<typeof th>): void => {
      Object.assign(th, p);
      s.threads = { enabled: th.enabled, sessionsTab: th.sessionsTab, tools: { ...th.tools } };
      markDirty();
    };
    cats.threads.push(
      section(
        "Threads",
        "Agents as conversations, next to the pane layout. Switch with the Sessions, Threads, Files toggle at the top of the sidebar.",
        [
          field(
            "Show Threads",
            toggle(th.enabled, (v) => {
              setTh({ enabled: v, sessionsTab: v ? th.sessionsTab : true });
              render();
            }),
            { desc: "Off hides the Threads tab. Your threads are kept for when you turn it back on.", keywords: "threads chat mode enable disable conversations" }
          ),
          field(
            "Show Sessions",
            toggle(th.sessionsTab, (v) => {
              setTh({ sessionsTab: v, enabled: v ? th.enabled : true });
              render();
            }),
            { desc: "Off hides the Sessions tab for a chat-only OpenTerm. Terminals you already have keep running.", keywords: "sessions panes terminals hide" }
          ),
        ],
        { keywords: "threads sessions mode tabs" }
      )
    );
    const groupRows = (kind: "openterm" | "builtin") =>
      TOOL_GROUPS.filter((g) => g.kind === kind).map((g) =>
        field(
          g.label,
          toggle(th.tools[g.id] !== false, (v) => setTh({ tools: { ...th.tools, [g.id]: v } })),
          { desc: g.desc, keywords: "threads agent tools " + g.label.toLowerCase() }
        )
      );
    const presets = document.createElement("div");
    presets.className = "th-presets";
    const onCount = TOOL_GROUPS.filter((g) => th.tools[g.id] !== false).length;
    for (const [label, tools] of [
      ["Everything", {}],
      ["Minimal", Object.fromEntries(TOOL_GROUPS.map((g) => [g.id, g.id === "images"]))],
    ] as const) {
      const b = document.createElement("button");
      b.className = "btn-secondary";
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", () => {
        setTh({ tools: { ...tools } });
        render();
      });
      presets.appendChild(b);
    }
    cats.threads.push(
      section(
        "Agent tools",
        `What thread agents can use beyond reading and editing code. Every tool's description is sent with every request, so fewer tools save usage on smaller plans. ${onCount} of ${TOOL_GROUPS.length} on. Applies from the agent's next message.`,
        [field("Preset", presets, { desc: "Minimal keeps only Show images.", keywords: "threads tools preset minimal everything" }), ...groupRows("openterm")],
        { keywords: "threads agent tools mcp openterm" }
      )
    );
    cats.threads.push(
      section("Claude Code extras", "Built-in tools and your own MCP servers. Switching them off removes them from the agent's context entirely.", groupRows("builtin"), {
        keywords: "threads claude tools web subagents skills mcp",
      })
    );

    // ==================== Dictation ====================
    cats.dictation.push(dictationTab.render());

    // ==================== Notifications ====================
    const soundNotifications = toggle(s.soundNotifications, (v) => {
      s.soundNotifications = v;
      markDirty();
      render(); // enable/disable the sound picker
    });

    const soundPathWrap = document.createElement("div");
    soundPathWrap.className = "path-wrap";
    // Built-in presets, plus the custom file (when one is picked) as its own
    // entry. Choosing a preset drops the custom file and previews the chime.
    const CUSTOM_SOUND = "__custom__";
    const soundSelect = document.createElement("select");
    soundSelect.className = "sound-preset-select";
    for (const { value, label } of SOUND_PRESETS) {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = label;
      soundSelect.appendChild(o);
    }
    if (s.soundPath) {
      const o = document.createElement("option");
      o.value = CUSTOM_SOUND;
      o.textContent = `Custom: ${s.soundPath.split(/[\\/]/).pop()!}`;
      soundSelect.appendChild(o);
      soundSelect.title = s.soundPath;
    }
    soundSelect.value = s.soundPath ? CUSTOM_SOUND : s.soundPreset;
    soundSelect.addEventListener("change", () => {
      const preset = SOUND_PRESETS.find((p) => p.value === soundSelect.value);
      if (!preset) return;
      s.soundPreset = preset.value;
      s.soundPath = null;
      markDirty();
      render();
      void invoke("play_attention_sound", { path: null, preset: preset.value });
    });
    const soundBrowseBtn = btn("btn-secondary", "Custom…", async () => {
      const file = await openFileDialog({
        title: "Custom attention sound",
        filters: [{ name: "Audio", extensions: ["wav", "mp3", "ogg", "flac"] }],
      });
      if (typeof file === "string") {
        s.soundPath = file;
        markDirty();
        render();
      }
    });
    const soundTestBtn = btn("btn-ghost", "▶ Play", () => {
      void invoke("play_attention_sound", { path: s.soundPath, preset: s.soundPreset });
    });
    soundPathWrap.append(soundSelect, soundBrowseBtn, soundTestBtn);

    const soundField = field("Sound", soundPathWrap, {
      desc: "Pick one of the built-in chimes, or use your own audio file.",
      keywords: "custom audio chime preset wav mp3 glass mallet halo dot duo pluck classic",
    });
    soundField.classList.toggle("is-disabled", !s.soundNotifications);

    const approvalSound = toggle(s.assistantApprovalSound, (v) => {
      s.assistantApprovalSound = v;
      markDirty();
    });

    const taskbarFlash = toggle(s.taskbarFlash, (v) => {
      s.taskbarFlash = v;
      markDirty();
    });

    const agentHooks = toggle(s.agentHooks, (v) => {
      s.agentHooks = v;
      markDirty();
    });

    const hearTimer = (what: "tick" | "ring", text: string) =>
      btn("btn-secondary", text, () => void invoke("timer_preview", { what, duck: s.timerDuckAudio }));
    const previews = document.createElement("div");
    previews.className = "tm-preview-row";
    previews.append(hearTimer("tick", "Hear the ticking"), hearTimer("ring", "Hear the alarm"));
    cats.notifications.push(
      section(
        "Timers",
        "Set them from the timer in the title bar, or ask the assistant.",
        [
          field(
            "Finish animation",
            toggle(s.timerAnimation, (v) => {
              s.timerAnimation = v;
              markDirty();
            }),
            { desc: "The ring closes into a striking alarm clock, with ripples running out of the title bar.", keywords: "timer animation alarm clock" }
          ),
          field(
            "Tick through the last 15 seconds",
            toggle(s.timerTickSound, (v) => {
              s.timerTickSound = v;
              markDirty();
            }),
            { keywords: "timer tick sound countdown" }
          ),
          field(
            "Alarm sound",
            toggle(s.timerRingSound, (v) => {
              s.timerRingSound = v;
              markDirty();
            }),
            { desc: "Rings until you stop it, or by itself for 45 seconds. The finished timer stays in the title bar and the inbox either way.", keywords: "timer ring alarm sound bell" }
          ),
          field(
            "Lower music while the alarm starts",
            toggle(s.timerDuckAudio, (v) => {
              s.timerDuckAudio = v;
              markDirty();
            }),
            {
              desc: "Other apps (Spotify, a browser tab) dip for about three seconds so you hear the alarm, then come back to their volume.",
              keywords: "timer duck music volume lower alarm",
            }
          ),
          field("Preview", previews, { keywords: "timer sound listen preview" }),
        ],
        { keywords: "timer timers countdown pomodoro alarm focus goal" }
      )
    );

    cats.notifications.push(
      section(
        "Attention alerts",
        "What happens when a terminal is waiting on your input.",
        [
          field("Play a sound", soundNotifications, { keywords: "audio chime alert" }),
          soundField,
          field("Flash taskbar icon", taskbarFlash, { keywords: "taskbar blink" }),
          field("Exact agent status", agentHooks, {
            desc: "Claude Code and Codex report when they're working, waiting on you or running sub-agents, instead of OpenTerm reading it off the screen.",
            tip:
              "Adds a small OpenTerm hook to Claude Code's settings.json and Codex's hooks.json " +
              "(and marks it trusted in Codex). It only reports status — it never approves or " +
              "blocks anything — and does nothing outside OpenTerm. Agents started before you " +
              "turn this on pick it up on their next launch. Turning it off removes the hook.",
            keywords: "hooks claude codex status permission subagent detection exact",
          }),
          field("Chime when the assistant needs approval", approvalSound, {
            desc: "Plays the sound above when the Agents panel asks you to approve an action.",
            keywords: "agents panel assistant approve act auto chime sound",
          }),
        ],
        { keywords: "attention alert" }
      )
    );

    const kinds = Object.keys(KIND_TITLE) as InboxKind[];
    const kindList = document.createElement("div");
    kindList.className = "notif-kind-list";
    for (const kind of kinds) {
      const row = document.createElement("label");
      row.className = "notif-kind-row";
      row.dataset.search = `${KIND_TITLE[kind]} ${KIND_HINT[kind]}`.toLowerCase();
      const info = document.createElement("span");
      info.className = "notif-kind-info";
      const title = document.createElement("span");
      title.className = "notif-kind-title";
      title.textContent = KIND_TITLE[kind];
      const hint = document.createElement("span");
      hint.className = "notif-kind-hint";
      hint.textContent = KIND_HINT[kind];
      hint.title = KIND_HINT[kind];
      info.append(title, hint);
      const cb = toggle(s.inboxNotifications[kind] !== false, (v) => {
        s.inboxNotifications[kind] = v;
        markDirty();
      });
      row.append(info, cb);
      kindList.appendChild(row);
    }

    const setAllKinds = (on: boolean) => {
      for (const kind of kinds) s.inboxNotifications[kind] = on;
      markDirty();
      render();
    };

    cats.notifications.push(
      section(
        "Inbox",
        "Choose which events land in the inbox. Turning one off skips it entirely — no item, no sound, no taskbar flash.",
        [kindList],
        {
          keywords: "inbox notification events",
          actions: [btn("btn-ghost", "All on", () => setAllKinds(true)), btn("btn-ghost", "All off", () => setAllKinds(false))],
        }
      )
    );

    // ==================== Keyboard ====================
    const table = document.createElement("div");
    table.className = "keybind-table";
    for (const [action, label] of Object.entries(ACTIONS) as [Action, string][]) {
      const row = document.createElement("div");
      row.className = "keybind-row";
      row.dataset.search = `${label} ${prettyChord(s.keybinds[action])}`.toLowerCase();
      const name = document.createElement("span");
      name.textContent = label;
      const kb = document.createElement("button");
      kb.type = "button";
      kb.className = "keybind-btn";
      const chord = prettyChord(s.keybinds[action]);
      kb.textContent = chord || "Not set";
      kb.classList.toggle("unset", !chord);
      kb.addEventListener("click", () => {
        if (recorder.active) return;
        recorder.active = true;
        kb.textContent = "Press keys…";
        kb.classList.add("recording");
        const onKey = (e: KeyboardEvent) => {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Escape") {
            done();
            return;
          }
          const chord = chordFromEvent(e);
          if (!chord) return; // modifier only — keep listening
          // steal the chord from any other action
          for (const a of Object.keys(s.keybinds) as Action[]) {
            if (a !== action && s.keybinds[a] === chord) s.keybinds[a] = "";
          }
          s.keybinds[action] = chord;
          markDirty();
          done();
        };
        const done = () => {
          window.removeEventListener("keydown", onKey, true);
          recorder.active = false;
          recorder.stop = null;
          render();
        };
        recorder.stop = () => {
          window.removeEventListener("keydown", onKey, true);
          recorder.active = false;
          recorder.stop = null;
        };
        window.addEventListener("keydown", onKey, true);
      });
      row.append(name, kb);
      table.appendChild(row);
    }

    const resetBinds = btn("btn-ghost", "Reset to defaults", () => {
      s.keybinds = { ...DEFAULT_KEYBINDS };
      markDirty();
      render();
    });

    cats.keyboard.push(
      section(
        "Shortcuts",
        "Click a shortcut, then press the new key combination. Esc cancels. A combination already in use moves to the new action.",
        [table],
        { keywords: "keybinds hotkeys shortcuts keyboard", actions: [resetBinds] }
      )
    );

    // ==================== Sessions & Backups ====================
    // Acts immediately — this is session data, not a setting, so it doesn't
    // go through the Save draft.
    const archived = store.state.sessions.filter((x) => x.archived);
    setBadge("sessions", archived.length ? String(archived.length) : null);
    let archivedBody: HTMLElement;
    if (archived.length) {
      archivedBody = document.createElement("div");
      archivedBody.className = "archived-list";
      for (const a of archived) archivedBody.appendChild(archivedRow(a));
    } else {
      archivedBody = document.createElement("p");
      archivedBody.className = "settings-empty-note";
      archivedBody.textContent = "Nothing archived right now.";
    }
    cats.sessions.push(
      section(
        "Archived sessions",
        "Hidden from the sidebar with their terminals stopped. Restoring brings back the layout, tasks and folder, and relaunches any agent CLIs. Takes effect right away.",
        [archivedBody],
        { keywords: "archive archived hidden restore" }
      )
    );

    // The AI finder is gated on a key exactly like the other OpenRouter
    // features: visible, disabled, and saying why.
    aiBtn.disabled = !hasKey;
    aiBtn.title = hasKey
      ? "Describe what you lost and let AI pick the backup"
      : "Add an OpenRouter API key under AI & Agents to search backups by description";
    if (!hasKey) aiRow.classList.remove("open");
    cats.sessions.push(backupsSection);

    // ==================== About & Data ====================
    cats.about.push(updatesSection);

    const pathEl = document.createElement("code");
    pathEl.className = "state-path";
    pathEl.textContent = "…";
    void invoke<string>("state_file_path").then((p) => (pathEl.textContent = p));
    const copyBtn = btn("btn-ghost", "Copy", () => {
      void navigator.clipboard.writeText(pathEl.textContent ?? "").then(() => {
        copyBtn.textContent = "Copied";
        setTimeout(() => (copyBtn.textContent = "Copy"), 1200);
      });
    });
    const pathWrap = document.createElement("div");
    pathWrap.className = "path-copy";
    pathWrap.append(pathEl, copyBtn);

    const replayBtn = btn("btn-secondary", "Replay welcome", () => handlers.onReplayWelcome());

    cats.about.push(
      section(
        "Data",
        null,
        [
          field("State file", pathWrap, { stack: true, keywords: "path json location storage" }),
          field("Welcome", replayBtn, {
            desc: "Walk through the first-run setup again: theme, terminal text size and the short tour.",
            keywords: "onboarding welcome tour intro first run getting started",
          }),
        ],
        { keywords: "data state storage onboarding welcome" }
      )
    );

    const resetData = btn("btn-danger", "Reset all data");
    let armed = false;
    resetData.addEventListener("click", () => {
      if (!armed) {
        armed = true;
        resetData.textContent = "Click again to confirm";
        setTimeout(() => {
          armed = false;
          resetData.textContent = "Reset all data";
        }, 3000);
        return;
      }
      handlers.onResetData();
    });
    cats.about.push(
      section(
        "Danger zone",
        null,
        [
          field("Reset all data", resetData, {
            desc: "Deletes every session, task and setting. This can't be undone.",
            keywords: "wipe delete factory",
          }),
        ],
        { className: "danger", keywords: "danger reset" }
      )
    );

    // ==================== assemble ====================
    content.replaceChildren(
      ...CATEGORIES.map((cat) => {
        const wrap = document.createElement("div");
        wrap.className = "settings-cat";
        wrap.dataset.cat = cat.id;
        const head = document.createElement("header");
        head.className = "settings-cat-head";
        const h1 = document.createElement("h1");
        h1.textContent = cat.label;
        const p = document.createElement("p");
        p.textContent = cat.desc;
        head.append(h1, p);
        wrap.append(head, ...cats[cat.id]);
        return wrap;
      }),
      emptyEl
    );

    applyFilter();
    updateSaveState();
  }

  render();
  return {
    el,
    render,
    reset,
    /** Jump straight to one category (e.g. from the dictation tray menu). */
    openCategory: (id: CatId) => selectCategory(id),
    /** Main tells the view when the page is on screen (for streamer mode's
     *  capture hiding of key and account pages). */
    setShown: (v: boolean) => {
      shown = v;
      syncSensitive();
    },
    /** Opens Appearance scrolled to the streamer mode section. */
    openStreamer: () => {
      selectCategory("appearance");
      requestAnimationFrame(() => {
        const sec = content.querySelector<HTMLElement>("#settings-streamer");
        sec?.scrollIntoView({ block: "start", behavior: "smooth" });
      });
    },
  };
}
