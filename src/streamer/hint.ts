/** The small "Hidden by streamer mode · click to reveal" label that follows
 *  the pointer over hidden text. One element for the whole app. */
let el: HTMLElement | null = null;
let showTimer: number | null = null;

function ensure(): HTMLElement {
  if (el) return el;
  el = document.createElement("div");
  el.className = "ot-secret-hint ot-streamer-ui";
  el.setAttribute("role", "tooltip");
  document.body.appendChild(el);
  return el;
}

/** Positions the hint near (x, y); `text` null keeps the current text. Shown
 *  after a short delay so a pointer just passing over doesn't flash it. */
export function showHint(x: number, y: number, text: string | null): void {
  const h = ensure();
  if (text !== null) h.textContent = text;
  const w = h.offsetWidth || 220;
  const left = Math.min(Math.max(8, x + 12), window.innerWidth - w - 8);
  const top = y + 22 > window.innerHeight - 30 ? y - 30 : y + 18;
  h.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  if (h.classList.contains("visible") || showTimer !== null) return;
  showTimer = window.setTimeout(() => {
    showTimer = null;
    h.classList.add("visible");
  }, 260);
}

export function hideHint(): void {
  if (showTimer !== null) window.clearTimeout(showTimer);
  showTimer = null;
  el?.classList.remove("visible");
}
