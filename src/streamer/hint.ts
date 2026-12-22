/** The small "Hidden by streamer mode · click to reveal" label that follows
 *  the pointer over hidden text. One element for the whole app.
 *
 *  Resting on the same hidden value for a moment turns it into a small menu
 *  with "Not a secret": the label stops following the pointer and can be
 *  reached, and leaving the value gives a short grace to get onto it. */
import { markNotSecret } from "./state";

const HOLD_MS = 1400;
const GRACE_MS = 380;
const TEXT = "Hidden by streamer mode · click to reveal";

let el: HTMLElement | null = null;
let label: HTMLElement | null = null;
let action: HTMLButtonElement | null = null;
let showTimer: number | null = null;
let holdTimer: number | null = null;
let graceTimer: number | null = null;
let holdValue: string | null = null;
let menu = false;
let overHint = false;

function ensure(): HTMLElement {
  if (el) return el;
  el = document.createElement("div");
  el.className = "ot-secret-hint ot-streamer-ui";
  el.setAttribute("role", "tooltip");
  label = document.createElement("span");
  action = document.createElement("button");
  action.type = "button";
  action.className = "ot-secret-hint-btn";
  action.textContent = "Not a secret";
  action.title = "Stop hiding this exact text. You can undo it in Settings › Appearance.";
  el.append(label, action);
  // Don't take focus or the caret from where the user is typing.
  for (const t of ["pointerdown", "mousedown"] as const) {
    el.addEventListener(t, (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
  }
  action.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const v = holdValue;
    hideHint(true);
    if (v) markNotSecret(v);
  });
  el.addEventListener("pointerenter", () => {
    overHint = true;
    if (graceTimer !== null) window.clearTimeout(graceTimer);
    graceTimer = null;
  });
  el.addEventListener("pointerleave", () => {
    overHint = false;
    hideHint();
  });
  document.body.appendChild(el);
  return el;
}

function place(h: HTMLElement, x: number, y: number): void {
  const w = h.offsetWidth || 220;
  const left = Math.min(Math.max(8, x + 12), window.innerWidth - w - 8);
  const top = y + 22 > window.innerHeight - 34 ? y - 34 : y + 16;
  h.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

function openMenu(): void {
  holdTimer = null;
  if (!el || !holdValue) return;
  menu = true;
  el.classList.add("menu", "visible");
}

/** Positions the hint near (x, y) for the hidden `value` under the pointer.
 *  Shown after a short delay so a pointer just passing over doesn't flash it. */
export function showHint(x: number, y: number, value: string): void {
  const h = ensure();
  if (graceTimer !== null) window.clearTimeout(graceTimer);
  graceTimer = null;
  if (value !== holdValue) {
    // A different value: start over, as a plain label.
    if (holdTimer !== null) window.clearTimeout(holdTimer);
    holdValue = value;
    menu = false;
    h.classList.remove("menu");
    label!.textContent = TEXT;
    holdTimer = window.setTimeout(openMenu, HOLD_MS);
  }
  // Once it's a menu it stays put, so it can be reached.
  if (!menu) place(h, x, y);
  if (h.classList.contains("visible") || showTimer !== null) return;
  showTimer = window.setTimeout(() => {
    showTimer = null;
    h.classList.add("visible");
  }, 260);
}

/** Hides the hint. A menu waits a moment, in case the pointer is heading
 *  for it; `now` skips that. */
export function hideHint(now = false): void {
  if (!now && menu) {
    if (overHint || graceTimer !== null) return;
    graceTimer = window.setTimeout(() => {
      graceTimer = null;
      if (!overHint) hideHint(true);
    }, GRACE_MS);
    return;
  }
  if (showTimer !== null) window.clearTimeout(showTimer);
  if (holdTimer !== null) window.clearTimeout(holdTimer);
  if (graceTimer !== null) window.clearTimeout(graceTimer);
  showTimer = holdTimer = graceTimer = null;
  holdValue = null;
  menu = false;
  overHint = false;
  el?.classList.remove("visible", "menu");
}
