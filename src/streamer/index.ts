/** Streamer mode: hides keys, passwords, emails and other sensitive text on
 *  screen while you stream or record, and can take the whole window out of
 *  screen capture.
 *
 *  - state.ts       on/off, detected apps, reveals, capture hiding
 *  - detect.ts      what counts as sensitive
 *  - termRedact.ts  blur boxes in terminal panes
 *  - domRedact.ts   everything else, via CSS highlights
 *  - ui.ts          title-bar badge, status card, capture frame, toasts */
import "./streamer.css";
import { startStreamerMode } from "./state";
import { startDomRedaction } from "./domRedact";
import { mountStreamerUi, type StreamerUiHandlers } from "./ui";
import { isEnvFile } from "./detect";

export {
  applyStreamerSettings,
  detectedApps,
  isActive as streamerActive,
  listApps,
  onStreamerChange,
  reason as streamerReason,
  refreshDetection,
  setMode as setStreamerMode,
  setSensitiveScreen,
  toggleCaptureHidden,
} from "./state";

/** Starts protection before anything is drawn, then mounts the badge into
 *  the title bar's tool strip. */
export function initStreamerMode(tools: HTMLElement, handlers: StreamerUiHandlers): void {
  startStreamerMode();
  startDomRedaction();
  mountStreamerUi(tools, handlers);
}

/** Marks an editor host as showing a .env-style file, where every value is a
 *  secret whatever its name. */
export function markEnvEditor(host: HTMLElement, fileName: string): void {
  host.toggleAttribute("data-ot-env", isEnvFile(fileName));
}
