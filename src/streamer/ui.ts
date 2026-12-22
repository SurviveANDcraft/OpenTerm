/** Streamer mode's visible side: the title-bar badge and its status card, the
 *  frame shown while the window is hidden from capture, and the toasts that
 *  say when protection turns on or off. The point of all of it: you always
 *  know what's protected, and why. */
import { store } from "../store";
import { prettyChord } from "../keybinds";
import shieldSvg from "@phosphor-icons/core/fill/shield-check-fill.svg?raw";
import eyeSlashSvg from "@phosphor-icons/core/fill/eye-slash-fill.svg?raw";
import {
  captureBlackedOnly,
  captureFailed,
  captureHidden,
  captureHiddenBy,
  hiddenCount,
  isActive,
  onCountChange,
  onNotSecret,
  onStreamerChange,
  reason,
  setCaptureHidden,
  setMode,
  toggleCaptureHidden,
  unmarkNotSecret,
} from "./state";

export interface StreamerUiHandlers {
  /** Open Settings at the streamer mode section. */
  openSettings(): void;
}

const icon = (svg: string, size = 13) => svg.replace("<svg ", `<svg width="${size}" height="${size}" aria-hidden="true" `);

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function mountStreamerUi(tools: HTMLElement, handlers: StreamerUiHandlers): void {
  // ---------------------------------------------------------------- badge
  const badge = h("button", "tb-streamer ot-streamer-ui");
  badge.type = "button";
  badge.tabIndex = -1;
  badge.hidden = true;
  const badgeIcon = h("span", "tb-streamer-icon");
  const badgeLabel = h("span", "tb-streamer-label");
  const badgeCount = h("span", "tb-streamer-count");
  badge.append(badgeIcon, badgeLabel, badgeCount);
  tools.prepend(badge);

  // ---------------------------------------------------------------- card
  const card = h("div", "streamer-card ot-streamer-ui");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "Streamer mode");
  document.body.appendChild(card);
  let cardOpen = false;

  const closeCard = () => {
    if (!cardOpen) return;
    cardOpen = false;
    card.classList.remove("open");
    badge.classList.remove("pressed");
  };
  const openCard = () => {
    cardOpen = true;
    renderCard();
    const r = badge.getBoundingClientRect();
    const w = 320;
    card.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
    card.style.top = `${r.bottom + 8}px`;
    card.classList.add("open");
    badge.classList.add("pressed");
  };
  badge.addEventListener("mousedown", (e) => e.preventDefault());
  badge.addEventListener("click", (e) => {
    e.stopPropagation();
    if (cardOpen) closeCard();
    else openCard();
  });
  document.addEventListener("pointerdown", (e) => {
    if (cardOpen && !card.contains(e.target as Node) && !badge.contains(e.target as Node)) closeCard();
  });
  document.addEventListener("keydown", (e) => {
    if (cardOpen && e.key === "Escape") closeCard();
  });
  window.addEventListener("blur", closeCard);
  window.addEventListener("resize", closeCard);

  let cardNum: HTMLElement | null = null;
  let cardNumText: HTMLElement | null = null;
  function paintCount(): void {
    if (!cardNum || !cardNumText) return;
    const n = hiddenCount();
    cardNum.textContent = String(n);
    cardNumText.textContent = n === 1 ? "secret hidden on screen right now" : "secrets hidden on screen right now";
  }

  function chip(label: string): HTMLElement {
    return h("span", "streamer-chip", label);
  }

  function renderCard(): void {
    const s = store.state.settings.streamer;
    const on = isActive();
    const hiddenCap = captureHidden();
    card.replaceChildren();
    cardNum = cardNumText = null;

    const head = h("div", "streamer-card-head");
    const mark = h("span", `streamer-card-mark${on ? " on" : ""}`);
    mark.innerHTML = icon(shieldSvg, 16);
    const titles = h("div", "streamer-card-titles");
    titles.append(
      (() => {
        const t = h("div", "streamer-card-title", on ? "Streamer mode is on" : "Streamer mode is off");
        t.appendChild(h("span", "streamer-beta", "Beta"));
        return t;
      })(),
      h("div", "streamer-card-sub", reason())
    );
    head.append(mark, titles);
    card.appendChild(head);

    if (on) {
      const live = h("div", "streamer-card-live");
      cardNum = h("span", "streamer-card-num");
      cardNumText = h("span", "");
      live.append(cardNum, cardNumText);
      paintCount();
      card.appendChild(live);

      const prot = h("div", "streamer-card-group");
      prot.appendChild(h("div", "streamer-card-label", "Protecting"));
      const where = h("div", "streamer-chips");
      if (s.terminals) where.appendChild(chip("Terminals"));
      if (s.editor) where.appendChild(chip("Editor & files"));
      if (s.app) where.appendChild(chip("Threads & panels"));
      const what = h("div", "streamer-chips");
      if (s.keys) what.appendChild(chip("API keys & tokens"));
      if (s.secrets) what.appendChild(chip("Passwords & secrets"));
      if (s.emails) what.appendChild(chip("Emails"));
      if (s.cards) what.appendChild(chip("Card numbers"));
      if (s.ips) what.appendChild(chip("Public IPs"));
      if (s.userPaths) what.appendChild(chip("Username in paths"));
      if (s.customTerms.length) what.appendChild(chip(`${s.customTerms.length} custom word${s.customTerms.length === 1 ? "" : "s"}`));
      if (s.hideSensitiveScreens) where.appendChild(chip("Key & account settings off capture"));
      prot.append(where, what);
      card.appendChild(prot);
    }

    // Capture: the panic button.
    const cap = h("div", `streamer-card-capture${hiddenCap ? " active" : ""}`);
    const capText = h("div", "streamer-card-capture-text");
    const by = captureHiddenBy();
    capText.append(
      h("div", "streamer-card-capture-title", hiddenCap ? "Hidden from capture" : "Hide OpenTerm from capture"),
      h(
        "div",
        "streamer-card-capture-sub",
        hiddenCap
          ? by === "sensitive"
            ? "A settings page with keys or accounts is open. It comes back when you leave it."
            : captureBlackedOnly()
              ? "Viewers see a black box where OpenTerm is."
              : "Viewers don't see OpenTerm at all, only what's behind it."
          : captureFailed()
            ? "Windows refused to hide the window. Nothing is hidden."
            : `The whole window disappears from OBS and screen shares. ${prettyChord(store.state.settings.keybinds.toggleCaptureHidden)}`
      )
    );
    const capBtn = h("button", hiddenCap ? "streamer-btn primary" : "streamer-btn", hiddenCap && by === "manual" ? "Show again" : "Hide");
    capBtn.type = "button";
    capBtn.disabled = hiddenCap && by === "sensitive";
    capBtn.addEventListener("click", () => toggleCaptureHidden());
    cap.append(capText, capBtn);
    card.appendChild(cap);

    // Mode
    const modeRow = h("div", "streamer-card-mode");
    modeRow.appendChild(h("span", "streamer-card-label", "Mode"));
    const seg = h("div", "streamer-seg");
    for (const [value, label] of [
      ["auto", "Auto"],
      ["on", "Always on"],
      ["off", "Off"],
    ] as const) {
      const b = h("button", s.mode === value ? "selected" : "", label);
      b.type = "button";
      b.title =
        value === "auto"
          ? "On while OBS, Streamlabs, XSplit or another streaming/recording app is running"
          : value === "on"
            ? "Always on, whatever is running"
            : "Never on";
      b.addEventListener("click", () => setMode(value));
      seg.appendChild(b);
    }
    modeRow.appendChild(seg);
    card.appendChild(modeRow);

    const foot = h("div", "streamer-card-foot");
    foot.appendChild(h("span", "", "Beta: a safety net, not a guarantee. Keep real secrets off screen when you can."));
    const link = h("button", "streamer-link", "Settings");
    link.type = "button";
    link.addEventListener("click", () => {
      closeCard();
      handlers.openSettings();
    });
    foot.appendChild(link);
    card.appendChild(foot);
  }

  // ---------------------------------------------------------------- capture frame
  const frame = h("div", "streamer-capture-frame ot-streamer-ui");
  frame.setAttribute("aria-hidden", "true");
  const framePill = h("div", "streamer-capture-pill ot-streamer-ui");
  framePill.setAttribute("role", "status");
  const framePillText = h("span", "");
  const framePillBtn = h("button", "streamer-capture-pill-btn", "Show again");
  framePillBtn.type = "button";
  framePillBtn.addEventListener("click", () => setCaptureHidden(false));
  framePill.innerHTML = icon(eyeSlashSvg, 14);
  framePill.append(framePillText, framePillBtn);
  document.body.append(frame, framePill);

  // ---------------------------------------------------------------- toasts
  const toast = h("div", "streamer-toast ot-streamer-ui");
  toast.setAttribute("role", "status");
  document.body.appendChild(toast);
  let toastTimer: number | null = null;
  function showToast(title: string, sub: string, action?: { label: string; run(): void }): void {
    toast.replaceChildren();
    const m = h("span", "streamer-toast-mark");
    m.innerHTML = icon(shieldSvg, 15);
    const t = h("div", "streamer-toast-text");
    t.append(h("div", "streamer-toast-title", title), h("div", "streamer-toast-sub", sub));
    toast.append(m, t);
    if (action) {
      const b = h("button", "streamer-link", action.label);
      b.type = "button";
      b.addEventListener("click", () => {
        toast.classList.remove("visible");
        action.run();
      });
      toast.appendChild(b);
    }
    toast.classList.add("visible");
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 5200);
  }

  // ---------------------------------------------------------------- sync
  let wasActive: boolean | null = null;
  let wasHidden = false;
  let paintQueued = false;
  let fullPaint = false;

  function paint(): void {
    paintQueued = false;
    const full = fullPaint;
    fullPaint = false;
    const on = isActive();
    const hiddenCap = captureHidden();
    badge.hidden = !on && !hiddenCap;
    badge.classList.toggle("capture", hiddenCap);
    if (hiddenCap) {
      badgeIcon.innerHTML = icon(eyeSlashSvg, 12);
      badgeLabel.textContent = "Hidden from capture";
      badgeCount.hidden = true;
    } else {
      badgeIcon.innerHTML = '<span class="tb-streamer-dot"></span>';
      badgeLabel.textContent = "Streamer";
      const n = hiddenCount();
      badgeCount.hidden = n === 0;
      badgeCount.textContent = String(n);
    }
    badge.title = hiddenCap
      ? "OpenTerm is hidden from screen capture. Click for details."
      : `Streamer mode: ${reason()}. Click for details.`;
    document.documentElement.classList.toggle("ot-capture-hidden", hiddenCap);
    if (hiddenCap) {
      framePillText.textContent =
        captureHiddenBy() === "sensitive"
          ? "Hidden from capture while this page is open"
          : captureBlackedOnly()
            ? "Hidden from capture (viewers see a black box)"
            : "Hidden from capture: viewers can't see OpenTerm";
      framePillBtn.hidden = captureHiddenBy() !== "manual";
    }
    if (cardOpen) {
      // Counts change as you scroll; only state changes rebuild the card, so
      // a click on it never lands on a node that was just replaced.
      if (full) renderCard();
      else paintCount();
    }
  }
  const queuePaint = (full = false) => {
    if (full) fullPaint = true;
    if (paintQueued) return;
    paintQueued = true;
    queueMicrotask(paint);
  };

  onNotSecret((value) => {
    const short = value.length > 28 ? value.slice(0, 12) + "…" + value.slice(-10) : value;
    showToast("Marked as not a secret", `“${short}” won't be hidden again. The list is in Settings › Appearance.`, {
      label: "Undo",
      run: () => unmarkNotSecret(value),
    });
  });

  onStreamerChange(() => {
    const on = isActive();
    const hiddenCap = captureHidden();
    if (wasActive !== null && on !== wasActive) {
      if (on) {
        showToast("Streamer mode is on", reason() + ". Keys, passwords and emails on screen are now hidden.", {
          label: "Details",
          run: openCard,
        });
      } else {
        showToast("Streamer mode is off", "Everything on screen is shown as is.");
      }
    } else if (captureFailed() && !hiddenCap && wasHidden) {
      showToast("Couldn't hide the window", "Windows refused to exclude OpenTerm from capture. It's still visible.");
    }
    wasActive = on;
    wasHidden = hiddenCap;
    queuePaint(true);
  });
  onCountChange(() => queuePaint());
  paint();
  wasActive = isActive();
}
