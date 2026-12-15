/** A sliding "thumb" for pill toggles: one element glides between options
 *  instead of each option repainting, the same motion as the Settings tabs.
 *
 *  Attach once; it follows the active option by watching class changes, so
 *  the toggle's own code keeps flipping its class as before. The first
 *  placement (and the first after being hidden) snaps; later ones glide. */
export function attachSlider(wrap: HTMLElement, activeClass: string): void {
  wrap.classList.add("has-slider");
  const thumb = document.createElement("span");
  thumb.className = "seg-thumb";
  thumb.setAttribute("aria-hidden", "true");
  wrap.prepend(thumb);

  let placed = false;
  let queued = false;
  const place = () => {
    queued = false;
    const active = Array.from(wrap.children).find(
      (c): c is HTMLElement => c !== thumb && c.classList.contains(activeClass)
    );
    if (!active || wrap.offsetWidth === 0) {
      thumb.classList.remove("visible");
      placed = false;
      return;
    }
    thumb.classList.toggle("instant", !placed);
    thumb.classList.add("visible");
    thumb.style.width = `${active.offsetWidth}px`;
    thumb.style.height = `${active.offsetHeight}px`;
    thumb.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
    placed = true;
  };
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(place);
  };
  new MutationObserver(schedule).observe(wrap, { attributes: true, attributeFilter: ["class"], subtree: true, childList: true });
  new ResizeObserver(schedule).observe(wrap);
  schedule();
}
