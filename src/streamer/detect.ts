/** Streamer mode: finds the sensitive parts of a piece of text.
 *
 *  Pure and synchronous: given one logical line (a terminal line, an editor
 *  line, a paragraph), returns the [start, end) spans to hide. Everything here
 *  is tuned for precision first: a streamer who sees half their screen blurred
 *  turns the feature off, which protects nothing. Each rule is anchored on
 *  something a secret actually looks like (a provider prefix, a `password=`,
 *  `user:pass@host`), not on "looks random". */

export interface DetectConfig {
  keys: boolean;
  secrets: boolean;
  emails: boolean;
  cards: boolean;
  ips: boolean;
  userPaths: boolean;
  /** Lower-cased literal words to always hide. */
  terms: string[];
  /** Exact texts never to hide (marked "Not a secret"). */
  allow?: Set<string>;
}

export interface Span {
  start: number;
  end: number;
}

// ---------------------------------------------------------------- API keys & tokens
// One alternation, so a line is walked once for every provider. The
// lookbehind keeps a prefix from matching mid-word ("task-ant-…").
const KEY_RE = new RegExp(
  "(?<![A-Za-z0-9_\\-])(?:" +
    [
      // Prefixes that can only start a key are hidden after a few characters,
      // so a key an agent streams out token by token is covered from its
      // first frame on screen, not once it has grown to full length.
      // Anthropic, OpenRouter, OpenAI (project/service/admin and legacy keys)
      "sk-ant-[A-Za-z0-9_\\-]{4,}",
      "sk-or-v1-[A-Za-z0-9]{4,}",
      "sk-(?:proj|svcacct|admin)-[A-Za-z0-9_\\-]{4,}",
      "sk-None-[A-Za-z0-9_\\-]{20,}",
      "sk-[A-Za-z0-9]{32,}",
      // Stripe, ElevenLabs-style sk_…
      "(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{4,}",
      "pk_live_[A-Za-z0-9]{16,}",
      "whsec_[A-Za-z0-9+/=]{6,}",
      "sk_[a-f0-9]{40,}",
      // GitHub, GitLab
      "gh[pousr]_[A-Za-z0-9]{8,}",
      "github_pat_[A-Za-z0-9_]{4,}",
      "glpat-[A-Za-z0-9_\\-]{6,}",
      // Slack
      "xox[abposr]-[A-Za-z0-9\\-]{6,}",
      "xapp-\\d-[A-Za-z0-9\\-]{10,}",
      // AWS access key ids
      "(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|AROA|APKA)[A-Z0-9]{16}",
      // Google: API keys, OAuth access/refresh tokens, client secrets
      "AIza[0-9A-Za-z_\\-]{35}",
      "ya29\\.[0-9A-Za-z_\\-]{20,}",
      "1//0[0-9A-Za-z_\\-]{30,}",
      "GOCSPX-[A-Za-z0-9_\\-]{20,}",
      // SendGrid, npm, PyPI, Hugging Face, Replicate, Groq, xAI, Perplexity
      "SG\\.[A-Za-z0-9_\\-]{16,}\\.[A-Za-z0-9_\\-]{16,}",
      "npm_[A-Za-z0-9]{36}",
      "pypi-[A-Za-z0-9_\\-]{50,}",
      "hf_[A-Za-z0-9]{30,}",
      "r8_[A-Za-z0-9]{30,}",
      "gsk_[A-Za-z0-9]{40,}",
      "xai-[A-Za-z0-9]{40,}",
      "pplx-[A-Za-z0-9]{40,}",
      // Supabase, Shopify, DigitalOcean, Linear, Notion, Figma, Postman,
      // Doppler, Netlify, Atlassian, Modal, Mailgun, Twilio
      "sb_secret_[A-Za-z0-9_\\-]{20,}",
      "sbp_[a-f0-9]{40}",
      "shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}",
      "dop_v1_[a-f0-9]{64}",
      "lin_api_[A-Za-z0-9]{40}",
      "(?:secret_|ntn_)[A-Za-z0-9]{40,}",
      "figd_[A-Za-z0-9_\\-]{30,}",
      "PMAK-[A-Za-z0-9]{24}-[A-Za-z0-9]{34}",
      "dp\\.(?:pt|st|sa|ct|scim|audit)\\.[A-Za-z0-9]{40,}",
      "nfp_[A-Za-z0-9]{36,}",
      "ATATT3[A-Za-z0-9_=\\-]{100,}",
      "(?:ak|as)-[A-Za-z0-9]{20,}",
      "key-[0-9a-f]{32}",
      "(?:AC|SK)[0-9a-f]{32}",
      // Discord bot tokens, Telegram bot tokens
      "[MNO][A-Za-z0-9]{23,25}\\.[A-Za-z0-9_\\-]{6}\\.[A-Za-z0-9_\\-]{27,}",
      "\\d{8,10}:AA[A-Za-z0-9_\\-]{33}",
      // JWTs (Supabase anon/service keys, session tokens, …)
      "eyJ[A-Za-z0-9_\\-]{10,}\\.eyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}",
      // Azure storage connection strings
      "AccountKey=[A-Za-z0-9+/=]{40,}",
    ].join("|") +
    ")",
  "g"
);

/** Webhook URLs are credentials on their own: hide the secret path. */
const WEBHOOK_RE =
  /(?:hooks\.slack\.com\/services|discord(?:app)?\.com\/api\/webhooks|outlook\.office\.com\/webhook)\/([A-Za-z0-9_\-/]{10,})/g;

/** A PEM header, or a lone base64 run (the body of a key block). */
const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const BASE64_LINE_RE = /^\s*([A-Za-z0-9+/]{40,}={0,2})\s*$/;

// ---------------------------------------------------------------- passwords & secrets
const ASSIGN_RE =
  /([A-Za-z0-9_.\-]*?(?:api[_\-.]?key|apikey|secret|token|passw(?:or)?d|passwd|pwd|auth[_\-]?key|access[_\-]?key|private[_\-]?key|client[_\-]?secret|credentials?|session[_\-]?(?:id|key|secret)|cookie|signing[_\-]?key|webhook[_\-]?url|dsn|database[_\-]?url|conn(?:ection)?[_\-]?str(?:ing)?)[A-Za-z0-9_.\-]*)(["']?\s*(?::=|=>|=|:)\s*["'`]?)([^\s"'`,;&]{4,})/gi;
const BEARER_RE = /\b(?:Bearer|Basic|Token)\s+([A-Za-z0-9._~+/=\-]{12,})/g;
const CONN_RE = /\b[a-z][a-z0-9+.\-]{1,20}:\/\/[^\s:/@'"]+:([^\s@/'"]+)@/gi;
const URL_PARAM_RE =
  /[?&#](?:access_token|refresh_token|id_token|token|api_?key|key|secret|client_secret|password|pwd|sig|signature|auth|code|session|x-amz-signature|x-amz-credential|x-amz-security-token)=([^&\s#"'<>]{6,})/gi;

/** Values that a key-ish name is commonly paired with but that aren't secrets. */
const NOT_SECRET_VALUE = /^(?:true|false|null|none|nil|undefined|string|number|boolean|bool|int|str|any|object|optional|required|redacted|hidden|secret|password|token|changeme|example|placeholder|\*+|x+|•+|\.{3,}|<[^>]*>|\[[^\]]*\]|\{[^}]*\})$/i;

function plausibleSecret(v: string): boolean {
  if (NOT_SECRET_VALUE.test(v)) return false;
  if (/[(){}[\]<>]/.test(v)) return false; // a call or an expression, not a literal
  if (/^[$%@&]/.test(v)) return false; // $ENV, %VAR%, references
  if (/^\d+(?:\.\d+)?$/.test(v)) return false; // counts, sizes ("total_tokens": 1500)
  if (/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/.test(v)) return false; // config.apiKey, process.env.X
  if (/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)/i.test(v)) return false;
  // A real secret has a digit in it or is long. "getToken" and "myPassword" aren't.
  return /\d/.test(v) || v.length >= 12;
}

// ---------------------------------------------------------------- personal details
const EMAIL_RE = /(?<![\w.+\-])[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.([A-Za-z]{2,24})(?![\w\-])/g;
/** "@2x.png", "@1.2.3": things that look like an address after a file name. */
const NOT_EMAIL_TLD = /^(?:png|jpe?g|gif|svg|webp|avif|ico|js|mjs|cjs|ts|tsx|jsx|css|scss|json|md|html?|lock|map|wasm|rs|py|go|sh|ps1|exe|dll|zip|log|txt)$/i;

const CARD_RE = /(?<![\d.\-])[2-6]\d{3}(?:[ \-]?\d{3,4}){2,4}(?![\d\-])/g;

const IPV4_RE = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.]*\d)/g;

const USERPATH_RE = /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/(?:home|Users)\/)([^\\/\s"'<>|:*?]+)/gi;
const NOT_USER = /^(?:public|default|all users|default user|shared|\.\.?|~|%username%|\$env:username|\$user|<[^>]*>|\{[^}]*\})$/i;

function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function publicIp(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => n > 255)) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  // Well-known public resolvers are on screen in tutorials, not anyone's address.
  if ((a === 1 && b === 1 && c === 1 && d === 1) || (a === 8 && b === 8 && (c === 8 || c === 4))) return false;
  return true;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

let termsKey = "";
let termsRe: RegExp | null = null;
function customTermsRe(terms: string[]): RegExp | null {
  const key = terms.join("\u0000");
  if (key !== termsKey) {
    termsKey = key;
    const usable = terms.filter((t) => t.length >= 2).sort((a, b) => b.length - a.length);
    termsRe = usable.length ? new RegExp(usable.map(escapeRe).join("|"), "gi") : null;
  }
  return termsRe;
}

/** Cheap gate: a line with none of these characters can't hold anything any
 *  rule looks for, so most terminal output skips the regexes entirely. */
function mightContain(text: string, cfg: DetectConfig): boolean {
  if (cfg.terms.length) return true;
  if (text.length < 4) return false;
  return /[0-9:=@_\-\\/]/.test(text);
}

/** Sensitive spans in `text`, sorted and merged. `env` treats the line as a
 *  line of a .env file: every value is hidden, whatever its name. */
export function findSecrets(text: string, cfg: DetectConfig, env = false): Span[] {
  const out: Span[] = [];
  const allow = cfg.allow && cfg.allow.size ? cfg.allow : null;
  const add = (start: number, end: number) => {
    if (end > start && !(allow && allow.has(text.slice(start, end)))) out.push({ start, end });
  };

  if (env) {
    const m = /^(\s*(?:export\s+)?[A-Za-z_][\w.\-]*\s*=\s*)(.*?)\s*$/.exec(text);
    if (m && m[2] && !m[2].startsWith("#")) add(m[1].length, m[1].length + m[2].length);
  }

  if (mightContain(text, cfg)) {
    let m: RegExpExecArray | null;
    if (cfg.keys) {
      KEY_RE.lastIndex = 0;
      while ((m = KEY_RE.exec(text))) add(m.index, m.index + m[0].length);
      WEBHOOK_RE.lastIndex = 0;
      while ((m = WEBHOOK_RE.exec(text))) {
        const s = m.index + m[0].length - m[1].length;
        add(s, m.index + m[0].length);
      }
      PEM_RE.lastIndex = 0;
      while ((m = PEM_RE.exec(text))) add(0, text.length);
      const b = BASE64_LINE_RE.exec(text);
      // Mixed case and digits: a key body. Pure hex is a hash (git, sha256).
      if (b && !/^[0-9a-f]+$/i.test(b[1]) && /[A-Z]/.test(b[1]) && /[a-z]/.test(b[1]) && /\d/.test(b[1])) {
        add(b.index + text.indexOf(b[1]), b.index + text.indexOf(b[1]) + b[1].length);
      }
    }
    if (cfg.secrets) {
      ASSIGN_RE.lastIndex = 0;
      while ((m = ASSIGN_RE.exec(text))) {
        const v = m[3].replace(/["'`]+$/, "");
        if (!plausibleSecret(v)) continue;
        const s = m.index + m[1].length + m[2].length;
        add(s, s + v.length);
      }
      BEARER_RE.lastIndex = 0;
      while ((m = BEARER_RE.exec(text))) {
        if (!plausibleSecret(m[1])) continue;
        add(m.index + m[0].length - m[1].length, m.index + m[0].length);
      }
      CONN_RE.lastIndex = 0;
      while ((m = CONN_RE.exec(text))) {
        const pw = m[1];
        if (/^(?:\*+|x+|\$\{?\w+\}?|<[^>]*>|password|pass)$/i.test(pw)) continue;
        const end = m.index + m[0].length - 1; // before the '@'
        add(end - pw.length, end);
      }
      URL_PARAM_RE.lastIndex = 0;
      while ((m = URL_PARAM_RE.exec(text))) add(m.index + m[0].length - m[1].length, m.index + m[0].length);
    }
    if (cfg.emails && text.includes("@")) {
      EMAIL_RE.lastIndex = 0;
      while ((m = EMAIL_RE.exec(text))) {
        if (NOT_EMAIL_TLD.test(m[1])) continue;
        if (/^git@/i.test(m[0])) continue; // ssh remotes, not an address
        add(m.index, m.index + m[0].length);
      }
    }
    if (cfg.cards) {
      CARD_RE.lastIndex = 0;
      while ((m = CARD_RE.exec(text))) {
        const digits = m[0].replace(/[ \-]/g, "");
        if (digits.length < 13 || digits.length > 19) continue;
        if (!/[ \-]/.test(m[0]) && digits.length !== 15 && digits.length !== 16) continue;
        if (/^(\d)\1+$/.test(digits) || !luhn(digits)) continue;
        add(m.index, m.index + m[0].length);
      }
    }
    if (cfg.ips) {
      IPV4_RE.lastIndex = 0;
      while ((m = IPV4_RE.exec(text))) {
        if (publicIp(+m[1], +m[2], +m[3], +m[4])) add(m.index, m.index + m[0].length);
      }
    }
    if (cfg.userPaths) {
      USERPATH_RE.lastIndex = 0;
      while ((m = USERPATH_RE.exec(text))) {
        if (NOT_USER.test(m[1])) continue;
        const s = m.index + m[0].length - m[1].length;
        add(s, s + m[1].length);
      }
    }
    const tr = customTermsRe(cfg.terms);
    if (tr) {
      tr.lastIndex = 0;
      while ((m = tr.exec(text))) add(m.index, m.index + m[0].length);
    }
  }

  if (out.length < 2) return out;
  out.sort((a, b) => a.start - b.start);
  const merged: Span[] = [out[0]];
  for (let i = 1; i < out.length; i++) {
    const last = merged[merged.length - 1];
    if (out[i].start <= last.end) last.end = Math.max(last.end, out[i].end);
    else merged.push(out[i]);
  }
  return allow ? merged.filter((s) => !allow.has(text.slice(s.start, s.end))) : merged;
}

/** File names whose every value is a secret by convention. */
export function isEnvFile(name: string): boolean {
  const n = name.toLowerCase();
  return /^\.env(?:\.|$)/.test(n) || n.endsWith(".env") || n === ".npmrc" || n === ".pypirc" || n === ".netrc" || n === "credentials";
}
