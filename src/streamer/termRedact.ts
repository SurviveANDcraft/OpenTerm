/** Streamer mode inside a terminal pane.
 *
 *  xterm draws text on a WebGL canvas, so there's no DOM to highlight.
 *  Instead, blur boxes sit in xterm's own screen element and are placed from
 *  xterm's render event, which fires in the same animation frame as the
 *  glyphs: a secret is never on screen for a frame without its box, and a
 *  scroll or a TUI repaint can't leave a box over stale text.
 *
 *  Each render only looks at the rows on screen (plus the start of a line
 *  wrapped in from above). Detection is cached per logical line of text, so
 *  an agent redrawing the same screen 60 times a second costs a few string
 *  reads and map lookups per frame. */
import type { IBufferCell, Terminal } from "@xterm/xterm";
import { findSecrets, type DetectConfig, type Span } from "./detect";
import { configFor, configVersion, isRevealed, onStreamerChange, peek, setHiddenCount } from "./state";
import { hideHint, showHint } from "./hint";

const MAX_WRAP = 120;
const CACHE_MAX = 3000;

export class TermRedactor {
  private layer: HTMLElement;
  private boxes: HTMLElement[] = [];
  private values: string[] = [];
  private cache = new Map<string, Span[]>();
  private cacheVer = -1;
  private cell: IBufferCell | null = null;
  private shown = 0;
  private off: () => void;

  constructor(
    private term: Terminal,
    screen: HTMLElement,
    private id: string,
    private cellSize: () => { w: number; h: number }
  ) {
    this.layer = document.createElement("div");
    this.layer.className = "ot-term-redact ot-streamer-ui";
    screen.appendChild(this.layer);

    // Boxes take the pointer (so a drag can't start a selection that would
    // copy what's underneath); a click reveals, the hint explains.
    this.layer.addEventListener("pointerdown", (e) => {
      const i = this.boxes.indexOf(e.target as HTMLElement);
      if (i < 0 || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      hideHint();
      const value = this.values[i];
      peek(value, (x, y) => this.isOver(value, x, y), e.clientX, e.clientY);
    });
    this.layer.addEventListener("pointermove", (e) => {
      const i = this.boxes.indexOf(e.target as HTMLElement);
      if (i < 0 || isRevealed(this.values[i])) return hideHint();
      showHint(e.clientX, e.clientY, "Hidden by streamer mode · click to reveal");
    });
    this.layer.addEventListener("pointerleave", () => hideHint());
    // Swallow the rest of the gesture so xterm never sees half of it.
    for (const t of ["mousedown", "mouseup", "click", "dblclick", "contextmenu"] as const) {
      this.layer.addEventListener(t, (e) => {
        if (this.boxes.includes(e.target as HTMLElement)) {
          e.preventDefault();
          e.stopPropagation();
        }
      });
    }

    this.off = onStreamerChange(() => this.render());
  }

/** Whether the pointer is on any box (shown now) that holds `value`. */
  private isOver(value: string, x: number, y: number): boolean {
    const pad = 4;
    for (let i = 0; i < this.shown; i++) {
      if (this.values[i] !== value) continue;
      const r = this.boxes[i].getBoundingClientRect();
      if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) return true;
    }
    return false;
  }

  private spansFor(text: string, cfg: DetectConfig): Span[] {
    if (this.cacheVer !== configVersion) {
      this.cache.clear();
      this.cacheVer = configVersion;
    }
    let s = this.cache.get(text);
    if (!s) {
      s = findSecrets(text, cfg);
      if (this.cache.size >= CACHE_MAX) this.cache.clear();
      this.cache.set(text, s);
    }
    return s;
  }

  /** Called from xterm's onRender (and on any streamer change). */
  render(): void {
    const cfg = configFor("terminals");
    let used = 0;
    if (cfg) {
      const buf = this.term.buffer.active;
      const cols = this.term.cols;
      const top = buf.viewportY;
      const end = top + this.term.rows;
      const { w, h } = this.cellSize();
      if (w > 0 && h > 0) {
        let r = top;
        for (let g = 0; r > 0 && g < MAX_WRAP && buf.getLine(r)?.isWrapped; g++) r--;
        while (r < end && r < buf.length) {
          let k = r + 1;
          while (k < buf.length && k - r < MAX_WRAP && buf.getLine(k)?.isWrapped) k++;

          // Fast path: plain narrow text maps index → (row, col) arithmetically.
          let text = "";
          let simple = true;
          for (let i = r; i < k; i++) {
            const line = buf.getLine(i);
            if (!line) break;
            const last = i === k - 1;
            const s = line.translateToString(last);
            if (!last && s.length !== cols) simple = false;
            text += s;
          }
          if (simple && /[^\x00-\x7e]/.test(text)) simple = false;
          let map: Int32Array | null = null;
          if (!simple) ({ text, map } = this.mapped(r, k));

          const spans = text.length >= 4 || cfg.terms.length ? this.spansFor(text, cfg) : [];
          for (const sp of spans) {
            const value = text.slice(sp.start, sp.end);
            // Walk the span row by row: one box per row it covers.
            let i = sp.start;
            while (i < sp.end) {
              let row: number;
              let col: number;
              let j = i;
              let width: number;
              if (!map) {
                row = r + Math.floor(i / cols);
                col = i % cols;
                const rowEnd = (Math.floor(i / cols) + 1) * cols;
                j = Math.min(sp.end, rowEnd);
                width = j - i;
              } else {
                row = map[i * 3];
                col = map[i * 3 + 1];
                let lastCol = col + map[i * 3 + 2];
                j = i + 1;
                while (j < sp.end && map[j * 3] === row) {
                  lastCol = map[j * 3 + 1] + map[j * 3 + 2];
                  j++;
                }
                width = lastCol - col;
              }
              if (row >= top && row < end) {
                this.place(used++, value, col, row - top, width, w, h);
              }
              i = j;
            }
          }
          r = k;
        }
      }
    }
    for (let i = used; i < this.shown; i++) this.boxes[i].style.display = "none";
    this.shown = used;
    setHiddenCount(`term:${this.id}`, used);
  }

  /** Text of rows [r, k) built cell by cell, with (row, col, width) for every
   *  UTF-16 unit, for lines with wide or combining characters. */
  private mapped(r: number, k: number): { text: string; map: Int32Array } {
    const buf = this.term.buffer.active;
    this.cell ??= buf.getNullCell();
    const cell = this.cell;
    const cols = this.term.cols;
    let text = "";
    const m: number[] = [];
    for (let i = r; i < k; i++) {
      const line = buf.getLine(i);
      if (!line) break;
      let lastNonSpace = -1;
      const rowStart = text.length;
      const rowMap: number[] = [];
      for (let x = 0; x < cols; x++) {
        line.getCell(x, cell);
        const width = cell.getWidth();
        if (width === 0) continue;
        const ch = cell.getChars() || " ";
        for (let u = 0; u < ch.length; u++) rowMap.push(i, x, width);
        text += ch;
        if (ch !== " ") lastNonSpace = text.length;
      }
      if (i === k - 1 && lastNonSpace >= 0) {
        // Trim the last row's trailing blanks, like translateToString(true).
        const keep = lastNonSpace - rowStart;
        text = text.slice(0, lastNonSpace);
        rowMap.length = keep * 3;
      } else if (i === k - 1) {
        text = text.slice(0, rowStart);
        rowMap.length = 0;
      }
      for (const v of rowMap) m.push(v);
    }
    return { text, map: Int32Array.from(m) };
  }

  private place(i: number, value: string, col: number, y: number, cells: number, w: number, h: number): void {
    let box = this.boxes[i];
    if (!box) {
      box = document.createElement("div");
      box.className = "ot-term-secret";
      this.boxes.push(box);
      this.layer.appendChild(box);
    }
    this.values[i] = value;
    // Rounded outward so a fractional cell size never leaves a sliver of a
    // glyph peeking out at either edge.
    const x0 = Math.floor(col * w) - 1;
    const x1 = Math.ceil((col + cells) * w) + 1;
    box.style.transform = `translate(${x0}px, ${Math.floor(y * h)}px)`;
    box.style.width = `${x1 - x0}px`;
    box.style.height = `${Math.ceil(h)}px`;
    box.classList.toggle("revealed", isRevealed(value));
    if (i >= this.shown) box.style.display = "block";
  }

  dispose(): void {
    this.off();
    setHiddenCount(`term:${this.id}`, 0);
    this.layer.remove();
  }
}
