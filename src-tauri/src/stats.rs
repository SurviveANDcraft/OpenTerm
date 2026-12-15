//! All-time usage stats: every agent message this computer ever sent, folded
//! into hourly buckets per project and model for the Stats tab and the yearly
//! Recap.
//!
//! `usage.rs` answers "what did this pane cost?" by parsing a handful of
//! sessions on demand. This answers the same question for *everything* — on
//! a heavy machine that is gigabytes of transcripts — so it is built to be
//! re-run on every open:
//!
//!   * **Incremental.** Each source file is remembered with its size, mtime
//!     and the byte offset parsing reached. Unchanged files cost one `stat`;
//!     a transcript that only grew is parsed from where it stopped.
//!   * **Persisted.** The per-file results live in `stats-cache.json` in the
//!     app data folder, so the first open after a restart is instant too.
//!     Entries outlive their transcripts: Claude Code prunes sessions older
//!     than 30 days by default, so the cache is what makes "all time" mean
//!     all time from the first scan on.
//!   * **Cheap per line.** Most transcript bytes are tool results and file
//!     contents. Lines are filtered with a byte search before any JSON parse,
//!     and assistant records are parsed into borrowed structs that skip the
//!     content they don't need.
//!   * **Parallel** across files.
//!
//! Counting rules:
//!
//!   * Claude Code writes one record per content block, each repeating the
//!     message's usage, and copies earlier messages into a new file when a
//!     session is resumed or forked. Messages are deduplicated by their API
//!     message id across all files; prompts by their record uuid.
//!   * Codex reports cumulative totals; each `token_count` event contributes
//!     its delta at its own timestamp, so long sessions spread over the hours
//!     they actually ran.
//!   * OpenCode records cost itself; that figure is used as-is.
//!   * Cost is computed at aggregation time from stored token counts, so an
//!     edit to `pricing.json` applies without re-reading anything.

use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex, OnceLock,
    },
    time::{Instant, UNIX_EPOCH},
};

use serde::{
    de::{IgnoredAny, SeqAccess, Visitor},
    Deserialize, Deserializer, Serialize,
};
use serde_json::Value;

use crate::usage::{
    claude_user_text, home_dir, load_pricing, now_ms, open_opencode_db, opencode_db_path,
    parse_iso_ms, price_for, ModelPrice, DATA_DIR,
};

/// Bump when the cached per-file shape or a parsing rule changes; an older
/// cache is then discarded and everything is re-read once.
const CACHE_VERSION: u32 = 3;

// ===================================================================
//  Cached per-file results
// ===================================================================

/// One API response. Stored as a JSON array to keep the cache small.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Msg(
    /// FNV-1a of the provider's message id; 0 when there is none to dedupe on.
    u64,
    /// Epoch ms.
    i64,
    /// Index into the file's `models`.
    u16,
    /// input, output (incl. reasoning), cache write 5m, cache write 1h, cache read, reasoning
    [u64; 6],
    /// Cost the harness reported itself, or -1 to price from tokens.
    f64,
    /// Bit 0: fast mode.
    u8,
    /// Indexes into the file's `tools`, one per tool call.
    Vec<u16>,
);

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct FileEntry {
    size: u64,
    mtime: i64,
    /// Bytes parsed so far, always at a line boundary.
    offset: u64,
    harness: String,
    session: String,
    /// Sub-agent transcripts roll up into their parent session.
    sidechain: bool,
    cwd: Option<String>,
    title: Option<String>,
    first: i64,
    last: i64,
    models: Vec<String>,
    tools: Vec<String>,
    msgs: Vec<Msg>,
    /// (uuid hash, epoch ms) per typed user prompt.
    prompts: Vec<(u64, i64)>,
    /// Codex: last cumulative totals seen and the active model, so an
    /// appended tail continues the delta chain.
    #[serde(default)]
    codex_totals: [u64; 4],
    #[serde(default)]
    codex_model: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Cache {
    version: u32,
    files: HashMap<String, FileEntry>,
    /// OpenCode lives in one database; fingerprinted by its files' mtimes.
    opencode_stamp: i64,
    opencode: Vec<FileEntry>,
}

fn cache_path() -> Option<PathBuf> {
    DATA_DIR.get().map(|d| d.join("stats-cache.json"))
}

fn state() -> &'static Mutex<Option<Cache>> {
    static S: OnceLock<Mutex<Option<Cache>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(None))
}

fn load_cache() -> Cache {
    let loaded: Option<Cache> = cache_path()
        .and_then(|p| fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok());
    match loaded {
        Some(c) if c.version == CACHE_VERSION => c,
        _ => Cache {
            version: CACHE_VERSION,
            ..Default::default()
        },
    }
}

fn save_cache(c: &Cache) {
    let Some(path) = cache_path() else { return };
    let Ok(bytes) = serde_json::to_vec(c) else { return };
    // Write-then-rename so a crash mid-write never leaves a torn cache.
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, bytes).is_ok() {
        let _ = fs::rename(&tmp, &path);
    }
}

fn fnv(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h.max(1)
}

fn mtime_ms(m: &fs::Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn intern(table: &mut Vec<String>, s: &str) -> u16 {
    if let Some(i) = table.iter().position(|x| x == s) {
        return i as u16;
    }
    table.push(s.to_string());
    (table.len() - 1) as u16
}

impl FileEntry {
    fn touch(&mut self, ms: i64) {
        if self.first == 0 || ms < self.first {
            self.first = ms;
        }
        if ms > self.last {
            self.last = ms;
        }
    }
}

// ===================================================================
//  Source discovery
// ===================================================================

struct Source {
    path: PathBuf,
    key: String,
    harness: &'static str,
    size: u64,
    mtime: i64,
}

fn push_source(out: &mut Vec<Source>, path: PathBuf, harness: &'static str) {
    let Ok(meta) = fs::metadata(&path) else { return };
    out.push(Source {
        key: path.to_string_lossy().to_string(),
        size: meta.len(),
        mtime: mtime_ms(&meta),
        path,
        harness,
    });
}

/// `~/.claude/projects/<project>/<session>.jsonl` plus sub-agent transcripts
/// at `<project>/<session>/subagents/*.jsonl`.
fn claude_sources(out: &mut Vec<Source>) {
    let Some(root) = home_dir().map(|h| h.join(".claude").join("projects")) else {
        return;
    };
    for dir in fs::read_dir(root).into_iter().flatten().flatten() {
        for f in fs::read_dir(dir.path()).into_iter().flatten().flatten() {
            let p = f.path();
            if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                push_source(out, p, "claude-code");
            } else if p.is_dir() {
                for s in fs::read_dir(p.join("subagents")).into_iter().flatten().flatten() {
                    let sp = s.path();
                    if sp.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                        push_source(out, sp, "claude-code");
                    }
                }
            }
        }
    }
}

/// `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (and the archive folder).
fn codex_sources(out: &mut Vec<Source>) {
    let Some(home) = home_dir() else { return };
    fn walk(dir: &Path, depth: u8, out: &mut Vec<Source>) {
        for e in fs::read_dir(dir).into_iter().flatten().flatten() {
            let p = e.path();
            if p.is_dir() {
                if depth < 4 {
                    walk(&p, depth + 1, out);
                }
            } else if p.extension().and_then(|x| x.to_str()) == Some("jsonl")
                && p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("rollout-"))
            {
                push_source(out, p, "codex");
            }
        }
    }
    walk(&home.join(".codex").join("sessions"), 0, out);
    walk(&home.join(".codex").join("archived_sessions"), 0, out);
}

// ===================================================================
//  Claude Code
// ===================================================================

#[derive(Deserialize)]
struct CLine<'a> {
    #[serde(rename = "type", borrow, default)]
    ty: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    timestamp: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    cwd: Option<Cow<'a, str>>,
    #[serde(rename = "sessionId", borrow, default)]
    session_id: Option<Cow<'a, str>>,
    #[serde(rename = "isSidechain", default)]
    is_sidechain: Option<bool>,
    #[serde(rename = "aiTitle", default)]
    ai_title: Option<String>,
    #[serde(borrow, default)]
    message: Option<CMsg<'a>>,
}

#[derive(Deserialize)]
struct CMsg<'a> {
    #[serde(borrow, default)]
    model: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    id: Option<Cow<'a, str>>,
    #[serde(default)]
    usage: Option<CUsage<'a>>,
    #[serde(default)]
    content: ToolNames,
}

#[derive(Deserialize, Default)]
struct CUsage<'a> {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    #[serde(default)]
    cache_creation_input_tokens: u64,
    #[serde(default)]
    cache_read_input_tokens: u64,
    #[serde(default)]
    cache_creation: Option<CCache>,
    #[serde(borrow, default)]
    speed: Option<Cow<'a, str>>,
}

#[derive(Deserialize, Default)]
struct CCache {
    #[serde(default)]
    ephemeral_5m_input_tokens: u64,
    #[serde(default)]
    ephemeral_1h_input_tokens: u64,
}

/// The `tool_use` block names of a message's content, without materialising
/// the content itself (thinking text, tool inputs) — which is most of an
/// assistant record's bytes.
#[derive(Default)]
struct ToolNames(Vec<String>);

impl<'de> Deserialize<'de> for ToolNames {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        #[derive(Deserialize)]
        struct Block<'a> {
            #[serde(rename = "type", borrow, default)]
            ty: Option<Cow<'a, str>>,
            #[serde(borrow, default)]
            name: Option<Cow<'a, str>>,
        }
        impl<'de> Visitor<'de> for V {
            type Value = ToolNames;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("message content")
            }
            fn visit_str<E>(self, _: &str) -> Result<ToolNames, E> {
                Ok(ToolNames::default())
            }
            fn visit_unit<E>(self) -> Result<ToolNames, E> {
                Ok(ToolNames::default())
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<ToolNames, A::Error> {
                let mut names = Vec::new();
                while let Some(b) = seq.next_element::<Block>()? {
                    if b.ty.as_deref() == Some("tool_use") {
                        names.push(b.name.map(|n| n.into_owned()).unwrap_or_else(|| "(unnamed)".into()));
                    }
                }
                Ok(ToolNames(names))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<ToolNames, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(ToolNames::default())
            }
        }
        d.deserialize_any(V)
    }
}

/// Opens `path` positioned at `from`, or at 0 when the file shrank (a
/// rewrite rather than an append).
fn open_at(path: &Path, from: u64) -> Option<(BufReader<fs::File>, u64)> {
    let mut f = fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let start = if from <= len { from } else { 0 };
    f.seek(SeekFrom::Start(start)).ok()?;
    Some((BufReader::with_capacity(256 * 1024, f), start))
}

/// Reads complete lines from `reader`, calling `f` with each, and returns the
/// offset just past the last complete line. A trailing partial line (a write
/// in progress) is left for the next pass.
fn for_each_line(mut reader: impl BufRead, start: u64, mut f: impl FnMut(&[u8])) -> u64 {
    let mut offset = start;
    let mut buf = Vec::with_capacity(64 * 1024);
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if buf.last() != Some(&b'\n') {
                    break;
                }
                offset += n as u64;
                f(&buf[..buf.len() - 1]);
            }
        }
    }
    offset
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    memchr::memmem::find(hay, needle).is_some()
}

fn parse_claude(src: &Source, prev: Option<FileEntry>) -> FileEntry {
    let resume = prev.as_ref().is_some_and(|p| src.size >= p.offset && p.offset > 0);
    let mut e = match prev {
        Some(p) if resume => p,
        _ => FileEntry {
            harness: src.harness.into(),
            session: src
                .path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string(),
            ..Default::default()
        },
    };
    let Some((reader, start)) = open_at(&src.path, if resume { e.offset } else { 0 }) else {
        return e;
    };
    // Message id → index, so a later record of the same message adds its
    // tool call to the one already counted instead of re-billing it.
    let mut by_id: HashMap<u64, usize> = e
        .msgs
        .iter()
        .enumerate()
        .filter(|(_, m)| m.0 != 0)
        .map(|(i, m)| (m.0, i))
        .collect();

    let end = for_each_line(reader, start, |line| {
        let is_assistant = contains(line, b"\"type\":\"assistant\"");
        if !is_assistant {
            if contains(line, b"\"type\":\"ai-title\"") {
                if let Ok(l) = serde_json::from_slice::<CLine>(line) {
                    if l.ai_title.is_some() {
                        e.title = l.ai_title;
                    }
                }
            } else if contains(line, b"\"type\":\"user\"") && !contains(line, b"\"tool_use_id\"") {
                let Ok(v) = serde_json::from_slice::<Value>(line) else { return };
                if e.cwd.is_none() {
                    e.cwd = v.get("cwd").and_then(Value::as_str).map(str::to_string);
                }
                if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                    e.sidechain = true;
                    if let Some(s) = v.get("sessionId").and_then(Value::as_str) {
                        e.session = s.to_string();
                    }
                }
                let ts = v.get("timestamp").and_then(Value::as_str).and_then(parse_iso_ms);
                if let Some(ms) = ts {
                    e.touch(ms);
                }
                if claude_user_text(&v).is_some() {
                    if let (Some(ms), Some(u)) = (ts, v.get("uuid").and_then(Value::as_str)) {
                        e.prompts.push((fnv(u), ms));
                    }
                }
            }
            return;
        }
        let Ok(l) = serde_json::from_slice::<CLine>(line) else { return };
        if l.ty.as_deref() != Some("assistant") {
            return;
        }
        let Some(m) = l.message else { return };
        let model = m.model.as_deref().unwrap_or("unknown");
        if model == "<synthetic>" {
            return;
        }
        if e.cwd.is_none() {
            e.cwd = l.cwd.map(|c| c.into_owned());
        }
        if l.is_sidechain == Some(true) && !e.sidechain {
            e.sidechain = true;
            if let Some(s) = l.session_id {
                e.session = s.into_owned();
            }
        }
        let Some(ts) = l.timestamp.as_deref().and_then(parse_iso_ms) else { return };
        e.touch(ts);
        let tools: Vec<u16> = m.content.0.iter().map(|n| intern(&mut e.tools, n)).collect();
        let id = m.id.as_deref().map(fnv).unwrap_or(0);
        if id != 0 {
            if let Some(&i) = by_id.get(&id) {
                e.msgs[i].6.extend(tools);
                return;
            }
        }
        let u = m.usage.unwrap_or_default();
        let (w5, w1h) = match &u.cache_creation {
            Some(c) => (c.ephemeral_5m_input_tokens, c.ephemeral_1h_input_tokens),
            None => (u.cache_creation_input_tokens, 0),
        };
        // Older records carry the total without the 5m/1h split.
        let w5 = w5 + u.cache_creation_input_tokens.saturating_sub(w5 + w1h);
        let mi = intern(&mut e.models, model);
        let fast = u.speed.as_deref() == Some("fast");
        e.msgs.push(Msg(
            id,
            ts,
            mi,
            [u.input_tokens, u.output_tokens, w5, w1h, u.cache_read_input_tokens, 0],
            -1.0,
            fast as u8,
            tools,
        ));
        if id != 0 {
            by_id.insert(id, e.msgs.len() - 1);
        }
    });

    e.size = src.size;
    e.mtime = src.mtime;
    e.offset = end;
    e
}

// ===================================================================
//  Codex
// ===================================================================

fn codex_tot(t: &Value) -> [u64; 4] {
    let g = |k: &str| t.get(k).and_then(Value::as_u64).unwrap_or(0);
    [
        g("input_tokens"),
        g("cached_input_tokens"),
        g("output_tokens"),
        g("reasoning_output_tokens"),
    ]
}

fn parse_codex(src: &Source, prev: Option<FileEntry>) -> FileEntry {
    let resume = prev.as_ref().is_some_and(|p| src.size >= p.offset && p.offset > 0);
    let mut e = match prev {
        Some(p) if resume => p,
        _ => {
            // rollout-2026-07-10T21-35-57-<uuid>: the uuid is the last 5 groups.
            let stem = src.path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            let parts: Vec<&str> = stem.split('-').collect();
            let sid = if parts.len() >= 5 { parts[parts.len() - 5..].join("-") } else { stem.into() };
            FileEntry {
                harness: "codex".into(),
                session: sid,
                ..Default::default()
            }
        }
    };
    let Some((reader, start)) = open_at(&src.path, if resume { e.offset } else { 0 }) else {
        return e;
    };
    let mut pending_tools: Vec<u16> = Vec::new();
    let mut prompt_seq = e.prompts.len() as u64;

    let end = for_each_line(reader, start, |line| {
        // Tool outputs and reasoning dominate rollouts; only a few record
        // kinds carry anything we count.
        let wanted = contains(line, b"\"token_count\"")
            || contains(line, b"\"token_usage_record\"")
            || contains(line, b"\"turn_context\"")
            || contains(line, b"\"session_meta\"")
            || contains(line, b"\"user_message\"")
            || contains(line, b"_call\"");
        if !wanted {
            return;
        }
        let Ok(v) = serde_json::from_slice::<Value>(line) else { return };
        let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
        let ts = v.get("timestamp").and_then(Value::as_str).and_then(parse_iso_ms);
        if let Some(ms) = ts {
            e.touch(ms);
        }
        let p = v.get("payload");
        let pty = p.and_then(|p| p.get("type")).and_then(Value::as_str);
        let totals = match ty {
            "session_meta" => {
                if let Some(c) = p.and_then(|p| p.get("cwd")).and_then(Value::as_str) {
                    e.cwd = Some(c.to_string());
                }
                None
            }
            "turn_context" => {
                if let Some(m) = p.and_then(|p| p.get("model")).and_then(Value::as_str) {
                    e.codex_model = Some(m.to_string());
                }
                if e.cwd.is_none() {
                    e.cwd = p.and_then(|p| p.get("cwd")).and_then(Value::as_str).map(str::to_string);
                }
                None
            }
            "event_msg" if pty == Some("user_message") => {
                if let Some(ms) = ts {
                    prompt_seq += 1;
                    e.prompts.push((fnv(&format!("{}#{prompt_seq}", e.session)), ms));
                }
                None
            }
            "event_msg" if pty == Some("token_count") => p
                .and_then(|p| p.get("info"))
                .and_then(|i| i.get("total_token_usage"))
                .map(codex_tot),
            "token_usage_record" => p.and_then(|p| p.get("thread_token_usage")).map(codex_tot),
            "response_item" if matches!(pty, Some("function_call" | "custom_tool_call")) => {
                let name = p.and_then(|p| p.get("name")).and_then(Value::as_str).unwrap_or("(unnamed)");
                pending_tools.push(intern(&mut e.tools, name));
                None
            }
            _ => None,
        };
        let (Some(t), Some(ms)) = (totals, ts) else { return };
        let prev = e.codex_totals;
        // Totals only grow within a thread; a drop means a fresh counter.
        let d: [u64; 4] = if t[0] < prev[0] {
            t
        } else {
            [t[0] - prev[0], t[1].saturating_sub(prev[1]), t[2].saturating_sub(prev[2]), t[3].saturating_sub(prev[3])]
        };
        e.codex_totals = t;
        if d.iter().all(|x| *x == 0) {
            return;
        }
        let model = e.codex_model.clone().unwrap_or_else(|| "unknown".into());
        let mi = intern(&mut e.models, &model);
        // `input_tokens` includes the cached part.
        let fresh = d[0].saturating_sub(d[1]);
        e.msgs.push(Msg(0, ms, mi, [fresh, d[2], 0, 0, d[1], d[3]], -1.0, 0, std::mem::take(&mut pending_tools)));
    });

    e.size = src.size;
    e.mtime = src.mtime;
    e.offset = end;
    e
}

// ===================================================================
//  OpenCode (one SQLite database)
// ===================================================================

fn opencode_stamp() -> i64 {
    let Some(db) = opencode_db_path() else { return 0 };
    let m = |p: PathBuf| fs::metadata(p).map(|m| mtime_ms(&m) ^ (m.len() as i64)).unwrap_or(0);
    let wal = db.with_extension("db-wal");
    m(db) ^ m(wal).rotate_left(17)
}

fn parse_opencode() -> Vec<FileEntry> {
    let Some(conn) = open_opencode_db() else { return Vec::new() };
    let mut sessions: HashMap<String, FileEntry> = HashMap::new();
    if let Ok(mut st) = conn.prepare("select id, directory, title, parent_id from session") {
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        });
        if let Ok(rows) = rows {
            for (id, dir, title, parent) in rows.flatten() {
                sessions.insert(
                    id.clone(),
                    FileEntry {
                        harness: "opencode".into(),
                        session: parent.clone().unwrap_or(id),
                        sidechain: parent.is_some(),
                        cwd: dir,
                        title,
                        ..Default::default()
                    },
                );
            }
        }
    }
    // Tool calls, by message.
    let mut tools_by_msg: HashMap<String, Vec<String>> = HashMap::new();
    if let Ok(mut st) = conn.prepare(
        "select message_id, json_extract(data,'$.tool') from part \
         where json_extract(data,'$.type') = 'tool'",
    ) {
        if let Ok(rows) = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))) {
            for (mid, tool) in rows.flatten() {
                tools_by_msg.entry(mid).or_default().push(tool.unwrap_or_else(|| "(unnamed)".into()));
            }
        }
    }
    // json_extract keeps the (sometimes huge) message bodies inside SQLite.
    if let Ok(mut st) = conn.prepare(
        "select id, session_id, json_extract(data,'$.role'), json_extract(data,'$.modelID'), \
         json_extract(data,'$.providerID'), json_extract(data,'$.time.created'), \
         json_extract(data,'$.cost'), json_extract(data,'$.tokens.input'), \
         json_extract(data,'$.tokens.output'), json_extract(data,'$.tokens.reasoning'), \
         json_extract(data,'$.tokens.cache.write'), json_extract(data,'$.tokens.cache.read'), \
         json_extract(data,'$.path.cwd') from message",
    ) {
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<i64>>(5)?,
                r.get::<_, Option<f64>>(6)?,
                [7, 8, 9, 10, 11].map(|i| r.get::<_, Option<i64>>(i).ok().flatten().unwrap_or(0).max(0) as u64),
                r.get::<_, Option<String>>(12)?,
            ))
        });
        if let Ok(rows) = rows {
            for (mid, sid, role, model, provider, created, cost, t, cwd) in rows.flatten() {
                let e = sessions.entry(sid.clone()).or_insert_with(|| FileEntry {
                    harness: "opencode".into(),
                    session: sid.clone(),
                    ..Default::default()
                });
                let Some(ms) = created else { continue };
                e.touch(ms);
                if role.as_deref() == Some("user") {
                    e.prompts.push((fnv(&mid), ms));
                    continue;
                }
                if role.as_deref() != Some("assistant") {
                    continue;
                }
                if e.cwd.is_none() {
                    e.cwd = cwd;
                }
                let model = model.unwrap_or_else(|| "unknown".into());
                let label = match provider.as_deref() {
                    Some(p) if !p.is_empty() => format!("{p}/{model}"),
                    _ => model,
                };
                let mi = intern(&mut e.models, &label);
                let tools: Vec<u16> = tools_by_msg
                    .remove(&mid)
                    .unwrap_or_default()
                    .iter()
                    .map(|n| intern(&mut e.tools, n))
                    .collect();
                let [inp, out, reason, cw, cr] = t;
                e.msgs.push(Msg(
                    fnv(&mid),
                    ms,
                    mi,
                    [inp, out + reason, cw, 0, cr, reason],
                    cost.unwrap_or(-1.0),
                    0,
                    tools,
                ));
            }
        }
    }
    sessions.into_values().filter(|e| !e.msgs.is_empty() || !e.prompts.is_empty()).collect()
}

// ===================================================================
//  Projects
// ===================================================================

/// Groups a working directory under the project it belongs to: the nearest
/// enclosing git repository (a worktree counts as its main repository), or
/// the folder itself when it isn't in one. Scratch folders under %TEMP% are
/// one bucket.
struct Projects {
    by_cwd: HashMap<String, usize>,
    by_root: HashMap<String, usize>,
    list: Vec<ProjectOut>,
    temp: Option<String>,
    home: Option<String>,
}

impl Projects {
    fn new() -> Self {
        let norm = |p: PathBuf| p.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase();
        Projects {
            by_cwd: HashMap::new(),
            by_root: HashMap::new(),
            list: Vec::new(),
            temp: std::env::var("TEMP").ok().map(|t| norm(PathBuf::from(t))),
            home: home_dir().map(norm),
        }
    }

    fn add(&mut self, key: String, name: String, path: String) -> usize {
        if let Some(&i) = self.by_root.get(&key) {
            return i;
        }
        self.list.push(ProjectOut { name, path });
        self.by_root.insert(key, self.list.len() - 1);
        self.list.len() - 1
    }

    fn resolve(&mut self, cwd: Option<&str>) -> usize {
        let Some(cwd) = cwd.filter(|c| !c.is_empty()) else {
            return self.add("~unknown".into(), "Unknown folder".into(), String::new());
        };
        let clean = cwd.replace('/', "\\");
        let clean = clean.trim_end_matches('\\').to_string();
        let lower = clean.to_lowercase();
        if let Some(&i) = self.by_cwd.get(&lower) {
            return i;
        }
        let i = if self.temp.as_ref().is_some_and(|t| lower.starts_with(t.as_str())) {
            self.add("~temp".into(), "Temporary folders".into(), self.temp.clone().unwrap_or_default())
        } else {
            // Git roots don't move between scans; resolving them is most of
            // an aggregate pass's file-system work, so remember them.
            static ROOTS: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
            let roots = ROOTS.get_or_init(|| Mutex::new(HashMap::new()));
            let cached = roots.lock().ok().and_then(|m| m.get(&lower).cloned());
            let root = cached.unwrap_or_else(|| {
                let r = git_root(Path::new(&clean), self.home.as_deref()).unwrap_or_else(|| PathBuf::from(&clean));
                if let Ok(mut m) = roots.lock() {
                    m.insert(lower.clone(), r.clone());
                }
                r
            });
            let root_s = root.to_string_lossy().trim_end_matches('\\').to_string();
            let key = root_s.to_lowercase();
            let name = if self.home.as_deref() == Some(key.as_str()) {
                "Home".to_string()
            } else {
                root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| root_s.clone())
            };
            self.add(key, name, root_s)
        };
        self.by_cwd.insert(lower, i);
        i
    }
}

fn git_root(start: &Path, home: Option<&str>) -> Option<PathBuf> {
    let mut dir = Some(start);
    while let Some(d) = dir {
        let lower = d.to_string_lossy().to_lowercase();
        if home.is_some_and(|h| h == lower.trim_end_matches('\\')) {
            return None; // a repo at or above home would swallow everything
        }
        let git = d.join(".git");
        if let Ok(m) = fs::metadata(&git) {
            if m.is_dir() {
                return Some(d.to_path_buf());
            }
            // Worktree: `.git` is a file "gitdir: <main>\.git\worktrees\<name>".
            let mut s = String::new();
            if fs::File::open(&git).and_then(|mut f| f.read_to_string(&mut s)).is_ok() {
                if let Some(gd) = s.trim().strip_prefix("gitdir:") {
                    let gd = gd.trim().replace('/', "\\");
                    if let Some(i) = gd.to_lowercase().find("\\.git\\worktrees\\") {
                        return Some(PathBuf::from(&gd[..i]));
                    }
                }
            }
            return Some(d.to_path_buf());
        }
        dir = d.parent();
    }
    None
}

// ===================================================================
//  Output
// ===================================================================

#[derive(Serialize)]
pub struct ProjectOut {
    name: String,
    path: String,
}

#[derive(Serialize)]
pub struct ModelOut {
    name: String,
    harness: String,
    priced: bool,
}

/// Hourly buckets, column-wise: index i across every vector is one row.
/// `h` is hours since the Unix epoch (UTC); the UI maps it to local days.
#[derive(Serialize, Default)]
pub struct Rows {
    h: Vec<i64>,
    p: Vec<u32>,
    m: Vec<u32>,
    input: Vec<u64>,
    output: Vec<u64>,
    cache_write: Vec<u64>,
    cache_read: Vec<u64>,
    cost: Vec<f64>,
    msgs: Vec<u32>,
    tools: Vec<u32>,
}

#[derive(Serialize, Default)]
pub struct PromptRows {
    h: Vec<i64>,
    p: Vec<u32>,
    /// Harness index into `harnesses`.
    x: Vec<u32>,
    n: Vec<u32>,
}

#[derive(Serialize, Default)]
pub struct ToolRows {
    /// Day since epoch (UTC) — tool mix doesn't need hourly resolution.
    d: Vec<i64>,
    p: Vec<u32>,
    x: Vec<u32>,
    t: Vec<u32>,
    n: Vec<u32>,
}

#[derive(Serialize)]
pub struct SessionOut {
    harness: u32,
    project: u32,
    title: Option<String>,
    start: i64,
    end: i64,
    msgs: u32,
    prompts: u32,
    cost: f64,
    tokens: u64,
    /// Index into `models` of the model that did most of the work.
    model: u32,
}

#[derive(Serialize)]
pub struct StatsData {
    generated_at: i64,
    scan_ms: u64,
    files: usize,
    files_parsed: usize,
    harnesses: Vec<String>,
    projects: Vec<ProjectOut>,
    models: Vec<ModelOut>,
    tool_names: Vec<String>,
    rows: Rows,
    prompts: PromptRows,
    tools: ToolRows,
    sessions: Vec<SessionOut>,
}

fn cost_of(m: &Msg, price: Option<&ModelPrice>) -> f64 {
    if m.4 >= 0.0 {
        return m.4;
    }
    let Some(p) = price else { return 0.0 };
    let [inp, out, w5, w1h, cr, _] = m.3;
    let per = |t: u64, rate: f64| (t as f64) * rate / 1_000_000.0;
    per(inp, p.input)
        + per(out, p.output)
        + per(w5, p.input * p.cache_write_5m_mult)
        + per(w1h, p.input * p.cache_write_1h_mult)
        + per(cr, p.input * p.cache_read_mult)
}

fn aggregate(cache: &Cache) -> StatsData {
    let prices = load_pricing();
    let mut projects = Projects::new();
    let mut harnesses: Vec<String> = Vec::new();
    let mut models: Vec<ModelOut> = Vec::new();
    let mut model_idx: HashMap<(String, String), u32> = HashMap::new();
    let mut tool_names: Vec<String> = Vec::new();
    let mut tool_idx: HashMap<String, u32> = HashMap::new();

    let mut seen_msgs: HashSet<u64> = HashSet::new();
    let mut seen_prompts: HashSet<u64> = HashSet::new();

    #[derive(Default)]
    struct Acc {
        t: [u64; 4],
        cost: f64,
        msgs: u32,
        tools: u32,
    }
    let mut rows: HashMap<(i64, u32, u32), Acc> = HashMap::new();
    let mut prompt_rows: HashMap<(i64, u32, u32), u32> = HashMap::new();
    let mut tool_rows: HashMap<(i64, u32, u32, u32), u32> = HashMap::new();

    struct Sess {
        harness: u32,
        project: u32,
        title: Option<String>,
        start: i64,
        end: i64,
        msgs: u32,
        prompts: u32,
        cost: f64,
        tokens: u64,
        by_model: HashMap<u32, f64>,
    }
    let mut sessions: HashMap<(u32, String), Sess> = HashMap::new();

    // Main transcripts before sub-agent ones and older files first, so a
    // message copied into a resumed session is credited where it first ran.
    let mut files: Vec<&FileEntry> = cache.files.values().chain(cache.opencode.iter()).collect();
    files.sort_by_key(|e| (e.sidechain, e.first));

    for e in files {
        let x = intern_u32(&mut harnesses, &e.harness);
        let p = projects.resolve(e.cwd.as_deref()) as u32;
        // Per-file model table → global model index + resolved price.
        let local: Vec<(u32, Option<&ModelPrice>)> = e
            .models
            .iter()
            .map(|name| {
                let price = price_for(&prices, name, None);
                let key = (e.harness.clone(), name.clone());
                let idx = *model_idx.entry(key).or_insert_with(|| {
                    models.push(ModelOut {
                        name: name.clone(),
                        harness: e.harness.clone(),
                        priced: price.is_some() || e.harness == "opencode",
                    });
                    (models.len() - 1) as u32
                });
                (idx, price)
            })
            .collect();
        let local_tools: Vec<u32> = e
            .tools
            .iter()
            .map(|n| {
                *tool_idx.entry(n.clone()).or_insert_with(|| {
                    tool_names.push(n.clone());
                    (tool_names.len() - 1) as u32
                })
            })
            .collect();

        let sess = sessions.entry((x, e.session.clone())).or_insert_with(|| Sess {
            harness: x,
            project: p,
            title: None,
            start: i64::MAX,
            end: 0,
            msgs: 0,
            prompts: 0,
            cost: 0.0,
            tokens: 0,
            by_model: HashMap::new(),
        });
        if !e.sidechain {
            sess.project = p;
            if e.title.is_some() {
                sess.title = e.title.clone();
            }
        }

        for m in &e.msgs {
            if m.0 != 0 && !seen_msgs.insert(m.0) {
                continue;
            }
            let Some(&(mi, price)) = local.get(m.2 as usize) else { continue };
            let price = if m.5 & 1 == 1 {
                price_for(&prices, &e.models[m.2 as usize], Some("fast")).or(price)
            } else {
                price
            };
            let cost = cost_of(m, price);
            let [inp, out, w5, w1h, cr, _] = m.3;
            let hour = m.1.div_euclid(3_600_000);
            let a = rows.entry((hour, p, mi)).or_default();
            a.t[0] += inp;
            a.t[1] += out;
            a.t[2] += w5 + w1h;
            a.t[3] += cr;
            a.cost += cost;
            a.msgs += 1;
            a.tools += m.6.len() as u32;
            let day = m.1.div_euclid(86_400_000);
            for t in &m.6 {
                if let Some(&ti) = local_tools.get(*t as usize) {
                    *tool_rows.entry((day, p, x, ti)).or_default() += 1;
                }
            }
            sess.msgs += 1;
            sess.cost += cost;
            sess.tokens += inp + out + w5 + w1h + cr;
            *sess.by_model.entry(mi).or_default() += cost + 1e-9;
            sess.start = sess.start.min(m.1);
            sess.end = sess.end.max(m.1);
        }
        for (u, ms) in &e.prompts {
            if !seen_prompts.insert(*u) {
                continue;
            }
            *prompt_rows.entry((ms.div_euclid(3_600_000), p, x)).or_default() += 1;
            sess.prompts += 1;
            sess.start = sess.start.min(*ms);
            sess.end = sess.end.max(*ms);
        }
    }

    let mut out_rows = Rows::default();
    let mut keys: Vec<_> = rows.into_iter().collect();
    keys.sort_by_key(|(k, _)| *k);
    for ((h, p, m), a) in keys {
        out_rows.h.push(h);
        out_rows.p.push(p);
        out_rows.m.push(m);
        out_rows.input.push(a.t[0]);
        out_rows.output.push(a.t[1]);
        out_rows.cache_write.push(a.t[2]);
        out_rows.cache_read.push(a.t[3]);
        out_rows.cost.push((a.cost * 1e6).round() / 1e6);
        out_rows.msgs.push(a.msgs);
        out_rows.tools.push(a.tools);
    }
    let mut out_prompts = PromptRows::default();
    let mut pk: Vec<_> = prompt_rows.into_iter().collect();
    pk.sort_by_key(|(k, _)| *k);
    for ((h, p, x), n) in pk {
        out_prompts.h.push(h);
        out_prompts.p.push(p);
        out_prompts.x.push(x);
        out_prompts.n.push(n);
    }
    let mut out_tools = ToolRows::default();
    let mut tk: Vec<_> = tool_rows.into_iter().collect();
    tk.sort_by_key(|(k, _)| *k);
    for ((d, p, x, t), n) in tk {
        out_tools.d.push(d);
        out_tools.p.push(p);
        out_tools.x.push(x);
        out_tools.t.push(t);
        out_tools.n.push(n);
    }
    let mut out_sessions: Vec<SessionOut> = sessions
        .into_values()
        .filter(|s| s.msgs > 0 && s.end > 0)
        .map(|s| SessionOut {
            harness: s.harness,
            project: s.project,
            title: s.title,
            start: s.start,
            end: s.end,
            msgs: s.msgs,
            prompts: s.prompts,
            cost: (s.cost * 1e4).round() / 1e4,
            tokens: s.tokens,
            model: s
                .by_model
                .iter()
                .max_by(|a, b| a.1.total_cmp(b.1))
                .map(|(m, _)| *m)
                .unwrap_or(0),
        })
        .collect();
    out_sessions.sort_by_key(|s| s.start);

    StatsData {
        generated_at: now_ms(),
        scan_ms: 0,
        files: 0,
        files_parsed: 0,
        harnesses,
        projects: projects.list,
        models,
        tool_names,
        rows: out_rows,
        prompts: out_prompts,
        tools: out_tools,
        sessions: out_sessions,
    }
}

fn intern_u32(table: &mut Vec<String>, s: &str) -> u32 {
    intern(table, s) as u32
}

// ===================================================================
//  Scan
// ===================================================================

fn refresh(cache: &mut Cache) -> (usize, usize) {
    let mut sources = Vec::new();
    claude_sources(&mut sources);
    codex_sources(&mut sources);
    let total = sources.len();

    // Files that disappeared stay in the cache on purpose: Claude Code
    // deletes transcripts older than `cleanupPeriodDays` (30 by default), and
    // the cache is then the only record of that history.

    let todo: Vec<(Source, Option<FileEntry>)> = sources
        .into_iter()
        .filter_map(|s| match cache.files.get(&s.key) {
            Some(e) if e.size == s.size && e.mtime == s.mtime => None,
            _ => {
                let prev = cache.files.remove(&s.key);
                Some((s, prev))
            }
        })
        .collect();
    let parsed = todo.len();

    if !todo.is_empty() {
        // Largest first so one huge transcript doesn't run alone at the end.
        let mut todo = todo;
        todo.sort_by_key(|(s, _)| std::cmp::Reverse(s.size));
        let jobs: Vec<Mutex<Option<(Source, Option<FileEntry>)>>> =
            todo.into_iter().map(|j| Mutex::new(Some(j))).collect();
        let next = AtomicUsize::new(0);
        let results: Mutex<Vec<(String, FileEntry)>> = Mutex::new(Vec::with_capacity(jobs.len()));
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 12);
        std::thread::scope(|sc| {
            for _ in 0..threads {
                sc.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(slot) = jobs.get(i) else { break };
                    let Some((src, prev)) = slot.lock().ok().and_then(|mut s| s.take()) else { continue };
                    let entry = if src.harness == "codex" { parse_codex(&src, prev) } else { parse_claude(&src, prev) };
                    if let Ok(mut r) = results.lock() {
                        r.push((src.key, entry));
                    }
                });
            }
        });
        for (k, e) in results.into_inner().unwrap_or_default() {
            cache.files.insert(k, e);
        }
    }

    let stamp = opencode_stamp();
    let mut oc_changed = false;
    if stamp != cache.opencode_stamp {
        cache.opencode = parse_opencode();
        cache.opencode_stamp = stamp;
        oc_changed = true;
    }
    (total, parsed + oc_changed as usize)
}

fn run() -> Result<StatsData, String> {
    let t0 = Instant::now();
    let mut guard = state().lock().map_err(|_| "stats lock poisoned".to_string())?;
    let cache = guard.get_or_insert_with(load_cache);
    let (files, parsed) = refresh(cache);
    if parsed > 0 {
        save_cache(cache);
    }
    let mut data = aggregate(cache);
    data.files = files;
    data.files_parsed = parsed;
    data.scan_ms = t0.elapsed().as_millis() as u64;
    Ok(data)
}

/// Every message, prompt and session on this computer, bucketed by hour,
/// project and model. Unchanged transcripts are served from the cache.
#[tauri::command]
pub async fn usage_stats() -> Result<StatsData, String> {
    tauri::async_runtime::spawn_blocking(run)
        .await
        .map_err(|e| e.to_string())?
}

/// Builds the cache in the background shortly after launch, so opening the
/// Stats tab (or the Recap notification) doesn't pay for the first scan.
pub fn warm_up() {
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(25));
        if let Ok(mut g) = state().lock() {
            let cache = g.get_or_insert_with(load_cache);
            let (_, parsed) = refresh(cache);
            if parsed > 0 {
                save_cache(cache);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Scans this machine's real transcripts. `cargo test stats_scan -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn stats_scan() {
        let mut cache = Cache {
            version: CACHE_VERSION,
            ..Default::default()
        };
        let t = Instant::now();
        let (files, parsed) = refresh(&mut cache);
        let scan = t.elapsed();
        let t = Instant::now();
        let d = aggregate(&cache);
        let agg = t.elapsed();
        let cost: f64 = d.rows.cost.iter().sum();
        let msgs: u64 = d.rows.msgs.iter().map(|x| *x as u64).sum();
        let prompts: u64 = d.prompts.n.iter().map(|x| *x as u64).sum();
        let bytes = serde_json::to_vec(&d).unwrap();
        if let Ok(out) = std::env::var("STATS_DUMP") {
            fs::write(out, &bytes).unwrap();
        }
        let json = bytes.len();
        let cache_len = serde_json::to_vec(&cache).unwrap().len();
        println!(
            "files {files} parsed {parsed} scan {scan:?} agg {agg:?} rows {} msgs {msgs} prompts {prompts} cost ${cost:.2} sessions {} projects {} payload {}KB cache {}KB",
            d.rows.h.len(),
            d.sessions.len(),
            d.projects.len(),
            json / 1024,
            cache_len / 1024
        );
        let t = Instant::now();
        let (_, parsed2) = refresh(&mut cache);
        println!("rescan {:?} parsed {parsed2}", t.elapsed());
        for (i, p) in d.projects.iter().enumerate().take(15) {
            let c: f64 = d.rows.p.iter().zip(&d.rows.cost).filter(|(pp, _)| **pp == i as u32).map(|(_, c)| c).sum();
            println!("  {} {} ${c:.2}", p.name, p.path);
        }
    }
}
