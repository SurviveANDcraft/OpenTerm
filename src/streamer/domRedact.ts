/** Streamer mode for everything that isn't a terminal: the file editor, the
 *  Markdown view, Threads, the Agents panel, the inbox, tasks…
 *
 *  Hidden text is painted through the CSS Custom Highlight API, so the DOM is
 *  never modified: CodeMirror, ProseMirror and the app's own views keep owning
 *  their nodes, and nothing they do can be broken by us. A MutationObserver
 *  sees every change; its callback is a microtask, so a secret is covered in
 *  the same frame it is first painted, never a frame later.
 *
 *  Work is per "block" (a paragraph, an editor line, a list item): text split
 *  across inline spans (syntax highlighting) is joined before detection, and
 *  only blocks that actually changed are rescanned. */
import { findSecrets, type DetectConfig } from "./detect";
import {
  anyRevealed,
  configFor,
  configVersion,
  isActive,
  isRevealed,
  onStreamerChange,
  peek,
  setHiddenCount,
} from "./state";
import { hideHint, showHint } from "./hint";

const HL_HIDDEN = "ot-secret";
const HL_REVEALED = "ot-secret-revealed";

/** Elements that never hold redactable text, or are covered elsewhere. */
const SKIP_SELECTOR = ".xterm, script, style, noscript, template, [data-ot-noredact], .ot-streamer-ui";
const EDITOR_SELECTOR = ".cm-editor, .milkdown, .ProseMirror, .file-preview";
/** Inline elements: text inside them belongs to the enclosing block. */
const INLINE = new Set([
  "SPAN", "A", "B", "I", "EM", "STRONG", "CODE", "KBD", "MARK", "SMALL", "SUB", "SUP", "U", "S",
  "DEL", "INS", "ABBR", "Q", "CITE", "TIME", "VAR", "SAMP", "BDI", "BDO", "WBR", "FONT",
]);
/** Larger than this, a block is scanned per text node instead (a huge
 *  container of loose text shouldn't be joined into one string every time). */
const MAX_BLOCK_CHARS = 20_000;

interface Hit {
  range: Range;
  value: string;
}
interface BlockEntry {
  hits: Hit[];
  /** Config version the hits were computed with. */
  ver: number;
}

const supported = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
let hidden: Highlight | null = null;
let shown: Highlight | null = null;
const blocks = new Map<Element, BlockEntry>();
let observer: MutationObserver | null = null;
let total = 0;

function blockOf(node: Node): Element | null {
  let el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  while (el && INLINE.has(el.tagName) && !el.classList.contains("cm-line")) el = el.parentElement;
  return el;
}

/** Where a block sits: skipped, in an editor (and a .env one), or the app. */
interface Ctx {
  cfg: DetectConfig;
  /** Inside an editor showing a .env-style file. */
  envFile: boolean;
}
function contextOf(el: Element): Ctx | null {
  if (el.closest(SKIP_SELECTOR)) return null;
  const editor = el.closest(EDITOR_SELECTOR);
  const cfg = configFor(editor ? "editor" : "app");
  if (!cfg) return null;
  return { cfg, envFile: !!editor && !!el.closest("[data-ot-env]") };
}
/** Anything below that would change a block's context. */
const CONTEXT_MARKERS = `${SKIP_SELECTOR}, ${EDITOR_SELECTOR}, [data-ot-env]`;

/** Text nodes that belong to `block` itself (not to nested blocks), in order. */
function ownTextNodes(block: Element): Text[] {
  const out: Text[] = [];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (n === block) return NodeFilter.FILTER_SKIP;
      if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      const el = n as Element;
      if (!INLINE.has(el.tagName) || el.classList.contains("cm-line")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text);
  return out;
}

function clearBlock(block: Element, entry: BlockEntry): void {
  for (const h of entry.hits) {
    hidden!.delete(h.range);
    shown!.delete(h.range);
  }
  total -= entry.hits.length;
  blocks.delete(block);
}

/** `nodes`: the block's own text nodes when the caller already walked them.
 *  `ctx`: its context when shared with the subtree it arrived in (undefined:
 *  look it up). */
function scanBlock(block: Element, nodes?: Text[] | null, ctx?: Ctx | null): void {
  const old = blocks.get(block);
  if (old) clearBlock(block, old);
  if (!block.isConnected) return;
  const c = ctx === undefined ? contextOf(block) : ctx;
  if (!c) return;
  const sc = { cfg: c.cfg, env: c.envFile && block.classList.contains("cm-line") };
  nodes ??= ownTextNodes(block);
  if (nodes.length === 0) return;

  const hits: Hit[] = [];
  const scan = (group: Text[]) => {
    let text = "";
    const starts: number[] = [];
    for (const t of group) {
      starts.push(text.length);
      text += t.data;
    }
    if (text.length < 4 && !sc.cfg.terms.length) return;
    for (const span of findSecrets(text, sc.cfg, sc.env)) {
      const range = document.createRange();
      const at = (pos: number, end: boolean): [Text, number] => {
        // Binary search the node holding `pos`; an end offset sticks to the
        // node it ends in rather than the start of the next one.
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (end ? starts[mid] < pos : starts[mid] <= pos) lo = mid;
          else hi = mid - 1;
        }
        return [group[lo], pos - starts[lo]];
      };
      const [sn, so] = at(span.start, false);
      const [en, eo] = at(span.end, true);
      try {
        range.setStart(sn, so);
        range.setEnd(en, Math.min(eo, en.data.length));
      } catch {
        continue;
      }
      hits.push({ range, value: text.slice(span.start, span.end) });
    }
  };
  const len = nodes.reduce((n, t) => n + t.data.length, 0);
  if (len > MAX_BLOCK_CHARS) for (const t of nodes) scan([t]);
  else scan(nodes);

  if (hits.length === 0) return;
  for (const h of hits) (isRevealed(h.value) ? shown! : hidden!).add(h.range);
  total += hits.length;
  blocks.set(block, { hits, ver: configVersion });
}

/** Blocks to rescan, with their own text nodes when a walk already found
 *  them (null: find them again) and their context when the whole batch they
 *  came in shares one (undefined: look it up per block). */
type Dirty = Map<Element, { nodes: Text[] | null; ctx: Ctx | null | undefined }>;

function markDirty(into: Dirty, block: Element): void {
  const d = into.get(block);
  if (d) d.nodes = null;
  else into.set(block, { nodes: null, ctx: undefined });
}

/** Every block under `root` that owns text, found in one walk. */
function collectBlocks(root: Node, into: Dirty): void {
  if (root.nodeType === Node.TEXT_NODE) {
    const b = blockOf(root);
    if (b) markDirty(into, b);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  const el = root as Element;
  if (el.closest(SKIP_SELECTOR)) return;
  // Most insertions (a message, a settings page, a list) hold no editor or
  // skipped region: one context lookup then serves every block inside.
  const shared: Ctx | null | undefined = el.querySelector(CONTEXT_MARKERS) ? undefined : contextOf(el);
  if (shared === null) return;
  const own = blockOf(el);
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode(n) {
      if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      return shared === undefined && (n as Element).matches(SKIP_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
    },
  });
  const found = new Map<Element, Text[]>();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const b = blockOf(n);
    if (!b) continue;
    let list = found.get(b);
    if (!list) found.set(b, (list = []));
    list.push(n as Text);
  }
  for (const [b, nodes] of found) {
    // A block that starts above the inserted node has text outside it.
    const whole = b === el ? !INLINE.has(el.tagName) : el.contains(b);
    if (!whole || into.has(b)) markDirty(into, b);
    else if (nodes.some((t) => t.data.trim())) into.set(b, { nodes, ctx: shared });
  }
  if (own && !found.has(own) && INLINE.has(el.tagName)) markDirty(into, own);
}

function onMutations(records: MutationRecord[]): void {
  const dirty: Dirty = new Map();
  for (const r of records) {
    if (r.type === "characterData") {
      const b = blockOf(r.target);
      if (b) markDirty(dirty, b);
    } else {
      // Removals change the block's text too.
      if (r.removedNodes.length) {
        const b = blockOf(r.target);
        if (b) markDirty(dirty, b);
      }
      for (const n of Array.from(r.addedNodes)) collectBlocks(n, dirty);
    }
  }
  for (const [b, d] of dirty) scanBlock(b, d.nodes, d.ctx);
  prune();
  publish();
}

let pruneCountdown = 0;
/** Drops blocks that left the document (a closed view, a scrolled-away
 *  editor line). Not every flush: it walks the whole map. */
function prune(): void {
  if (++pruneCountdown < 8 && blocks.size < 4000) return;
  pruneCountdown = 0;
  for (const [b, e] of blocks) if (!b.isConnected) clearBlock(b, e);
}

/** The badge counts what's on screen, not what sits in closed views (a
 *  settings page, a collapsed panel). Measuring needs layout, so it runs a
 *  beat after things settle, never inside the frame that's being drawn. */
let countTimer: number | null = null;
function publish(): void {
  if (countTimer !== null) return;
  countTimer = window.setTimeout(() => {
    countTimer = null;
    let n = 0;
    for (const e of blocks.values()) {
      if (!e.hits.length || !(e.hits[0].range.startContainer.parentElement?.checkVisibility() ?? false)) continue;
      for (const h of e.hits) if (h.range.getClientRects().length > 0) n++;
    }
    setHiddenCount("app", n);
  }, 250);
}

function fullScan(): void {
  for (const [b, e] of blocks) clearBlock(b, e);
  const all: Dirty = new Map();
  collectBlocks(document.body, all);
  for (const [b, d] of all) scanBlock(b, d.nodes, d.ctx);
  publish();
}

/** Moves each hit to the highlight matching its reveal state. */
function syncReveals(): void {
  for (const e of blocks.values()) {
    for (const h of e.hits) {
      if (isRevealed(h.value)) {
        hidden!.delete(h.range);
        shown!.add(h.range);
      } else {
        shown!.delete(h.range);
        hidden!.add(h.range);
      }
    }
  }
}

// ---------------------------------------------------------------- form fields
// Highlights don't reach inside <input>/<textarea>, so a field holding a
// secret is blurred whole until clicked.
const FIELD_CLASS = "ot-secret-field";
function checkField(el: Element | null): void {
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return;
  if (el instanceof HTMLInputElement && !["text", "search", "url", "email", ""].includes(el.type)) return;
  const cfg = contextOf(el)?.cfg ?? null;
  const v = el.value;
  const has = !!cfg && v.length >= 4 && v.length < 50_000 && findSecrets(v, cfg).length > 0;
  const on = has && !el.dataset.otPeek;
  el.classList.toggle(FIELD_CLASS, on);
}
function scanFields(): void {
  for (const f of Array.from(document.querySelectorAll<HTMLElement>("input, textarea"))) checkField(f);
}
function clearFields(): void {
  for (const f of Array.from(document.querySelectorAll<HTMLElement>(`.${FIELD_CLASS}`))) f.classList.remove(FIELD_CLASS);
}

// ---------------------------------------------------------------- hover + click to reveal
let hovered: Hit | null = null;
let moveRaf = 0;
let lastX = 0;
let lastY = 0;

function hitAt(x: number, y: number, target: Element | null): Hit | null {
  if (total === 0 || !target) return null;
  // Only ask the layout engine when the pointer is over a block with hits.
  let el: Element | null = target;
  let entry: BlockEntry | undefined;
  for (let i = 0; el && i < 12 && !entry; i++, el = el.parentElement) entry = blocks.get(el);
  if (!entry) {
    // The pointer may be on a nested block's container; check its children.
    return null;
  }
  for (const h of entry.hits) {
    for (const r of Array.from(h.range.getClientRects())) {
      if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) return h;
    }
  }
  return null;
}

function onPointerMove(e: PointerEvent): void {
  lastX = e.clientX;
  lastY = e.clientY;
  if (moveRaf) return;
  const target = e.target as Element | null;
  moveRaf = requestAnimationFrame(() => {
    moveRaf = 0;
    const h = isActive() ? hitAt(lastX, lastY, target) : null;
    if (h !== hovered) {
      hovered = h;
      if (h && !isRevealed(h.value)) showHint(lastX, lastY, "Hidden by streamer mode · click to reveal");
      else hideHint();
    } else if (h && !isRevealed(h.value)) showHint(lastX, lastY, null);
    document.documentElement.classList.toggle("ot-secret-hover", !!h && !isRevealed(h.value));
  });
}

/** Whether (x, y) is on any instance of `value` on screen right now. Reads
 *  the live ranges, so a re-render or scroll that moved it is followed. */
function isOverValue(value: string, x: number, y: number): boolean {
  const pad = 4;
  for (const e of blocks.values()) {
    for (const h of e.hits) {
      if (h.value !== value) continue;
      for (const r of Array.from(h.range.getClientRects())) {
        if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) return true;
      }
    }
  }
  return false;
}

/** The click that reveals must do nothing else: no link or file opening, no
 *  row toggling, no selection or focus change underneath. */
let swallowUntil = 0;
function swallow(e: Event): void {
  if (performance.now() > swallowUntil) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.type === "click") swallowUntil = 0;
}
const SWALLOWED = ["mousedown", "mouseup", "click", "dblclick", "auxclick"] as const;

function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0) return;
  const h = hitAt(e.clientX, e.clientY, e.target as Element | null);
  if (!h || isRevealed(h.value)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  swallowUntil = performance.now() + 1500;
  const value = h.value;
  peek(value, (x, y) => isOverValue(value, x, y), e.clientX, e.clientY);
  hovered = null;
  hideHint();
  document.documentElement.classList.remove("ot-secret-hover");
}

function onFieldPeek(e: Event): void {
  const el = e.target;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return;
  if (e.type === "pointerdown" && el.classList.contains(FIELD_CLASS)) {
    el.dataset.otPeek = "1";
    el.classList.remove(FIELD_CLASS);
    const done = () => {
      delete el.dataset.otPeek;
      checkField(el);
    };
    el.addEventListener("pointerleave", done, { once: true });
    el.addEventListener("blur", done, { once: true });
    return;
  }
  checkField(el);
}

// ---------------------------------------------------------------- lifecycle
function start(): void {
  if (observer || !supported) return;
  hidden ??= new Highlight();
  shown ??= new Highlight();
  CSS.highlights.set(HL_HIDDEN, hidden);
  CSS.highlights.set(HL_REVEALED, shown);
  observer = new MutationObserver(onMutations);
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  fullScan();
  scanFields();
  document.addEventListener("pointermove", onPointerMove, { passive: true, capture: true });
  window.addEventListener("pointerdown", onPointerDown, { capture: true });
  for (const t of SWALLOWED) window.addEventListener(t, swallow, { capture: true });
  document.addEventListener("input", onFieldPeek, { capture: true });
  document.addEventListener("focusin", onFieldPeek, { capture: true });
  document.addEventListener("pointerdown", onFieldPeek, { capture: true });
}

function stop(): void {
  if (!observer) return;
  observer.disconnect();
  observer = null;
  for (const [b, e] of blocks) clearBlock(b, e);
  hidden?.clear();
  shown?.clear();
  CSS.highlights.delete(HL_HIDDEN);
  CSS.highlights.delete(HL_REVEALED);
  total = 0;
  if (countTimer !== null) window.clearTimeout(countTimer);
  countTimer = null;
  setHiddenCount("app", 0);
  clearFields();
  hovered = null;
  hideHint();
  document.documentElement.classList.remove("ot-secret-hover");
  document.removeEventListener("pointermove", onPointerMove, { capture: true });
  window.removeEventListener("pointerdown", onPointerDown, { capture: true });
  for (const t of SWALLOWED) window.removeEventListener(t, swallow, { capture: true });
  document.removeEventListener("input", onFieldPeek, { capture: true });
  document.removeEventListener("focusin", onFieldPeek, { capture: true });
  document.removeEventListener("pointerdown", onFieldPeek, { capture: true });
}

let seenVersion = -1;
let wantActive = false;
let revealedBefore = false;
export function startDomRedaction(): void {
  const sync = () => {
    const want = isActive() && (configFor("app") !== null || configFor("editor") !== null);
    if (want !== wantActive) {
      wantActive = want;
      seenVersion = configVersion;
      if (want) start();
      else stop();
      return;
    }
    if (!want) return;
    if (seenVersion !== configVersion) {
      // What to hide changed: everything is rescanned, synchronously, so the
      // next frame already reflects it.
      seenVersion = configVersion;
      fullScan();
      scanFields();
      return;
    }
    const r = anyRevealed();
    if (r || revealedBefore) syncReveals();
    revealedBefore = r;
  };
  onStreamerChange(sync);
  sync();
}

/** Surfaces call this when what's in an editor changed kind (e.g. a .env file
 *  was opened into an existing editor). */
export function rescanWithin(el: Element): void {
  if (!observer) return;
  const set: Dirty = new Map();
  collectBlocks(el, set);
  for (const [b, d] of set) scanBlock(b, d.nodes, d.ctx);
  publish();
}
