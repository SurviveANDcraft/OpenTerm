/** The live transcript under the "Live text" pill: the recording streamed to
 *  Gemini's transcription model while you speak. It's a preview only; the
 *  text that gets pasted still comes from the dictation model after you stop.
 *
 *  The model works in utterances. While one is spoken it sends the whole
 *  utterance so far, again and again (`interimInputTranscription`), and may
 *  correct earlier words as it hears more; at the pause it sends the final
 *  text (`inputTranscription`) and the next utterance starts fresh.
 *
 *  A connection that drops mid-recording is redialed with a fresh token and
 *  the audio said meanwhile is sent on, so the words keep coming. Every drop
 *  is written to dictation/live.log with its reason.
 *
 *  The API key never comes here: the agent mints a single-use token. */

import { invoke } from "@tauri-apps/api/core";

const ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
export const LIVE_TRANSCRIBE_MODEL = "gemini-transcribe-live-1";
const MIME = "audio/pcm;rate=16000";
/** Audio held while (re)connecting: 20 s at 16 kHz, 16-bit. */
const MAX_BUFFER = 16_000 * 2 * 20;
/** After the recording ends, how long the last words may take to arrive. */
const FLUSH_MS = 1500;
/** From asking for a token to the server's setupComplete. */
const SETUP_TIMEOUT_MS = 10_000;
/** Redials per recording before it gives up and shows the waves. */
const MAX_REDIALS = 3;

export interface LiveTextEvents {
  /** The utterance being spoken, whole, as heard so far. */
  onInterim(text: string): void;
  /** That utterance, settled. */
  onFinal(text: string): void;
  /** The connection was redialed: whatever utterance was open is over. */
  onBreak(): void;
  /** No transcript this time (no key, no connection, refused). */
  onFail(): void;
}

interface ServerMessage {
  setupComplete?: unknown;
  serverContent?: {
    interimInputTranscription?: { text?: string };
    inputTranscription?: { text?: string };
  };
  goAway?: { timeLeft?: string };
  error?: { message?: string; code?: number; status?: string };
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function liveLog(line: string): void {
  void invoke("overlay_log", { line }).catch(() => {});
}

export class LiveTranscriber {
  private ws: WebSocket | null = null;
  private ready = false;
  private ended = false;
  private closed = false;
  /** Audio not yet on a ready connection, oldest first. */
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private timer: number | null = null;
  private redials = 0;
  /** Bumped per dial, so a late token or socket event from a dropped
   *  connection is ignored. */
  private attempt = 0;
  private readonly startedAt = performance.now();
  private heard = false;

  constructor(private readonly ev: LiveTextEvents) {
    this.connect();
  }

  /** 16 kHz mono 16-bit little-endian PCM. */
  push(pcm: Uint8Array): void {
    if (this.closed || this.ended) return;
    if (this.ready) {
      this.sendAudio(pcm);
      return;
    }
    // Copied: the channel may reuse the buffer.
    this.pending.push(pcm.slice());
    this.pendingBytes += pcm.length;
    while (this.pendingBytes > MAX_BUFFER && this.pending.length > 1) this.pendingBytes -= this.pending.shift()!.length;
  }

  /** The recording is over: let the last words through, then hang up. */
  end(): void {
    if (this.closed || this.ended) return;
    this.ended = true;
    // Still connecting: the setup handler sends what was said, then ends.
    if (!this.ready) return;
    this.send({ realtimeInput: { audioStreamEnd: true } });
    this.clearTimer();
    this.timer = window.setTimeout(() => this.close(), FLUSH_MS);
  }

  /** Hangs up now; no events after this. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    this.pending = [];
    this.drop();
  }

  private get at(): string {
    return `${((performance.now() - this.startedAt) / 1000).toFixed(1)}s`;
  }

  private clearTimer(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  /** Lets go of the current socket without its handlers reacting. */
  private drop(): void {
    this.attempt++;
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }

  private connect(): void {
    this.drop();
    const attempt = this.attempt;
    this.clearTimer();
    this.timer = window.setTimeout(() => attempt === this.attempt && this.lost("no setupComplete in time"), SETUP_TIMEOUT_MS);
    invoke<string>("gemini_live_token").then(
      (token) => attempt === this.attempt && !this.closed && this.dial(token),
      (e: unknown) => attempt === this.attempt && this.lost(`token: ${e instanceof Error ? e.message : String(e)}`, true)
    );
  }

  /** The connection is gone. Mid-recording that's a redial, keeping the
   *  audio said meanwhile; after the recording it's simply the end. */
  private lost(reason: string, fatal = false): void {
    if (this.closed) return;
    liveLog(`live transcript dropped at ${this.at}: ${reason}${this.ended ? " (after the recording)" : ""}`);
    if (this.ended) return this.close();
    if (!fatal && this.redials < MAX_REDIALS) {
      this.redials++;
      liveLog(`redialing (${this.redials}/${MAX_REDIALS})`);
      this.ev.onBreak();
      this.connect();
      return;
    }
    this.close();
    this.ev.onFail();
  }

  private send(msg: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private sendAudio(pcm: Uint8Array): void {
    this.send({ realtimeInput: { audio: { data: b64(pcm), mimeType: MIME } } });
  }

  private dial(token: string): void {
    const attempt = this.attempt;
    const ws = new WebSocket(`${ENDPOINT}?access_token=${encodeURIComponent(token)}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ setup: { model: `models/${LIVE_TRANSCRIBE_MODEL}`, inputAudioTranscription: {} } }));
    };
    ws.onmessage = (e: MessageEvent<string | ArrayBuffer>) => {
      if (attempt !== this.attempt) return;
      const raw = typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data);
      let msg: ServerMessage;
      try {
        msg = JSON.parse(raw) as ServerMessage;
      } catch {
        return;
      }
      this.handle(msg);
    };
    // The close event that follows carries the reason; wait for it.
    ws.onerror = () => {};
    ws.onclose = (e: CloseEvent) => {
      if (attempt !== this.attempt) return;
      this.lost(`closed ${e.code}${e.reason ? ` "${e.reason}"` : ""}`, e.code === 1008 && !this.heard);
    };
  }

  private handle(msg: ServerMessage): void {
    if (msg.error) {
      const fatal = /api key|permission|unauthenticated|not found|not supported/i.test(msg.error.message ?? "");
      return this.lost(`server error ${msg.error.code ?? ""} ${msg.error.status ?? ""} ${msg.error.message ?? ""}`.trim(), fatal);
    }
    if (msg.goAway) liveLog(`server goAway at ${this.at} (time left ${msg.goAway.timeLeft ?? "?"})`);
    if (msg.setupComplete && !this.ready) {
      this.ready = true;
      this.clearTimer();
      for (const chunk of this.pending) this.sendAudio(chunk);
      this.pending = [];
      this.pendingBytes = 0;
      if (this.ended) {
        // Stopped while connecting: still worth the words already said.
        this.ended = false;
        this.end();
      }
      return;
    }
    const sc = msg.serverContent;
    if (!sc) return;
    const interim = sc.interimInputTranscription?.text;
    if (typeof interim === "string") {
      this.heard = true;
      this.ev.onInterim(interim);
    }
    const final = sc.inputTranscription?.text;
    if (typeof final === "string") {
      this.heard = true;
      this.ev.onFinal(final);
    }
  }
}
