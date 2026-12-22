/**
 * Streamer mode for text fields (<input>, <textarea>).
 *
 * Highlights can't style text inside a form field, so each secret in a field
 * gets an opaque box drawn exactly over it, in a fixed overlay. Only the
 * secret is covered: the rest of what you type stays readable. Positions are
 * measured on an invisible mirror with the field's typography, and follow
 * typing, scrolling, resizing and value changes made by code (sent, cleared,
 * dictated) frame by frame, but only for fields that hold a secret or have
 * focus, so idle cost is nil.
 */
import { findSecrets, type DetectConfig, type Span } from "./detect";
import { isRevealed, onStreamerChange, peek, reveal } from "./state";
import { hideHint, showHint } from "./hint";

type Field = HTMLInputElement | HTMLTextAreaElement;
type CfgFor = (el: Element) => DetectConfig | null;

interface Tracked {
  el: Field;
  boxes: HTMLDivElement[];
  values: string[];
  shown: number;
  key: string;
  text: string;
  spans: Span[];
  bg: string;
  styleKey: string;
  checkedAt: number;
}

const TEXT_TYPES = new Set(["text", "search", "url", "email", "tel", ""]);
const MAX_CHARS = 50_000;
const COPIED = [
  "font-family", "font-size", "font-weight", "font-style", "font-stretch", "font-variant", "font-feature-settings",
  "letter-spacing", "word-spacing", "text-transform", "text-indent", "text-align", "line-height", "tab-size",
  "padding-top", "padding-right", "padding-bottom", "padding-left", "direction", "overflow-wrap", "word-break",
] as const;

let cfgFor: CfgFor = () => null;
let root: HTMLDivElement | null = null;
let mirror: HTMLDivElement | null = null;
const tracked = new Map<Field, Tracked>();
let raf = 0;
let mirrorFor: Tracked | null = null;
let dirtyAll = false;
let offChange: (() => void) | null = null;

export function isField(el: unknown): el is Field {
  if (el instanceof HTMLTextAreaElement) return true;
  return el instanceof HTMLInputElement && TEXT_TYPES.has(el.type);
}

function ensureRoot(): HTMLDivElement {
  if (root) return root;
  root = document.createElement("div");
  root.className = "ot-field-redact ot-streamer-ui";
  mirror = document.createElement("div");
  mirror.className = "ot-field-mirror";
  mirror.setAttribute("aria-hidden", "true");
  root.appendChild(mirror);
  document.body.appendChild(root);
  return root;
}

/** The colour actually painted behind the field, so a box blends in. */
function effectiveBg(el: Element): string {
  for (let n: Element | null = el; n; n = n.parentElement) {
    const c = getComputedStyle(n).backgroundColor;
    if (c && c !== "transparent" && !/rgba\([^)]*,\s*0\)$/.test(c)) return c;
  }
  return getComputedStyle(document.body).backgroundColor || "#000";
}

function spansOf(t: Tracked, cfg: DetectConfig): Span[] {
  const v = t.el.value;
  if (v === t.text) return t.spans;
  const prev = t.text;
  const prevSpans = t.spans;
  t.text = v;
  t.spans = v.length >= 4 && v.length <= MAX_CHARS ? findSecrets(v, cfg) : [];
  // Keep a revealed value revealed while it's being typed or edited: the
  // span that grew out of it inherits the reveal.
  for (const ps of prevSpans) {
    const old = prev.slice(ps.start, ps.end);
    if (!isRevealed(old)) continue;
    for (const s of t.spans) {
      if (s.start !== ps.start) continue;
      const now = v.slice(s.start, s.end);
      if (now !== old && (now.startsWith(old) || old.startsWith(now))) reveal(now);
    }
  }
  return t.spans;
}

function track(el: Field): Tracked {
  let t = tracked.get(el);
  if (t) return t;
  t = { el, boxes: [], values: [], shown: 0, key: "", text: "\u0000", spans: [], bg: "", styleKey: "", checkedAt: 0 };
  tracked.set(el, t);
  loop();
  return t;
}

function untrack(t: Tracked): void {
  if (mirrorFor === t) mirrorFor = null;
  for (const b of t.boxes) b.remove();
  tracked.delete(t.el);
}

function hideFrom(t: Tracked, used: number): void {
  for (let i = used; i < t.shown; i++) t.boxes[i].style.display = "none";
  t.shown = used;
}

function box(t: Tracked, i: number): HTMLDivElement {
  let b = t.boxes[i];
  if (b) return b;
  b = document.createElement("div");
  b.className = "ot-term-secret ot-field-secret";
  b.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    // Keep focus and the caret where they are.
    e.preventDefault();
    e.stopPropagation();
    hideHint(true);
    const value = t.values[t.boxes.indexOf(b!)];
    peek(value, (x, y) => overField(t, x, y), e.clientX, e.clientY);
  });
  for (const type of ["mousedown", "mouseup", "click", "dblclick"] as const) {
    b.addEventListener(type, (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
  }
  b.addEventListener("pointermove", (e) => {
    const v = t.values[t.boxes.indexOf(b!)];
    if (!isRevealed(v)) showHint(e.clientX, e.clientY, v);
  });
  b.addEventListener("pointerleave", () => hideHint());
  // The box sits over the field: hand scrolling back to it.
  b.addEventListener("wheel", (e) => t.el.scrollBy(e.deltaX, e.deltaY), { passive: true });
  t.boxes.push(b);
  ensureRoot().appendChild(b);
  return b;
}

/** Whether the pointer is on a revealed secret of this field. */
function overField(t: Tracked, x: number, y: number): boolean {
  const pad = 4;
  for (let i = 0; i < t.shown; i++) {
    if (!isRevealed(t.values[i])) continue;
    const r = t.boxes[i].getBoundingClientRect();
    if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) return true;
  }
  return false;
}

function syncMirror(t: Tracked, cs: CSSStyleDeclaration): void {
  const m = mirror!;
  const area = t.el instanceof HTMLTextAreaElement;
  const key = `${t.el.clientWidth}|${t.el.clientHeight}|${cs.font}|${cs.padding}|${cs.lineHeight}|${cs.letterSpacing}`;
  if (key === t.styleKey && mirrorFor === t) return;
  t.styleKey = key;
  mirrorFor = t;
  for (const p of COPIED) m.style.setProperty(p, cs.getPropertyValue(p));
  m.style.width = `${t.el.clientWidth}px`;
  m.style.height = `${t.el.clientHeight}px`;
  m.style.whiteSpace = area ? "pre-wrap" : "pre";
  m.style.display = area ? "block" : "flex";
  m.style.alignItems = "center";
}

function layout(t: Tracked): void {
  const el = t.el;
  t.checkedAt = performance.now();
  const cfg = cfgFor(el);
  if (!cfg || !el.isConnected) return hideFrom(t, 0);
  const spans = spansOf(t, cfg);
  if (spans.length === 0 || !el.checkVisibility()) return hideFrom(t, 0);

  ensureRoot();
  const cs = getComputedStyle(el);
  syncMirror(t, cs);
  if (!t.bg) t.bg = effectiveBg(el);
  const m = mirror!;
  m.textContent = t.text + (el instanceof HTMLTextAreaElement ? "​" : "");
  const node = m.firstChild as Text;
  const mr = m.getBoundingClientRect();
  const fr = el.getBoundingClientRect();
  const ox = fr.left + el.clientLeft - el.scrollLeft - mr.left;
  const oy = fr.top + el.clientTop - el.scrollTop - mr.top;
  // What's visible of the field's text: its padding box.
  const cl = fr.left + el.clientLeft;
  const ct = fr.top + el.clientTop;
  const cr = cl + el.clientWidth;
  const cb = ct + el.clientHeight;
  const range = document.createRange();
  let used = 0;
  for (const s of spans) {
    const value = t.text.slice(s.start, s.end);
    range.setStart(node, s.start);
    range.setEnd(node, s.end);
    for (const r of Array.from(range.getClientRects())) {
      if (r.width < 1) continue;
      const x0 = Math.max(cl, Math.floor(r.left + ox) - 1);
      const x1 = Math.min(cr, Math.ceil(r.right + ox) + 1);
      const y0 = Math.max(ct, Math.floor(r.top + oy));
      const y1 = Math.min(cb, Math.ceil(r.bottom + oy));
      if (x1 - x0 < 1 || y1 - y0 < 1) continue;
      // Something drawn over the field (a menu, a dialog) wins.
      const top = document.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2);
      if (top && top !== el && !top.contains(el) && !root!.contains(top)) continue;
      const b = box(t, used);
      t.values[used] = value;
      b.style.transform = `translate(${x0}px, ${y0}px)`;
      b.style.width = `${x1 - x0}px`;
      b.style.height = `${y1 - y0}px`;
      const open = isRevealed(value);
      b.style.background = open ? "" : `color-mix(in srgb, var(--text) 8%, ${t.bg})`;
      b.style.borderRadius = cs.fontSize && parseFloat(cs.fontSize) < 13 ? "3px" : "4px";
      b.classList.toggle("revealed", open);
      if (used >= t.shown) b.style.display = "block";
      used++;
    }
  }
  m.textContent = "";
  hideFrom(t, used);
}

function frame(): void {
  raf = 0;
  const active = document.activeElement;
  if (isField(active) && !tracked.has(active) && cfgFor(active)) track(active);
  for (const t of Array.from(tracked.values())) {
    const el = t.el;
    if (!el.isConnected) {
      untrack(t);
      continue;
    }
    const r = el.getBoundingClientRect();
    const key = `${el.value.length}|${el.scrollTop}|${el.scrollLeft}|${r.left}|${r.top}|${r.width}|${r.height}`;
    // Re-checked now and then even when nothing moved, for menus or dialogs
    // opening over the field.
    const stale = t.shown > 0 && performance.now() - t.checkedAt > 250;
    if (dirtyAll || stale || key !== t.key || el.value !== t.text) {
      t.key = key;
      layout(t);
    }
    // Nothing to cover and not being typed in: stop watching it.
    if (t.spans.length === 0 && el !== active) untrack(t);
  }
  dirtyAll = false;
  if (tracked.size) loop();
}

function loop(): void {
  if (!raf) raf = requestAnimationFrame(frame);
}

/** Look at a field now (it gained focus, was typed in, or was just added). */
export function checkField(el: unknown): void {
  if (!root && !offChange) return;
  if (!isField(el) || !cfgFor(el)) return;
  const v = el.value;
  if (el === document.activeElement || (v.length >= 4 && findSecrets(v, cfgFor(el)!).length)) {
    const t = track(el);
    t.key = "";
    // Cover it before the frame that would show it.
    layout(t);
  }
}

export function scanFields(within: ParentNode = document): void {
  for (const f of Array.from(within.querySelectorAll("input, textarea"))) checkField(f);
}

function onInput(e: Event): void {
  const el = e.target;
  if (!isField(el)) return;
  checkField(el);
}

export function startFields(getCfg: CfgFor): void {
  if (offChange) return;
  cfgFor = getCfg;
  offChange = onStreamerChange(() => {
    dirtyAll = true;
    for (const t of tracked.values()) t.text = "\u0000";
    loop();
  });
  ensureRoot();
  document.addEventListener("input", onInput, { capture: true });
  document.addEventListener("focusin", onInput, { capture: true });
  scanFields();
}

export function stopFields(): void {
  if (!offChange) return;
  offChange();
  offChange = null;
  document.removeEventListener("input", onInput, { capture: true });
  document.removeEventListener("focusin", onInput, { capture: true });
  for (const t of Array.from(tracked.values())) untrack(t);
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  root?.remove();
  root = null;
  mirror = null;
}

/** Config changed: everything is measured again. */
export function refreshFields(): void {
  if (!offChange) return;
  for (const t of tracked.values()) t.text = "\u0000";
  dirtyAll = true;
  scanFields();
  loop();
}
