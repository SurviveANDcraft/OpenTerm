// Entry point of the agent's overlay windows. Each window hosts one renderer
// and listens to a single ordered channel from the agent: JSON for state
// changes, 25 raw bytes for each level frame, and (live text only) the
// recording itself, as tagged even-length PCM frames.

import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Anchor, GlowRenderer, NoticeKind, PillRenderer } from "./overlay";
import { LiveTranscriber } from "./liveText";

type Message =
  | { t: "theme"; vars: Record<string, string> }
  | { t: "begin"; seq: number; anchor: Anchor; hint: boolean; maxSeconds: number; live?: boolean }
  | { t: "thinking"; polishing: boolean }
  | { t: "status"; text: string }
  | { t: "done"; label: string }
  | { t: "cancel" }
  | { t: "clear" }
  | { t: "fade" }
  | { t: "notice"; seq: number; text: string; kind: NoticeKind; anchor: Anchor; clickable: boolean; morph: boolean }
  | { t: "preview"; seq: number; anchor: Anchor; live?: boolean };

const isGlow = getCurrentWindow().label === "overlay-glow";
const finished = (seq: number) => void invoke("overlay_finished", { seq }).catch(() => {});

const pill = isGlow ? null : new PillRenderer(document.body);
const glow = isGlow ? new GlowRenderer(document.body) : null;
if (pill) {
  pill.onFinished = finished;
  pill.onClick = () => void invoke("overlay_click").catch(() => {});
}
if (glow) glow.onFinished = finished;

/** The live transcript of the recording in progress, if any. */
let live: LiveTranscriber | null = null;

function hangUp(): void {
  live?.close();
  live = null;
}

function handle(m: Message): void {
  switch (m.t) {
    case "theme":
      for (const [k, v] of Object.entries(m.vars)) document.documentElement.style.setProperty(k, v);
      pill?.refreshTheme();
      break;
    case "begin":
      hangUp();
      pill?.begin(m);
      if (pill && m.live) {
        const session: LiveTranscriber = new LiveTranscriber({
          onInterim: (text) => live === session && pill.liveInterim(text),
          onFinal: (text) => live === session && pill.liveFinal(text),
          onBreak: () => live === session && pill.liveBreak(),
          onFail: () => live === session && pill.liveFallback(),
        });
        live = session;
      }
      glow?.begin(m);
      break;
    case "thinking":
      // The recording is over; its last words may still be on their way.
      live?.end();
      pill?.thinking(m.polishing);
      glow?.thinking();
      break;
    case "status":
      pill?.status(m.text);
      break;
    case "done":
      hangUp();
      pill?.done(m.label);
      glow?.done();
      break;
    case "cancel":
      hangUp();
      pill?.cancel();
      glow?.fade();
      break;
    case "clear":
      hangUp();
      pill?.hideNow();
      glow?.hideNow();
      break;
    case "fade":
      glow?.fade();
      break;
    case "notice":
      hangUp();
      pill?.notice(m);
      break;
    case "preview":
      hangUp();
      pill?.demo({ seq: m.seq, anchor: m.anchor, listen: 1.3, think: 0.8, loop: false, live: m.live });
      glow?.demo({ seq: m.seq, listen: 1.3, think: 0.8, loop: false });
      break;
  }
}

const channel = new Channel<Message | ArrayBuffer>();
channel.onmessage = (m) => {
  if (m instanceof ArrayBuffer) {
    const bytes = new Uint8Array(m);
    // Level frames are 25 bytes; PCM frames are even, behind a 2-byte tag.
    if (bytes.length % 2 === 0) {
      if (bytes[0] === 0xa5 && bytes[1] === 0x5a) live?.push(bytes.subarray(2));
      return;
    }
    pill?.levels(bytes);
    glow?.levels(bytes);
  } else {
    handle(m);
  }
};
void invoke("overlay_attach", { channel });
