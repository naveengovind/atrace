// src/adapters/claude.ts
import { existsSync, readdirSync, readFileSync, statSync as statSync2 } from "node:fs";
import { join } from "node:path";
import { homedir as homedir2 } from "node:os";

// src/core/format.ts
import { homedir } from "node:os";
var HOME = homedir();
function fmtDur(sec) {
  if (sec == null || !Number.isFinite(sec))
    return "…";
  if (sec < 0)
    sec = 0;
  if (sec < 1)
    return `${Math.round(sec * 1000)}ms`;
  if (sec < 60)
    return `${sec.toFixed(1)}s`;
  if (sec < 3600)
    return `${Math.floor(sec / 60)}m${String(Math.floor(sec % 60)).padStart(2, "0")}s`;
  return `${Math.floor(sec / 3600)}h${String(Math.floor(sec % 3600 / 60)).padStart(2, "0")}m`;
}
function humanTokens(n) {
  if (n >= 1e6)
    return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1000)
    return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
function oneLine(s, n = 80) {
  s = (s ?? "").replace(/\s+/g, " ").trim();
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}
function tildify(p) {
  if (!p)
    return "";
  return p.startsWith(HOME) ? "~" + p.slice(HOME.length) : p;
}
var MAX_TEXT = 1e5;
function clip(s, n = MAX_TEXT) {
  return s.length <= n ? s : s.slice(0, n) + `
… [${(s.length - n).toLocaleString()} more chars]`;
}
function parseTs(v) {
  if (v == null || v === "")
    return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0)
      return null;
    if (v > 100000000000000000)
      return v / 1e9;
    if (v > 100000000000000)
      return v / 1e6;
    if (v > 100000000000)
      return v / 1000;
    return v;
  }
  if (typeof v === "string") {
    if (/^\d+(\.\d+)?$/.test(v))
      return parseTs(Number(v));
    const iso = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.test(v) && !/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v.replace(" ", "T") + "Z" : v;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t / 1000 : null;
  }
  return null;
}
function contentText(c) {
  if (c == null)
    return "";
  if (typeof c === "string")
    return c;
  if (typeof c === "number" || typeof c === "boolean")
    return String(c);
  if (!Array.isArray(c))
    c = [c];
  const parts = [];
  for (const b of c) {
    if (b == null)
      continue;
    if (typeof b === "string")
      parts.push(b);
    else if (typeof b === "object") {
      const t = b.type;
      if (t === "text" || t === "input_text" || t === "output_text")
        parts.push(b.text ?? "");
      else if (t === "image" || t === "input_image" || t === "image_url")
        parts.push("[image]");
      else if (b.encrypted_content || typeof t === "string" && t.endsWith("redacted_result"))
        parts.push("[redacted]");
      else if ("content" in b)
        parts.push(contentText(b.content));
      else if ("text" in b)
        parts.push(String(b.text));
      else if ("output" in b)
        parts.push(contentText(b.output));
      else
        parts.push(JSON.stringify(b).slice(0, 2000));
    }
  }
  return parts.filter(Boolean).join(`
`);
}
var TAG_RE = /<(system-reminder|local-command-caveat|environment_context|user_instructions|permissions instructions|codex_internal_context)[^>]*>[\s\S]*?<\/\1>/g;
function promptLabel(text, n = 90) {
  const cmd = text.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (cmd) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
    return oneLine(`${cmd[1].trim()} ${args ? args[1].trim() : ""}`, n);
  }
  const sum = text.match(/<summary>([\s\S]*?)<\/summary>/);
  if (sum && text.includes("<task-notification>"))
    return oneLine(sum[1], n);
  const PASTE = /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g;
  const noTags = text.replace(TAG_RE, "");
  const pasted = PASTE.test(noTags);
  const own = noTags.replace(PASTE, " ").trim();
  if (pasted)
    return own ? oneLine(`${oneLine(own, n)} (with pasted text)`, n + 20) : "(pasted text)";
  return own ? oneLine(own, n) : "(injected context)";
}
function toolCategory(name) {
  const n = name.toLowerCase().replace(/^mcp__\w+?__/, "");
  if (/todo|^plan$|update_plan|plan_?mode/.test(n))
    return "plan";
  if (/(^|_)(bash|shell|exec|run_terminal|terminal|command|run_shell|local_shell|execute)/.test(n))
    return "shell";
  if (/(read|view|open_file|cat|get_file)/.test(n) && !/thread|ready/.test(n))
    return "read";
  if (/(edit|write|patch|replace|str_replace|create_file|apply|multiedit|search_replace)/.test(n))
    return "edit";
  if (/(grep|glob|search|find|list_dir|ls|codebase)/.test(n))
    return "search";
  if (/(fetch|web|browse|url)/.test(n))
    return "web";
  if (/(task|agent|subagent|delegate|spawn)/.test(n))
    return "agent";
  if (/todo|plan/.test(n))
    return "plan";
  return "other";
}
function pick(inp, keys) {
  for (const k of keys) {
    const v = inp?.[k];
    if (typeof v === "string" && v)
      return v;
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string"))
      return v.join(" ");
  }
  return;
}
function patchFiles(text) {
  const files = [...text.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)].map((m) => tildify(m[1].trim()));
  return files.length ? files[0] + (files.length > 1 ? ` +${files.length - 1} more` : "") : undefined;
}
function toolLabel(name, input) {
  const patchText = typeof input === "string" ? input : typeof input?.input === "string" ? input.input : typeof input?.patch === "string" ? input.patch : "";
  if (patchText.includes("*** Begin Patch")) {
    const f = patchFiles(patchText);
    if (f)
      return `${name} · ${f}`;
  }
  let inp = input;
  if (typeof inp === "string") {
    try {
      inp = JSON.parse(inp);
    } catch {
      return inp ? `${name} · ${oneLine(inp, 70)}` : name;
    }
  }
  if (!inp || typeof inp !== "object")
    return name;
  const cat = toolCategory(name);
  let p;
  if (cat === "shell")
    p = pick(inp, ["description", "command", "cmd", "CommandLine", "script"]);
  else if (cat === "read" || cat === "edit")
    p = pick(inp, ["file_path", "filePath", "path", "target_file", "TargetFile", "AbsolutePath", "notebook_path", "file"]);
  else if (cat === "agent") {
    const st = pick(inp, ["subagent_type", "agent", "agent_type"]);
    const d = pick(inp, ["description", "prompt", "task", "message"]);
    p = (st ? `[${st}] ` : "") + (d ?? "");
  } else if (cat === "search")
    p = pick(inp, ["pattern", "query", "Query", "regex", "glob", "path", "directory"]);
  else if (cat === "web")
    p = pick(inp, ["url", "Url", "query"]);
  if (!p) {
    for (const v of Object.values(inp)) {
      if (typeof v === "string" && v) {
        p = v;
        break;
      }
    }
  }
  return p ? `${name} · ${oneLine(tildify(p), 70)}` : name;
}
var DATA_URL = /^data:(image\/[\w.+-]+);base64,(.+)$/s;
function extractImages(c, cap = 6) {
  const out = [];
  const visit = (v, depth) => {
    if (out.length >= cap || v == null || depth > 5)
      return;
    if (typeof v === "string") {
      const m = v.length > 100 && v.startsWith("data:image/") ? v.match(DATA_URL) : null;
      if (m)
        out.push({ mime: m[1], b64: m[2] });
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v)
        visit(x, depth + 1);
      return;
    }
    if (typeof v !== "object")
      return;
    const t = v.type;
    if (t === "image" && v.source?.data)
      out.push({ mime: v.source.media_type ?? "image/png", b64: v.source.data });
    else if ((t === "image" || t === "input_image") && typeof (v.data ?? v.image ?? v.image_url) === "string") {
      const raw = v.data ?? v.image ?? v.image_url;
      const m = raw.match(DATA_URL);
      if (m)
        out.push({ mime: m[1], b64: m[2] });
      else if (raw.length > 100 && !raw.startsWith("http"))
        out.push({ mime: v.mimeType ?? v.mime_type ?? v.media_type ?? "image/png", b64: raw });
    } else if ((t === "file" || v.mime) && typeof v.url === "string" && v.url.startsWith("data:image/")) {
      const m = v.url.match(DATA_URL);
      if (m)
        out.push({ mime: m[1], b64: m[2] });
    } else
      for (const k of ["content", "files", "source", "output", "result"])
        if (k in v)
          visit(v[k], depth + 1);
  };
  visit(c, 0);
  return out;
}

// src/core/span.ts
var emptyUsage = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });

class Span {
  id;
  kind;
  name;
  start;
  end;
  parent = null;
  children = [];
  attrs = {};
  error = false;
  open = false;
  constructor(id, kind, name, start, end = null) {
    this.id = id;
    this.kind = kind;
    this.name = name;
    this.start = start;
    this.end = end;
  }
  add(child) {
    if (child.parent) {
      const i = child.parent.children.indexOf(child);
      if (i >= 0)
        child.parent.children.splice(i, 1);
    }
    child.parent = this;
    this.children.push(child);
    return child;
  }
  *walk() {
    yield this;
    for (const c of this.children)
      yield* c.walk();
  }
  *ancestors() {
    let p = this.parent;
    while (p) {
      yield p;
      p = p.parent;
    }
  }
  subtreeEnd() {
    let e = this.end ?? this.start;
    for (const c of this.children) {
      const ce = c.subtreeEnd();
      if (ce != null && (e == null || ce > e))
        e = ce;
    }
    return e;
  }
  subtreeStart() {
    let s = this.start;
    for (const c of this.children) {
      const cs = c.subtreeStart();
      if (cs != null && (s == null || cs < s))
        s = cs;
    }
    return s;
  }
  get duration() {
    if (this.start == null || this.end == null)
      return null;
    return Math.max(0, this.end - this.start);
  }
  turn() {
    if (this.kind === "turn")
      return this;
    for (const a of this.ancestors())
      if (a.kind === "turn")
        return a;
    return null;
  }
}
function spanDuration(sp, now) {
  if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const s = sp.subtreeStart();
    let e = sp.subtreeEnd();
    if (s == null || e == null)
      return null;
    if (now != null && anyOpen(sp))
      e = Math.max(e, now);
    return e - s;
  }
  if (sp.open && sp.start != null)
    return now != null ? now - sp.start : null;
  return sp.duration;
}
function anyOpen(sp) {
  for (const x of sp.walk())
    if (x.open)
      return true;
  return false;
}
function aggregate(root) {
  const a = {
    llm: 0,
    tool: 0,
    agent: 0,
    errors: 0,
    llmTime: 0,
    toolTime: 0,
    tokens: emptyUsage(),
    models: new Map,
    byTool: new Map
  };
  for (const sp of root.walk()) {
    if (sp.error)
      a.errors++;
    if (sp.kind === "llm") {
      a.llm++;
      a.llmTime += sp.duration ?? 0;
      const m = sp.attrs.model ?? "?";
      a.models.set(m, (a.models.get(m) ?? 0) + 1);
      const u = sp.attrs.usage;
      if (u)
        for (const k of Object.keys(a.tokens))
          a.tokens[k] += u[k] ?? 0;
    } else if (sp.kind === "tool") {
      a.tool++;
      const d = sp.duration ?? 0;
      a.toolTime += d;
      const name = sp.attrs.tool ?? "?";
      let t = a.byTool.get(name);
      if (!t)
        a.byTool.set(name, t = { n: 0, err: 0, total: 0, max: 0, durs: [] });
      t.n++;
      t.err += sp.error ? 1 : 0;
      t.total += d;
      t.max = Math.max(t.max, d);
      t.durs.push(d);
    } else if (sp.kind === "agent")
      a.agent++;
  }
  return a;
}

// src/core/builder.ts
var TURN_GRACE_S = 300;

class TraceBuilder {
  flat;
  root;
  cur = null;
  curClosed = false;
  llms = new Map;
  tools = new Map;
  lastTs = null;
  firstTs = null;
  turnCount = 0;
  seq = 0;
  constructor(id, name, flat = false) {
    this.flat = flat;
    this.root = new Span(id, flat ? "agent" : "session", name, null);
    if (flat)
      this.cur = this.root;
  }
  nextId(prefix) {
    return `${this.root.id}:${prefix}:${++this.seq}`;
  }
  used = new Set;
  uniq(id) {
    let out = id;
    for (let k = 2;this.used.has(out); k++)
      out = `${id}#${k}`;
    this.used.add(out);
    return out;
  }
  touch(ts) {
    if (ts == null)
      return;
    if (this.firstTs == null) {
      this.firstTs = ts;
      if (this.root.start == null)
        this.root.start = ts;
    }
    this.lastTs = this.lastTs == null ? ts : Math.max(this.lastTs, ts);
    if (this.root.end == null || ts > this.root.end)
      this.root.end = ts;
  }
  container(ts) {
    if (this.flat)
      return this.root;
    if (!this.cur)
      this.newTurn(ts, "(continued)", { meta: true });
    else if (this.curClosed || this.idle()) {
      const end = this.cur.subtreeEnd();
      if (ts != null && end != null && ts - end > TURN_GRACE_S)
        this.newTurn(ts, "(resumed without a new prompt)", { meta: true, origin: "resume" });
    }
    return this.cur;
  }
  openContainer(ts) {
    if (this.flat)
      return this.root;
    if (!this.cur)
      return this.root;
    const end = this.cur.subtreeEnd();
    const stale = ts != null && end != null && ts - end > TURN_GRACE_S;
    if (!this.curClosed && !(stale && this.idle()))
      return this.cur;
    return stale ? this.root : this.cur;
  }
  newTurn(ts, text, o) {
    const n = ++this.turnCount;
    const t = new Span(this.uniq(o.id ?? `turn:${n}`), "turn", "", ts, ts);
    t.attrs = { index: n, prompt: clip(text), origin: o.origin ?? null, meta: !!o.meta };
    if (o.images?.length)
      t.attrs.images = o.images;
    labelTurn(t);
    this.root.add(t);
    this.cur = t;
    this.curClosed = false;
    return t;
  }
  stale(ts) {
    if (!this.cur || ts == null)
      return false;
    const end = this.cur.subtreeEnd();
    if (end == null || ts - end <= TURN_GRACE_S)
      return false;
    for (const x of this.cur.walk())
      if (x.open)
        return false;
    return true;
  }
  idle() {
    const t = this.cur;
    if (!t)
      return true;
    for (let i = t.children.length - 1;i >= 0; i--) {
      const c = t.children[i];
      if (c.kind === "tool" && c.open)
        return false;
      if (c.kind === "llm")
        return !c.attrs.calls?.length;
    }
    return false;
  }
  prompt(ts, text, o = {}) {
    this.touch(ts);
    if (this.flat) {
      if (this.root.attrs.prompt == null)
        this.root.attrs.prompt = clip(text);
      else
        this.note(ts, "message", text);
      return;
    }
    const interrupt = text.startsWith("[Request interrupted");
    if (!interrupt && (o.forceNewTurn || !this.cur || this.curClosed || this.idle() || this.stale(ts))) {
      this.newTurn(ts, text, o);
      return;
    }
    if (!this.cur) {
      this.newTurn(ts, text, { ...o, meta: true });
      return;
    }
    if (this.cur.attrs.meta && !o.meta && !this.cur.children.some((c) => c.kind === "llm")) {
      Object.assign(this.cur.attrs, { prompt: clip(text), origin: o.origin ?? null, meta: false });
      if (o.images?.length)
        this.cur.attrs.images = o.images;
      labelTurn(this.cur);
      if (ts != null && this.cur.start != null && ts > this.cur.start && !this.cur.children.length) {
        this.cur.start = ts;
        this.cur.end = Math.max(this.cur.end ?? ts, ts);
      }
      return;
    }
    const label = interrupt ? "interrupt" : o.meta ? "injected" : o.origin ?? "message";
    this.note(ts, label, text, { id: o.id, images: o.images });
    if (interrupt)
      this.interrupt(ts);
  }
  interrupt(ts) {
    if (!this.cur)
      return;
    this.curClosed = true;
    this.cur.attrs.interrupted = true;
    for (const c of this.cur.walk()) {
      if (c.open && (c.kind === "tool" || c.kind === "llm")) {
        c.open = false;
        c.error = true;
        c.end = ts ?? c.start;
      }
    }
  }
  turnEnd(ts, durationMs) {
    this.touch(ts);
    if (this.flat || !this.cur)
      return;
    if (ts != null)
      this.cur.end = Math.max(this.cur.end ?? ts, ts);
    if (durationMs != null)
      this.cur.attrs.reportedDurationMs = durationMs;
    this.curClosed = true;
  }
  llm(id, ts, u = {}) {
    let sp = this.llms.get(id);
    if (!sp) {
      let start = u.start ?? this.lastTs ?? ts;
      if (ts != null && start != null && start > ts)
        start = ts;
      sp = new Span(id, "llm", u.model ?? "model", start, ts ?? start);
      sp.attrs = { model: u.model ?? "model", calls: [], timing: u.start != null ? "exact" : "inferred" };
      this.container(ts).add(sp);
      this.llms.set(id, sp);
    }
    this.touch(ts);
    if (ts != null && (sp.end == null || ts > sp.end))
      sp.end = ts;
    if (u.start != null && (sp.start == null || u.start < sp.start || sp.attrs.timing !== "exact")) {
      sp.start = u.start;
      sp.attrs.timing = "exact";
    }
    if (u.model)
      sp.name = sp.attrs.model = u.model;
    if (u.text)
      (sp.attrs.text ??= []).push(u.text);
    if (u.thinking)
      (sp.attrs.thinking ??= []).push(u.thinking);
    if (u.usage)
      sp.attrs.usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, ...u.usage };
    if (u.stopReason)
      sp.attrs.stopReason = u.stopReason;
    if (u.error) {
      sp.error = true;
      sp.attrs.error = typeof u.error === "string" ? u.error : "error";
    }
    if (u.attrs)
      Object.assign(sp.attrs, u.attrs);
    return sp;
  }
  toolCall(id, ts, name, input, o = {}) {
    const existing = this.tools.get(id);
    if (existing)
      return existing;
    const start = o.start ?? ts;
    this.touch(ts);
    const sp = new Span(id, o.server ? "server" : "tool", o.label ?? toolLabel(name, input), start);
    sp.open = true;
    sp.attrs = { tool: name, input, llm: o.llmId, ...o.attrs };
    const llm = o.llmId ? this.llms.get(o.llmId) : undefined;
    if (llm && !o.server)
      llm.attrs.calls.push(name);
    if (o.server && llm)
      llm.add(sp);
    else
      this.container(ts).add(sp);
    this.tools.set(id, sp);
    return sp;
  }
  toolResult(id, ts, o = {}) {
    const sp = this.tools.get(id);
    this.touch(ts);
    if (!sp)
      return;
    if (o.start != null)
      sp.start = o.start;
    let end = ts;
    if (o.durationMs != null && sp.start != null)
      end = sp.start + o.durationMs / 1000;
    sp.end = end ?? sp.end ?? sp.start;
    sp.open = false;
    if (o.output != null)
      sp.attrs.output = clip(o.output);
    if (o.images?.length)
      sp.attrs.images = o.images;
    if (o.error) {
      sp.error = true;
      if (typeof o.error === "string")
        sp.attrs.error = o.error.slice(0, 2000);
    }
    if (o.meta)
      sp.attrs.resultMeta = { ...sp.attrs.resultMeta ?? {}, ...o.meta };
    return sp;
  }
  hook(ts, name, durationMs, o = {}) {
    if (ts == null)
      return;
    this.touch(ts);
    const sp = new Span(this.uniq(o.id ?? this.nextId("hook")), "hook", `hook · ${name}`, ts - durationMs / 1000, ts);
    sp.attrs = o.attrs ?? {};
    sp.error = !!o.error;
    const parent = o.toolId && this.tools.get(o.toolId) || this.openContainer(ts);
    parent.add(sp);
  }
  note(ts, label, text, o = {}) {
    this.touch(ts);
    const sp = new Span(this.uniq(o.id ?? this.nextId("ev")), "event", `${label} · ${promptLabel(text, 70)}`, ts, ts);
    sp.attrs = { text: clip(text) };
    if (o.images?.length)
      sp.attrs.images = o.images;
    sp.error = !!o.error;
    (o.root ? this.root : this.openContainer(ts)).add(sp);
  }
  span(kind, name, start, end, attrs = {}) {
    this.touch(end ?? start);
    const sp = new Span(this.nextId(kind), kind, name, start, end);
    sp.attrs = attrs;
    this.container(start).add(sp);
    return sp;
  }
}
function labelTurn(t) {
  const o = t.attrs.origin;
  const tag = o == null || o === "human" || o === "user" ? "" : `[${o}] `;
  t.name = `Turn ${t.attrs.index} · ${tag}${promptLabel(t.attrs.prompt ?? "")}`;
}
function linkChild(host, child, name) {
  if (name)
    child.name = name;
  if (child.parent !== host)
    host.add(child);
  host.children.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
}

// src/core/session.ts
import { closeSync, openSync, readSync, statSync } from "node:fs";

class JsonlTail {
  path;
  offset = 0;
  partial = Buffer.alloc(0);
  constructor(path) {
    this.path = path;
  }
  read() {
    let size;
    try {
      size = statSync(this.path).size;
    } catch {
      return [];
    }
    if (size < this.offset) {
      this.offset = 0;
      this.partial = Buffer.alloc(0);
    }
    if (size === this.offset)
      return [];
    const fd = openSync(this.path, "r");
    let chunk;
    try {
      const len = size - this.offset;
      chunk = Buffer.allocUnsafe(len);
      let got = 0;
      while (got < len) {
        const n = readSync(fd, chunk, got, len - got, this.offset + got);
        if (n <= 0)
          break;
        got += n;
      }
      chunk = chunk.subarray(0, got);
      this.offset += got;
    } finally {
      closeSync(fd);
    }
    const data = this.partial.length ? Buffer.concat([this.partial, chunk]) : chunk;
    const lines = [];
    let start = 0;
    for (let i = data.indexOf(10);i !== -1; i = data.indexOf(10, start)) {
      lines.push(data.toString("utf8", start, i));
      start = i + 1;
    }
    this.partial = Buffer.from(data.subarray(start));
    return lines;
  }
}
function mtimeOf(path) {
  try {
    return statSync(path).mtimeMs / 1000;
  } catch {
    return 0;
  }
}
function safeJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return;
  }
}
function peekFile(path, bytes = 96 * 1024) {
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  try {
    const hb = Buffer.allocUnsafe(Math.min(bytes, size));
    readSync(fd, hb, 0, hb.length, 0);
    let tail = "";
    if (size > bytes) {
      const start = Math.max(bytes, size - bytes);
      const tb = Buffer.allocUnsafe(size - start);
      readSync(fd, tb, 0, tb.length, start);
      tail = tb.toString("utf8");
    }
    return { head: hb.toString("utf8"), tail, size };
  } finally {
    closeSync(fd);
  }
}

// src/adapters/claude.ts
var SKIP = ['{"type":"api-request-blob"', '{"type":"api-request-shape"', '{"type":"file-history'];
function claudeRoot() {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir2(), ".claude"), "projects");
}
function claudeUsage(u) {
  if (!u)
    return;
  return {
    input: u.input_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    reasoning: u.output_tokens_details?.thinking_tokens ?? 0
  };
}

class ClaudeTranscript {
  path;
  b;
  tail;
  apiReq = new Map;
  title = null;
  customTitle = null;
  meta = {};
  forkReplay = false;
  constructor(path, flat) {
    this.path = path;
    const stem = path.split("/").pop().replace(/\.jsonl$/, "");
    this.b = new TraceBuilder(`${flat ? "agent" : "session"}:${stem}`, stem, flat);
    this.tail = new JsonlTail(path);
  }
  poll() {
    const lines = this.tail.read();
    for (const line of lines) {
      if (!line || SKIP.some((p) => line.startsWith(p)))
        continue;
      const d = safeJson(line);
      if (d && typeof d === "object")
        this.handle(d);
    }
    return lines.length > 0;
  }
  handle(d) {
    const typ = d.type;
    if (typ === "fork-context-ref") {
      this.forkReplay = true;
      this.b.root.attrs.fork = true;
      return;
    }
    if (this.forkReplay) {
      if (typ === "assistant")
        return;
      if (typ === "user") {
        const c = d.message?.content;
        if (Array.isArray(c) && c.some((x) => x?.type === "tool_result"))
          return;
        this.forkReplay = false;
      }
    }
    const ts = parseTs(d.timestamp);
    if (!this.meta.cwd && d.cwd)
      this.meta = { cwd: d.cwd, branch: d.gitBranch, version: d.version, entrypoint: d.entrypoint };
    const b = this.b;
    switch (typ) {
      case "assistant":
        return this.assistant(d, ts);
      case "user":
        return this.user(d, ts);
      case "api-request":
        this.apiReq.set(d.id, [ts, d.querySource ?? null]);
        return;
      case "system":
        return this.system(d, ts);
      case "attachment": {
        const a = d.attachment ?? {};
        if (String(a.type ?? "").startsWith("hook") && a.durationMs != null)
          b.hook(ts, a.hookName ?? a.hookEvent ?? "hook", a.durationMs, {
            id: d.uuid,
            toolId: a.toolUseID,
            attrs: { hook: a },
            error: String(a.type).includes("error") || a.exitCode != null && a.exitCode !== 0
          });
        b.touch(ts);
        return;
      }
      case "ai-title":
        this.title = d.aiTitle ?? this.title;
        return;
      case "custom-title":
        this.customTitle = d.customTitle ?? this.customTitle;
        return;
      case "summary":
        this.title ??= d.summary;
        return;
      default:
        b.touch(ts);
    }
  }
  assistant(d, ts) {
    const msg = d.message ?? {};
    const id = msg.id ?? d.uuid ?? this.b.nextId("msg");
    const req = d.requestRef ? this.apiReq.get(d.requestRef) : undefined;
    const content = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content ?? [];
    const sp = this.b.llm(id, ts, {
      start: req?.[0] ?? (msg.model === "<synthetic>" ? ts ?? undefined : undefined),
      model: msg.model,
      usage: claudeUsage(msg.usage),
      stopReason: msg.stop_reason ?? undefined,
      error: d.isApiErrorMessage || d.error ? d.error ?? "API error" : undefined,
      attrs: {
        requestId: d.requestId,
        ...req?.[1] ? { querySource: req[1] } : {},
        ...d.effort ? { effort: d.effort } : {},
        ...d.advisorModel ? { advisor: d.advisorModel } : {}
      }
    });
    if (d.thinkingDurationMs)
      sp.attrs.thinkingMs = (sp.attrs.thinkingMs ?? 0) + d.thinkingDurationMs;
    for (const blk of content) {
      if (!blk || typeof blk !== "object")
        continue;
      const t = blk.type;
      if (t === "thinking")
        this.b.llm(id, ts, { thinking: blk.thinking || "" });
      else if (t === "redacted_thinking")
        this.b.llm(id, ts, { thinking: "[redacted thinking]" });
      else if (t === "text")
        this.b.llm(id, ts, { text: blk.text || "" });
      else if (t === "tool_use")
        this.b.toolCall(blk.id ?? this.b.nextId("tool"), ts, blk.name ?? "tool", blk.input, { llmId: id });
      else if (t === "server_tool_use")
        this.b.toolCall(blk.id ?? this.b.nextId("srv"), ts, blk.name ?? "server_tool", blk.input, { llmId: id, server: true });
      else if (typeof t === "string" && t.endsWith("_tool_result"))
        this.b.toolResult(blk.tool_use_id, ts, { output: contentText(blk.content) });
    }
  }
  user(d, ts) {
    const content = d.message?.content;
    const results = Array.isArray(content) ? content.filter((x) => x?.type === "tool_result") : [];
    if (results.length) {
      const tur = d.toolUseResult;
      for (const r of results) {
        const meta = {};
        if (tur && typeof tur === "object" && !Array.isArray(tur) && results.length === 1) {
          for (const [k, v] of Object.entries(tur))
            if (typeof v === "number" || typeof v === "boolean" || typeof v === "string" && v.length < 300)
              meta[k] = v;
        }
        const sp = this.b.toolResult(r.tool_use_id, ts, {
          output: contentText(r.content),
          error: r.is_error ? typeof tur === "string" ? tur : true : false,
          meta,
          images: extractImages(r.content)
        });
        if (sp && meta.agentId)
          sp.attrs.agentId = meta.agentId;
        if (sp && results.length === 1 && Array.isArray(tur?.structuredPatch) && tur.structuredPatch.length)
          sp.attrs.patch = tur.structuredPatch.slice(0, 50);
      }
      return;
    }
    this.b.prompt(ts, contentText(content), { id: d.uuid, origin: d.origin?.kind ?? null, meta: !!d.isMeta, images: extractImages(content) });
  }
  system(d, ts) {
    const st = d.subtype;
    if (st === "turn_duration")
      this.b.turnEnd(ts, d.durationMs);
    else if (st === "stop_hook_summary") {
      const infos = d.hookInfos ?? [];
      if (infos.length && ts != null) {
        const dur = Math.max(0, ...infos.map((i) => i.durationMs ?? 0));
        this.b.hook(ts, `Stop ×${infos.length}`, dur, { id: d.uuid, error: !!d.hookErrors?.length, attrs: { hooks: infos } });
      }
    } else if (["compact_boundary", "api_error", "local_command", "informational", "error"].includes(st)) {
      const text = contentText(d.content) || st;
      this.b.note(ts, st, text, { id: d.uuid, error: st === "api_error" || st === "error" || d.level === "error" });
    } else
      this.b.touch(ts);
  }
}

class ClaudeSession {
  ref;
  main;
  subs = new Map;
  subMeta = new Map;
  subDir;
  orphans = null;
  constructor(ref) {
    this.ref = ref;
    this.main = new ClaudeTranscript(ref.loc, false);
    this.subDir = join(ref.loc.replace(/\.jsonl$/, ""), "subagents");
  }
  get root() {
    return this.main.b.root;
  }
  poll() {
    let changed = this.main.poll();
    if (existsSync(this.subDir)) {
      for (const f of readdirSync(this.subDir).sort()) {
        if (!f.startsWith("agent-") || !f.endsWith(".jsonl"))
          continue;
        const p = join(this.subDir, f);
        let t = this.subs.get(p);
        if (!t)
          this.subs.set(p, t = new ClaudeTranscript(p, true));
        if (!this.subMeta.get(p)?.finished) {
          try {
            this.subMeta.set(p, JSON.parse(readFileSync(p.replace(/\.jsonl$/, ".meta.json"), "utf8")));
          } catch {
            if (!this.subMeta.has(p))
              this.subMeta.set(p, {});
          }
        }
        changed = t.poll() || changed;
      }
    }
    if (changed)
      this.link();
    return changed;
  }
  link() {
    const tools = new Map;
    const byAgent = new Map;
    for (const t of [this.main, ...this.subs.values()]) {
      for (const [k, v] of t.b.tools) {
        if (!tools.has(k))
          tools.set(k, v);
        if (v.attrs.agentId)
          byAgent.set(v.attrs.agentId, v);
      }
    }
    for (const [p, t] of this.subs) {
      const m = this.subMeta.get(p) ?? {};
      const agentId = p.split("/").pop().replace(/^agent-|\.jsonl$/g, "");
      const r = t.b.root;
      r.start = t.b.firstTs;
      r.end = t.b.lastTs;
      const desc = m.description || oneLine(r.attrs.prompt ?? "", 60);
      r.attrs.agentId = agentId;
      r.attrs.agentMeta = m;
      const host = tools.get(m.toolUseId) ?? byAgent.get(agentId) ?? this.orphanBucket();
      linkChild(host, r, `${m.agentType ?? "agent"}${desc ? " · " + desc : ""}`);
    }
    if (this.orphans && !this.orphans.children.length) {
      this.root.children.splice(this.root.children.indexOf(this.orphans), 1);
      this.orphans.parent = null;
      this.orphans = null;
    }
  }
  orphanBucket() {
    if (!this.orphans) {
      this.orphans = new Span("orphans", "turn", "Unlinked subagents", null);
      this.orphans.attrs = { index: 0, prompt: "Subagent transcripts whose parent tool call was not found" };
      this.root.add(this.orphans);
    }
    return this.orphans;
  }
  meta() {
    const m = this.main.meta;
    return {
      title: this.main.customTitle ?? this.main.title ?? this.ref.title,
      cwd: m.cwd,
      branch: m.branch,
      version: m.version ? `Claude Code ${m.version}` : undefined
    };
  }
  lastWrite() {
    let t = mtimeOf(this.ref.loc);
    for (const p of this.subs.keys())
      t = Math.max(t, mtimeOf(p));
    return t;
  }
}
function peekTitle(path) {
  let ai = null, custom = null, first = "", cwd = "";
  try {
    const { head, tail } = peekFile(path);
    for (const line of (head + `
` + tail).split(`
`)) {
      if (!line.startsWith("{") || line.startsWith('{"type":"api-request'))
        continue;
      const d = safeJson(line);
      if (!d)
        continue;
      if (d.type === "ai-title")
        ai = d.aiTitle ?? ai;
      else if (d.type === "custom-title")
        custom = d.customTitle ?? custom;
      else if (d.type === "summary")
        ai ??= d.summary;
      if (!cwd && d.cwd)
        cwd = d.cwd;
      if (!first && d.type === "user" && !d.isMeta) {
        const c = d.message?.content;
        if (typeof c === "string" || Array.isArray(c) && !c.some((x) => x?.type === "tool_result")) {
          const t = contentText(c).trim();
          if (t && !t.startsWith("<"))
            first = oneLine(t, 120);
        }
      }
    }
  } catch {}
  return { title: custom ?? ai ?? (first || "(untitled)"), cwd };
}
var claude = {
  id: "claude",
  label: "Claude Code",
  color: "#d97757",
  discover() {
    const root = claudeRoot();
    const out = [];
    if (!existsSync(root))
      return out;
    for (const proj of readdirSync(root)) {
      const dir = join(root, proj);
      let files;
      try {
        files = readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith(".jsonl"))
          continue;
        const p = join(dir, f);
        const st = statSync2(p);
        if (!st.size)
          continue;
        const { title, cwd } = peekTitle(p);
        out.push({ agent: "claude", id: f.replace(/\.jsonl$/, ""), title: title || "(untitled)", cwd, updated: st.mtimeMs / 1000, size: st.size, loc: p });
      }
    }
    return out;
  },
  open(ref) {
    return new ClaudeSession(ref);
  }
};

// src/adapters/codex.ts
import { existsSync as existsSync3, readdirSync as readdirSync2, readFileSync as readFileSync3, statSync as statSync4 } from "node:fs";
import { join as join2 } from "node:path";
import { homedir as homedir3 } from "node:os";

// src/core/sqlite.ts
import { existsSync as existsSync2, readFileSync as readFileSync2, statSync as statSync3 } from "node:fs";
import { createRequire } from "node:module";
var isBun = typeof globalThis.Bun !== "undefined";
var req = createRequire(import.meta.url);
function size(p) {
  try {
    return statSync3(p).size;
  } catch {
    return -1;
  }
}
function wrapNode(d) {
  const cache = new Map;
  return {
    query(sql) {
      let st = cache.get(sql);
      if (!st)
        cache.set(sql, st = d.prepare(sql));
      return { all: (...p) => st.all(...p), get: (...p) => st.get(...p) ?? null };
    },
    close: () => d.close()
  };
}
function openPlain(path) {
  if (isBun) {
    const { Database } = req("bun:sqlite");
    return new Database(path, { readonly: true });
  }
  const { DatabaseSync } = req("node:sqlite");
  return wrapNode(new DatabaseSync(path, { readOnly: true }));
}
function openImmutable(path) {
  if (isBun) {
    const { Database, constants } = req("bun:sqlite");
    return new Database(`file:${encodeURI(path)}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  }
  const { DatabaseSync } = req("node:sqlite");
  const u = new URL("file://" + encodeURI(path));
  u.searchParams.set("immutable", "1");
  return wrapNode(new DatabaseSync(u, { readOnly: true }));
}
function openBytes(bytes) {
  if (isBun) {
    const { Database } = req("bun:sqlite");
    return Database.deserialize(bytes, true);
  }
  const { DatabaseSync } = req("node:sqlite");
  const d = new DatabaseSync(":memory:");
  d.deserialize(new Uint8Array(bytes));
  return wrapNode(d);
}
function openReadonly(path) {
  const walSize = size(path + "-wal");
  if (walSize > 0) {
    if (existsSync2(path + "-shm"))
      return openPlain(path);
    return inMemoryWithWal(path);
  }
  return openImmutable(path);
}
function inMemoryWithWal(path) {
  let db = Buffer.from(readFileSync2(path));
  let wal;
  try {
    wal = readFileSync2(path + "-wal");
  } catch {
    wal = Buffer.alloc(0);
  }
  if (wal.length >= 32) {
    const psz = wal.readUInt32BE(8);
    const s1 = wal.readUInt32BE(16), s2 = wal.readUInt32BE(20);
    let off = 32;
    let pending = new Map;
    const pages = new Map;
    let nPages = 0;
    while (off + 24 + psz <= wal.length) {
      const pg = wal.readUInt32BE(off);
      const commit = wal.readUInt32BE(off + 4);
      if (wal.readUInt32BE(off + 8) !== s1 || wal.readUInt32BE(off + 12) !== s2)
        break;
      pending.set(pg, wal.subarray(off + 24, off + 24 + psz));
      off += 24 + psz;
      if (commit) {
        for (const [k, v] of pending)
          pages.set(k, v);
        pending = new Map;
        nPages = commit;
      }
    }
    if (nPages) {
      const out = Buffer.alloc(nPages * psz);
      db.copy(out, 0, 0, Math.min(db.length, out.length));
      for (const [pg, data] of pages)
        if (pg <= nPages)
          data.copy(out, (pg - 1) * psz);
      db = out;
    }
  }
  db[18] = 1;
  db[19] = 1;
  return openBytes(db);
}
function zstdDecompress(buf) {
  if (isBun)
    return Buffer.from(globalThis.Bun.zstdDecompressSync(buf));
  return req("node:zlib").zstdDecompressSync(buf);
}

// src/adapters/codex.ts
var HOME2 = process.env.CODEX_HOME ?? join2(homedir3(), ".codex");
function resolveRollout(p) {
  if (!p)
    return null;
  if (existsSync3(p))
    return p;
  if (existsSync3(p + ".zst"))
    return p + ".zst";
  return null;
}
var INJECTED = /^\s*(<environment_context>|<user_instructions>|<permissions instructions>|# AGENTS\.md|<turn_aborted>|<subagent_notification>|<codex_internal_context)/;

class Rollout {
  path;
  b;
  tail;
  loaded = false;
  meta = {};
  curLlm = null;
  llmSeq = 0;
  lastInputTs = null;
  sawUsageRecords = false;
  lastTotal = "";
  pendingTurnStart = null;
  lastExec = null;
  childLinks = new Map;
  legacy = false;
  constructor(path, id, flat) {
    this.path = path;
    this.b = new TraceBuilder(`${flat ? "agent" : "session"}:${id}`, id, flat);
    this.tail = path.endsWith(".zst") ? null : new JsonlTail(path);
  }
  poll() {
    let lines;
    if (this.tail)
      lines = this.tail.read();
    else {
      if (this.loaded)
        return false;
      lines = zstdDecompress(readFileSync3(this.path)).toString("utf8").split(`
`);
    }
    this.loaded = true;
    for (const line of lines) {
      const d = line ? safeJson(line) : undefined;
      if (d && typeof d === "object")
        this.handle(d);
    }
    return lines.length > 0;
  }
  closeLlm() {
    this.curLlm = null;
  }
  llm(ts) {
    if (!this.curLlm) {
      const id = `${this.b.root.id}:resp:${++this.llmSeq}`;
      this.curLlm = this.b.llm(id, ts, { start: this.lastInputTs ?? undefined, model: this.meta.model });
      this.curLlm.attrs.timing = "inferred";
      if (this.meta.effort)
        this.curLlm.attrs.effort = this.meta.effort;
    } else
      this.b.llm(this.curLlm.id, ts);
    return this.curLlm;
  }
  input(ts) {
    this.closeLlm();
    if (ts != null)
      this.lastInputTs = ts;
  }
  handle(d) {
    if (d.type === undefined && d.record_type === undefined && d.id && d.timestamp && !this.meta.cwd) {
      this.legacy = true;
      this.meta.started = parseTs(d.timestamp);
      return;
    }
    const ts = parseTs(d.timestamp);
    const p = d.payload ?? {};
    const b = this.b;
    switch (d.type) {
      case "session_meta":
        Object.assign(this.meta, { cwd: p.cwd, version: p.cli_version, source: p.source, forkedFrom: p.forked_from_id, branch: p.git?.branch });
        b.touch(ts);
        return;
      case "turn_context":
        if (p.model)
          this.meta.model = p.model;
        if (p.effort)
          this.meta.effort = p.effort;
        return;
      case "token_usage_record":
        this.sawUsageRecords = true;
        return this.usage(ts, p.usage);
      case "compacted":
        b.note(ts, "compaction", "context compacted");
        return;
      case "event_msg":
        return this.event(ts, p);
      case "response_item":
        return this.item(ts, p);
      default:
        b.touch(ts);
    }
  }
  usage(ts, u) {
    if (!u)
      return;
    const sp = this.curLlm ?? this.llm(ts);
    const cached = u.cached_input_tokens ?? 0;
    this.b.llm(sp.id, ts, {
      usage: {
        input: Math.max(0, (u.input_tokens ?? 0) - cached),
        cacheRead: cached,
        cacheWrite: u.cache_write_input_tokens ?? 0,
        output: u.output_tokens ?? 0,
        reasoning: u.reasoning_output_tokens ?? 0
      }
    });
    this.closeLlm();
  }
  event(ts, p) {
    const b = this.b;
    switch (p.type) {
      case "task_started":
        if (!b.flat && b.cur && !b.curClosed && !b.cur.children.some((c) => c.kind === "llm" || c.kind === "tool")) {} else if (!b.flat) {
          this.pendingTurnStart = parseTs(p.started_at) ?? ts;
          b.prompt(this.pendingTurnStart, p.turn_attribution?.turn_trigger === "daemon_recovery" ? "(resumed after interruption)" : "(turn started)", { forceNewTurn: true, meta: true, origin: p.turn_attribution?.turn_trigger && p.turn_attribution.turn_trigger !== "user" ? p.turn_attribution.turn_trigger : null });
        }
        this.input(ts);
        return;
      case "task_complete":
        this.closeLlm();
        b.turnEnd(parseTs(p.completed_at) ?? ts, p.duration_ms);
        return;
      case "turn_aborted":
        this.closeLlm();
        b.interrupt(parseTs(p.completed_at) ?? ts);
        b.turnEnd(parseTs(p.completed_at) ?? ts, p.duration_ms);
        return;
      case "token_count": {
        if (this.sawUsageRecords || !p.info?.last_token_usage)
          return;
        const total = JSON.stringify(p.info.total_token_usage ?? {});
        if (total === this.lastTotal)
          return;
        this.lastTotal = total;
        return this.usage(ts, p.info.last_token_usage);
      }
      case "item_completed":
        return this.completed(ts, p);
      case "thread_settings_applied":
        if (p.thread_settings?.model)
          this.meta.model = p.thread_settings.model;
        return;
      default:
        b.touch(ts);
    }
  }
  completed(ts, p) {
    const it = p.item ?? {};
    const started = parseTs(p.started_at_ms ?? it.started_at_ms);
    const done = parseTs(p.completed_at_ms ?? it.completed_at_ms);
    if (it.type === "SubAgentActivity" && it.agent_thread_id && it.id)
      this.childLinks.set(it.id, it.agent_thread_id);
    const sp = it.id ? this.b.tools.get(it.id) : undefined;
    const durMs = it.duration ? (it.duration.secs ?? 0) * 1000 + (it.duration.nanos ?? 0) / 1e6 : undefined;
    if (sp) {
      if (started != null)
        sp.start = started;
      if (done != null && !sp.open)
        sp.end = done;
      if (it.exit_code != null) {
        sp.attrs.resultMeta = { ...sp.attrs.resultMeta ?? {}, exitCode: it.exit_code };
        if (it.exit_code !== 0)
          sp.error = true;
      }
      if (durMs != null)
        sp.attrs.resultMeta = { ...sp.attrs.resultMeta ?? {}, durationMs: Math.round(durMs) };
      if (it.status === "failed" || it.error)
        sp.error = true;
      return;
    }
    if (typeof it.id === "string" && it.id.startsWith("exec-") && this.lastExec && ["CommandExecution", "McpToolCall", "FileChange", "WebSearch"].includes(it.type)) {
      const name = it.type === "McpToolCall" ? `${it.server}.${it.tool}` : it.type === "CommandExecution" ? "exec_command" : it.type;
      const input = it.type === "CommandExecution" ? { command: Array.isArray(it.command) ? it.command.slice(-1)[0] : it.command } : it.arguments ?? it.changes ?? {};
      const end = done ?? ts;
      const start = started ?? (durMs != null && end != null ? end - durMs / 1000 : end);
      const child = new Span(it.id, "tool", toolLabel(name, input), start, end);
      child.attrs = { tool: name, input, output: clip(String(it.aggregated_output ?? contentText(it.result) ?? "")), resultMeta: { exitCode: it.exit_code, nested: "inside exec cell" } };
      child.error = it.exit_code != null && it.exit_code !== 0 || it.status === "failed";
      this.lastExec.add(child);
      return;
    }
    this.b.touch(ts);
  }
  item(ts, p) {
    const b = this.b;
    const t = p.type;
    if (t === "message") {
      const text = contentText(p.content);
      if (p.role === "user") {
        this.input(ts);
        b.prompt(ts, text, { meta: INJECTED.test(text), images: extractImages(p.content) });
      } else if (p.role === "assistant") {
        const sp = this.llm(ts);
        b.llm(sp.id, ts, { text });
      } else
        this.input(ts);
      return;
    }
    if (t === "reasoning") {
      const sp = this.llm(ts);
      const s = (p.summary ?? []).map((x) => x.text).filter(Boolean).join(`

`);
      b.llm(sp.id, ts, { thinking: s || (p.encrypted_content ? "[encrypted reasoning]" : "") });
      return;
    }
    if (t === "agent_message") {
      b.note(ts, `agent message ${p.author ?? ""}→${p.recipient ?? ""}`, contentText(p.content));
      return;
    }
    if (t === "web_search_call") {
      const sp = this.llm(ts);
      const q = p.action?.query ?? p.action?.queries?.join(", ") ?? "";
      const ws = b.toolCall(`${sp.id}:ws:${b.nextId("ws")}`, ts, "web_search", { query: q }, { llmId: sp.id, server: true });
      b.toolResult(ws.id, ts, { output: p.status ?? "" });
      return;
    }
    if (typeof t === "string" && t.endsWith("_output") && p.call_id) {
      this.input(ts);
      let out = p.output ?? (p.tools ? `${p.tools.length} tools loaded: ${p.tools.map((x) => x.name).join(", ")}` : undefined);
      let meta = {};
      if (typeof out === "string" && out.startsWith("{")) {
        const j = safeJson(out);
        if (j && "output" in j) {
          meta = j.metadata ?? {};
          out = j.output;
        }
      }
      const text = typeof out === "string" ? out : contentText(out);
      const exit = meta.exit_code ?? Number(text.match(/(?:Process exited with code|Exit code:)\s*(-?\d+)/)?.[1] ?? NaN);
      b.toolResult(p.call_id, ts, {
        output: text,
        error: Number.isFinite(exit) && exit !== 0,
        meta: Number.isFinite(exit) ? { exitCode: exit } : undefined,
        durationMs: meta.duration_seconds != null ? meta.duration_seconds * 1000 : undefined
      });
      return;
    }
    if (typeof t === "string" && t.endsWith("_call") && p.call_id) {
      const sp = this.llm(ts);
      let input = p.arguments ?? p.input ?? p.action;
      if (typeof input === "string" && p.arguments != null)
        input = safeJson(input) ?? input;
      const name = p.namespace && p.namespace !== "functions" ? `${p.namespace}.${p.name}` : p.name ?? t.replace(/_call$/, "");
      const tool = b.toolCall(p.call_id, ts, name, typeof input === "string" ? { input } : input, { llmId: sp.id });
      if (p.name === "exec")
        this.lastExec = tool;
      return;
    }
    b.touch(ts);
  }
}
function threadIndex() {
  const m = new Map;
  const dbPath = join2(HOME2, "state_5.sqlite");
  if (!existsSync3(dbPath))
    return m;
  const db = openReadonly(dbPath);
  try {
    const titles = new Map;
    try {
      for (const line of readFileSync3(join2(HOME2, "session_index.jsonl"), "utf8").split(`
`)) {
        const d = line ? safeJson(line) : null;
        if (d?.id && d.thread_name)
          titles.set(d.id, d.thread_name);
      }
    } catch {}
    const rows = db.query("select id, rollout_path, created_at_ms, updated_at_ms, cwd, title, first_user_message, model, source from threads").all();
    for (const r of rows) {
      const path = resolveRollout(r.rollout_path);
      if (!path)
        continue;
      let parent;
      const src = safeJson(r.source ?? "") ?? r.source;
      let kindTag = "";
      if (src && typeof src === "object" && src.subagent) {
        parent = src.subagent?.thread_spawn?.parent_thread_id;
        if (!parent)
          kindTag = `[${typeof src.subagent === "string" ? src.subagent : src.subagent.other ?? "subagent"}] `;
      }
      const first = String(r.first_user_message ?? "");
      m.set(r.id, {
        id: r.id,
        path,
        cwd: r.cwd ?? "",
        updated: (r.updated_at_ms ?? 0) / 1000,
        created: (r.created_at_ms ?? 0) / 1000,
        model: r.model ?? undefined,
        parent,
        title: kindTag + (titles.get(r.id) || (r.title && !String(r.title).startsWith("Generate a concise thread title") ? r.title : "") || oneLine(first, 120))
      });
    }
  } finally {
    db.close();
  }
  return m;
}
function scanRollouts(known) {
  const out = [];
  const walk = (dir, depth) => {
    let ents;
    try {
      ents = readdirSync2(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = join2(dir, e.name);
      if (e.isDirectory() && depth > 0)
        walk(p, depth - 1);
      else if (e.name.startsWith("rollout-") && /\.jsonl(\.zst)?$/.test(e.name)) {
        const id = e.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1] ?? e.name;
        if (known.has(id))
          continue;
        const st = statSync4(p);
        out.push({ id, path: p, title: "(not in Codex's index)", cwd: "", updated: st.mtimeMs / 1000 });
      }
    }
  };
  walk(join2(HOME2, "sessions"), 3);
  walk(join2(HOME2, "archived_sessions"), 0);
  return out;
}

class CodexSession {
  ref;
  main;
  children = new Map;
  index = null;
  constructor(ref) {
    this.ref = ref;
    this.main = new Rollout(ref.loc.path, ref.id, false);
  }
  get root() {
    return this.main.b.root;
  }
  poll() {
    let changed = this.main.poll();
    this.index ??= threadIndex();
    changed = this.linkKids(this.main, this.ref.id, this.root, 0) || changed;
    return changed;
  }
  linkKids(parent, parentId, parentRoot, depth) {
    if (depth > 4)
      return false;
    let changed = false;
    const links = new Map(parent.meta.forkedFrom ? [] : parent.childLinks);
    const linked = new Set(links.values());
    const kids = [...this.index.values()].filter((t) => t.parent === parentId && !linked.has(t.id)).sort((a, b) => (a.created ?? 0) - (b.created ?? 0));
    const freeSpawns = [...parent.b.tools.values()].filter((t) => /spawn_agent/.test(t.attrs.tool ?? "") && !links.has(t.id)).sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
    kids.forEach((k, i) => links.set(freeSpawns[i]?.id ?? `root:${k.id}`, k.id));
    for (const [callId, childId] of links) {
      if (childId === parentId)
        continue;
      let c = this.children.get(childId);
      if (c && c.b.root.parent && c.b.root.parent !== (parent.b.tools.get(callId) ?? parentRoot))
        continue;
      if (!c) {
        const row = this.index.get(childId);
        if (!row)
          continue;
        c = new Rollout(row.path, childId, true);
        this.children.set(childId, c);
        c.poll();
        const r = c.b.root;
        if (c.meta.forkedFrom) {
          r.children = [];
          r.attrs.fork = true;
          r.attrs.prompt = "Forked thread: its rollout only contains the parent's replayed history, so there is nothing of its own to show.";
          r.start = row.created ?? c.b.firstTs;
          r.end = row.updated ?? c.b.lastTs;
        } else {
          r.start = c.b.firstTs;
          r.end = c.b.lastTs;
        }
        r.attrs.agentType = "codex subagent";
        linkChild(parent.b.tools.get(callId) ?? parentRoot, r, `subagent · ${row.title || childId}`);
        changed = true;
      } else if (!c.meta.forkedFrom && c.poll()) {
        c.b.root.end = c.b.lastTs;
        changed = true;
      }
      changed = this.linkKids(c, childId, c.b.root, depth + 1) || changed;
    }
    return changed;
  }
  meta() {
    const m = this.main.meta;
    const notes = ["LLM call start times are inferred (the preceding input's timestamp)"];
    if (this.main.legacy)
      notes.unshift("2025-08 rollout format: no per-event timestamps, so there is no timeline");
    if (m.forkedFrom)
      notes.push("forked thread: early history is replayed from the parent");
    return {
      title: this.ref.title,
      cwd: m.cwd ?? this.ref.cwd,
      branch: m.branch,
      model: m.model ?? this.ref.loc.model,
      version: m.version ? `Codex ${m.version}` : "Codex",
      notes
    };
  }
  lastWrite() {
    return Math.max(mtimeOf(this.ref.loc.path), ...[...this.children.values()].map((c) => mtimeOf(c.path)));
  }
}
var codex = {
  id: "codex",
  label: "Codex",
  color: "#10a37f",
  discover() {
    const idx = threadIndex();
    const rows = [...idx.values(), ...scanRollouts(new Set(idx.keys()))];
    const out = [];
    for (const r of rows) {
      if (r.parent)
        continue;
      if (r.title.startsWith("Generate a concise thread title"))
        continue;
      let size2 = 0;
      try {
        size2 = statSync4(r.path).size;
      } catch {
        continue;
      }
      out.push({ agent: "codex", id: r.id, title: r.title || "(untitled)", cwd: r.cwd, updated: r.updated || mtimeOf(r.path), size: size2, loc: { path: r.path, model: r.model } });
    }
    return out;
  },
  open(ref) {
    return new CodexSession(ref);
  }
};

// src/adapters/opencode.ts
import { existsSync as existsSync4 } from "node:fs";
import { join as join3 } from "node:path";
import { homedir as homedir4 } from "node:os";

// src/core/rebuild.ts
class RebuildSession {
  ref;
  files;
  build;
  stamp;
  root;
  m;
  stamps = "";
  constructor(ref, files, build, stamp) {
    this.ref = ref;
    this.files = files;
    this.build = build;
    this.stamp = stamp;
    this.root = new Span(`session:${ref.id}`, "session", ref.title, null);
    this.m = { title: ref.title, cwd: ref.cwd };
  }
  meta() {
    return this.m;
  }
  lastWrite() {
    if (this.stamp)
      return this.stamp().time;
    return Math.max(0, ...this.files().map(mtimeOf));
  }
  poll() {
    const stamps = this.stamp ? this.stamp().token : this.files().map((f) => `${f}:${mtimeOf(f)}`).join("|");
    if (stamps === this.stamps)
      return false;
    try {
      const r = this.build();
      this.root = r.root;
      this.m = r.meta;
      this.stamps = stamps;
      return true;
    } catch {
      return false;
    }
  }
}

// src/adapters/opencode.ts
var DB = join3(process.env.XDG_DATA_HOME ?? join3(homedir4(), ".local", "share"), "opencode", "opencode.db");
var shared = null;
function db() {
  if (!shared)
    shared = openReadonly(DB);
  return shared;
}
var j = (s) => {
  if (s == null)
    return {};
  if (typeof s !== "string")
    return s;
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
};
function modelName(m) {
  const o = j(m);
  return o?.id ? o.providerID ? `${o.providerID}/${o.id}` : o.id : o?.modelID ?? undefined;
}
function usage(t) {
  if (!t)
    return;
  return { input: t.input ?? 0, cacheRead: t.cache?.read ?? 0, cacheWrite: t.cache?.write ?? 0, output: t.output ?? 0, reasoning: t.reasoning ?? 0 };
}
function toolOutput(state) {
  if (!state)
    return "";
  if (state.content)
    return contentText(state.content);
  if (state.output != null)
    return typeof state.output === "string" ? state.output : JSON.stringify(state.output);
  return state.metadata?.output ?? "";
}
function childOf(state) {
  return state?.metadata?.sessionId ?? state?.metadata?.sessionID ?? state?.metadata?.session_id;
}
function isV2(id) {
  return !!db().query("select 1 from session_v2 where id = ?").get(id);
}
function buildInto(b, sid, depth, onChild) {
  if (isV2(sid))
    buildV2(b, sid, onChild);
  else
    buildLegacy(b, sid, onChild);
}
function buildV2(b, sid, onChild) {
  const rows = db().query("select id, type, seq, data from session_message where session_id = ? order by seq").all(sid);
  for (const r of rows) {
    const d = j(r.data);
    const created = parseTs(d.time?.created);
    switch (r.type) {
      case "user":
        b.prompt(created, d.text ?? contentText(d.content) ?? "", { id: r.id, images: extractImages(d.files ?? d.content) });
        break;
      case "synthetic":
        b.note(created, "injected", d.text ?? contentText(d.content) ?? "", { id: r.id });
        break;
      case "compaction":
        b.note(created, "compaction", d.summary ?? d.reason ?? "context compacted", { id: r.id });
        break;
      case "model-switched":
        b.note(created, "model switched", `${modelName(d.previous) ?? "?"} → ${modelName(d.model) ?? "?"}`, { id: r.id });
        break;
      case "idle":
        if (d.outcome === "interrupted")
          b.interrupt(created);
        b.turnEnd(created);
        break;
      case "assistant": {
        const content = d.content ?? [];
        let end = parseTs(d.time?.streamed);
        if (end == null)
          for (const c of content) {
            const t = c.type === "tool" ? parseTs(c.time?.created) : parseTs(c.time?.completed) ?? parseTs(c.time?.created);
            if (t != null && (end == null || t > end))
              end = t;
          }
        end ??= created;
        const id = `${sid}:${r.id}`;
        b.llm(id, end, {
          start: created,
          model: modelName(d.model),
          usage: usage(d.tokens),
          stopReason: d.finish,
          error: d.error ? `${d.error.type ?? "error"}: ${d.error.message ?? ""}` : undefined,
          attrs: { ...d.cost ? { cost: `$${Number(d.cost).toFixed(4)}` } : {}, ...d.agent ? { agentName: d.agent } : {} }
        });
        for (const c of content) {
          if (c.type === "text")
            b.llm(id, null, { text: c.text });
          else if (c.type === "reasoning")
            b.llm(id, null, { thinking: c.text || "[encrypted reasoning]" });
          else if (c.type === "tool") {
            const st = c.state ?? {};
            const t0 = parseTs(c.time?.ran) ?? parseTs(c.time?.created) ?? end;
            const sp = b.toolCall(c.id ?? b.nextId("tool"), parseTs(c.time?.created) ?? end, c.name ?? "tool", st.input, { llmId: id, start: t0 });
            if (st.status === "completed" || st.status === "error") {
              const exit = st.metadata?.exit;
              b.toolResult(sp.id, parseTs(c.time?.completed) ?? end, {
                output: toolOutput(st),
                error: st.status === "error" ? st.error?.message ?? "error" : exit != null && exit !== 0,
                meta: exit != null ? { exitCode: exit } : undefined
              });
            }
            const child = childOf(st);
            if (child)
              onChild(sp, child);
          }
        }
        break;
      }
      default:
        b.touch(created);
    }
  }
}
function buildLegacy(b, sid, onChild) {
  const msgs = db().query("select id, data, time_created from message where session_id = ? order by time_created, id").all(sid);
  const parts = db().query("select message_id, data, time_created from part where session_id = ? order by time_created, id").all(sid);
  const byMsg = new Map;
  for (const p of parts) {
    const arr = byMsg.get(p.message_id) ?? [];
    arr.push({ ...j(p.data), _t: parseTs(p.time_created) });
    byMsg.set(p.message_id, arr);
  }
  for (const m of msgs) {
    const d = j(m.data);
    const ps = byMsg.get(m.id) ?? [];
    const created = parseTs(d.time?.created) ?? parseTs(m.time_created);
    if (d.role === "user") {
      const text = ps.filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join(`
`);
      b.prompt(created, text || "(empty prompt)", { id: m.id });
      continue;
    }
    if (d.role !== "assistant")
      continue;
    const fin = ps.find((p) => p.type === "step-finish");
    const end = fin?._t ?? parseTs(d.time?.completed) ?? created;
    const id = `${sid}:${m.id}`;
    b.llm(id, end, {
      start: created,
      model: d.modelID ? d.providerID ? `${d.providerID}/${d.modelID}` : d.modelID : undefined,
      usage: usage(d.tokens ?? fin?.tokens),
      stopReason: d.finish ?? fin?.reason,
      error: d.error ? `${d.error.name ?? "error"}${d.error.data?.message ? ": " + d.error.data.message : ""}` : undefined,
      attrs: d.cost ? { cost: `$${Number(d.cost).toFixed(4)}` } : undefined
    });
    for (const p of ps) {
      if (p.type === "text" && !p.synthetic)
        b.llm(id, null, { text: p.text });
      else if (p.type === "reasoning")
        b.llm(id, null, { thinking: p.text || "[encrypted reasoning]" });
      else if (p.type === "tool") {
        const st = p.state ?? {};
        const sp = b.toolCall(p.callID ?? b.nextId("tool"), parseTs(st.time?.start) ?? p._t, p.tool ?? "tool", st.input, { llmId: id });
        if (st.status === "completed" || st.status === "error") {
          const exit = st.metadata?.exit;
          b.toolResult(sp.id, parseTs(st.time?.end) ?? p._t, {
            output: toolOutput(st),
            error: st.status === "error" ? String(st.error ?? "error") : exit != null && exit !== 0,
            meta: exit != null ? { exitCode: exit } : undefined
          });
        }
        const child = childOf(st);
        if (child)
          onChild(sp, child);
      } else if (p.type === "compaction")
        b.note(p._t, "compaction", "context compacted");
    }
  }
}
function build(ref) {
  const b = new TraceBuilder(`session:${ref.id}`, ref.title);
  const seen = new Set([ref.id]);
  const attach = (host, childId) => {
    if (seen.has(childId))
      return;
    seen.add(childId);
    const row = db().query("select title, agent from session_v2 where id = ?").get(childId) ?? db().query("select title, agent from session where id = ?").get(childId);
    if (!row)
      return;
    const cb = new TraceBuilder(`agent:${childId}`, row.title ?? childId, true);
    buildInto(cb, childId, 1, attach);
    cb.root.start = cb.firstTs;
    cb.root.end = cb.lastTs;
    cb.root.attrs.agentType = row.agent ?? "subagent";
    linkChild(host, cb.root, `${row.agent ?? "subagent"} · ${oneLine(String(row.title ?? childId).replace(/\s*\(@\w+ subagent\)$/, ""), 60)}`);
  };
  buildInto(b, ref.id, 0, attach);
  return {
    root: b.root,
    meta: { title: ref.title, cwd: ref.cwd, model: ref.loc.model, version: ref.loc.version ? `OpenCode ${ref.loc.version}` : "OpenCode" }
  };
}
var opencode = {
  id: "opencode",
  label: "OpenCode",
  color: "#f5a742",
  discover() {
    if (!existsSync4(DB))
      return [];
    const out = [];
    const v2 = db().query(`select s.id, s.title, s.directory, s.model, s.version, s.time_updated, s.tokens_input + s.tokens_output as tok
       from session_v2 s where s.parent_id is null`).all();
    const ids = new Set;
    for (const r of v2) {
      ids.add(r.id);
      out.push({ agent: "opencode", id: r.id, title: r.title || "(untitled)", cwd: r.directory ?? "", updated: (r.time_updated ?? 0) / 1000, size: 0, loc: { model: modelName(r.model), version: r.version } });
    }
    const legacy = db().query(`select id, title, directory, model, version, time_updated from session where parent_id is null`).all();
    for (const r of legacy) {
      if (ids.has(r.id))
        continue;
      out.push({ agent: "opencode", id: r.id, title: r.title || "(untitled)", cwd: r.directory ?? "", updated: (r.time_updated ?? 0) / 1000, size: 0, loc: { model: modelName(r.model), version: r.version } });
    }
    return out;
  },
  open(ref) {
    const stamp = () => {
      const r = db().query("select time_updated t from session_v2 where id = ?").get(ref.id) ?? db().query("select time_updated t from session where id = ?").get(ref.id);
      const n = db().query("select count(*) n from session_message where session_id = ?").get(ref.id)?.n ?? 0;
      return { token: `${r?.t}:${n}`, time: (r?.t ?? 0) / 1000 };
    };
    return new RebuildSession(ref, () => [DB], () => build(ref), stamp);
  }
};

// src/adapters/cursor.ts
import { existsSync as existsSync5, readdirSync as readdirSync3, readFileSync as readFileSync4, statSync as statSync5 } from "node:fs";
import { join as join4, dirname } from "node:path";
import { homedir as homedir5 } from "node:os";

// src/core/protobuf.ts
function varint(b, i) {
  let r = 0;
  let mul = 1;
  for (;; ) {
    if (i >= b.length)
      throw new Error("truncated varint");
    const x = b[i++];
    r += (x & 127) * mul;
    if (x < 128)
      return [r, i];
    mul *= 128;
  }
}
function pbParse(b) {
  const out = [];
  let i = 0;
  while (i < b.length) {
    const [k, j2] = varint(b, i);
    i = j2;
    const f = Math.floor(k / 8), w = k & 7;
    if (f === 0)
      throw new Error("field 0");
    if (w === 0) {
      const [v, n] = varint(b, i);
      out.push({ f, w, v });
      i = n;
    } else if (w === 2) {
      const [len, n] = varint(b, i);
      if (n + len > b.length)
        throw new Error("truncated bytes");
      out.push({ f, w, v: b.subarray(n, n + len) });
      i = n + len;
    } else if (w === 1) {
      out.push({ f, w, v: b.subarray(i, i + 8) });
      i += 8;
    } else if (w === 5) {
      out.push({ f, w, v: b.subarray(i, i + 4) });
      i += 4;
    } else
      throw new Error(`wire type ${w}`);
  }
  return out;
}
function pbTry(b) {
  if (!b)
    return null;
  try {
    return pbParse(b);
  } catch {
    return null;
  }
}
var pbGet = (fs, n) => fs?.find((x) => x.f === n)?.v;
var pbAll = (fs, n) => (fs ?? []).filter((x) => x.f === n).map((x) => x.v);
var pbBytes = (fs, n) => {
  const v = pbGet(fs, n);
  return v instanceof Uint8Array ? v : undefined;
};
var pbNum = (fs, n) => {
  const v = pbGet(fs, n);
  return typeof v === "number" ? v : undefined;
};
var dec = new TextDecoder("utf-8", { fatal: false });
var pbStr = (fs, n) => {
  const v = pbBytes(fs, n);
  return v ? dec.decode(v) : undefined;
};
var hex = (b) => Buffer.from(b).toString("hex");
function pbTimestamp(b) {
  const fs = pbTry(b);
  if (!fs)
    return null;
  const s = pbNum(fs, 1);
  if (!s)
    return null;
  return s + (pbNum(fs, 2) ?? 0) / 1e9;
}

// src/adapters/cursor.ts
var ROOT = join4(homedir5(), ".cursor", "chats");
var TOOL_TYPES = {
  1: "Shell",
  3: "Delete",
  4: "Glob",
  5: "Grep",
  8: "Read",
  9: "UpdateTodos",
  12: "Edit",
  13: "LS",
  15: "MCP",
  18: "WebSearch",
  19: "Task",
  24: "Fetch",
  34: "Truncated"
};
var ms = (v) => v != null && v > 1000000000000 && v < 10000000000000 ? v / 1000 : null;
function decodeMeta(db2) {
  const row = db2.query("select value from meta where key = '0'").get();
  if (!row)
    return {};
  const v = String(row.value);
  return safeJson(/^[0-9a-f]+$/i.test(v) ? Buffer.from(v, "hex").toString("utf8") : v) ?? {};
}
function strings(fs, depth = 0) {
  const out = [];
  for (const x of fs ?? []) {
    if (!(x.v instanceof Uint8Array))
      continue;
    const s = Buffer.from(x.v).toString("utf8");
    if (/^[\x09\x0a\x0d\x20-\x7e -￿]*$/.test(s) && s.length > 0 && !s.includes("�"))
      out.push(s);
    else if (depth < 3)
      out.push(...strings(pbTry(x.v), depth + 1));
  }
  return out;
}
function build2(storePath, ref, flat, depth = 0) {
  const db2 = openReadonly(storePath);
  try {
    const meta = decodeMeta(db2);
    const blob = (id) => db2.query("select data from blobs where id = ?").get(id)?.data;
    const refBlob = (v) => v instanceof Uint8Array && v.length === 32 ? blob(hex(v)) : undefined;
    const b = new TraceBuilder(`${flat ? "agent" : "session"}:${meta.agentId ?? ref.id}`, meta.name ?? ref.title, flat);
    const notes = [];
    const rootFs = pbTry(meta.latestRootBlobId ? blob(meta.latestRootBlobId) : undefined);
    if (!rootFs) {
      notes.push("root blob missing; nothing to show");
      return { root: b.root, meta: { title: ref.title, notes } };
    }
    const tools = new Map;
    let model = meta.lastUsedModel;
    for (const v of pbAll(rootFs, 1)) {
      const data = refBlob(v);
      if (!data)
        continue;
      const m = safeJson(Buffer.from(data).toString("utf8"));
      if (!m)
        continue;
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c.type === "tool-call")
          tools.set(c.toolCallId, { name: c.toolName, args: c.args });
        else if (c.type === "reasoning" && c.providerOptions?.cursor?.modelName)
          model = c.providerOptions.cursor.modelName;
        else if (c.type === "tool-result") {
          const t = tools.get(c.toolCallId) ?? { name: c.toolName, args: undefined };
          const hl = m.providerOptions?.cursor?.highLevelToolCallResult;
          t.result = typeof c.result === "string" ? c.result : contentText(c.result) || JSON.stringify(c.result ?? "");
          t.error = !!hl?.isError || hl?.output && !hl.output.success;
          tools.set(c.toolCallId, t);
        }
      }
    }
    const turns = pbAll(rootFs, 8);
    if (!turns.length && pbAll(rootFs, 2).length)
      notes.push("legacy (2025) Cursor store layout: not supported yet");
    let anyTiming = false;
    let llmN = 0;
    const linkedKids = new Set;
    for (const tv of turns) {
      const turnFs = pbTry(refBlob(tv));
      const agentTurn = pbTry(pbBytes(turnFs, 1));
      if (!agentTurn) {
        const shell = pbTry(pbBytes(turnFs, 2));
        if (shell)
          b.note(null, "shell turn", strings(shell).join(`
`));
        continue;
      }
      const um = pbTry(refBlob(pbBytes(agentTurn, 1)));
      const userStart = ms(pbNum(um, 25));
      const text = (pbStr(um, 1) ?? "").replace(/<\/?user_query>/g, "").trim();
      b.prompt(userStart, text || "(prompt)", { forceNewTurn: true, id: pbStr(agentTurn, 3) });
      let lastInput = userStart;
      let cur = null;
      let prevWasTool = false;
      let toolsMaxEnd = null;
      const newLlm = (start) => {
        cur = b.llm(`${b.root.id}:llm:${++llmN}`, start, { start: start ?? undefined, model });
        if (start == null)
          cur.start = null;
        cur.attrs.timing = "inferred";
        return cur;
      };
      for (const sv of pbAll(agentTurn, 2)) {
        const st = pbTry(refBlob(sv));
        const asst = pbTry(pbBytes(st, 1));
        const think = pbTry(pbBytes(st, 3));
        const call = pbTry(pbBytes(st, 2));
        if (asst || think) {
          const s = ms(pbNum(asst ?? think, asst ? 2 : 3));
          const e = ms(pbNum(asst ?? think, asst ? 3 : 4));
          if (s != null)
            anyTiming = true;
          if (!cur || prevWasTool) {
            lastInput = toolsMaxEnd ?? lastInput;
            newLlm(lastInput ?? s);
          }
          b.llm(cur.id, e ?? s, asst ? { text: pbStr(asst, 1) } : { thinking: pbStr(think, 1) });
          if (e ?? s)
            cur.attrs.textEnd = Math.max(cur.attrs.textEnd ?? 0, e ?? s);
          if (think && pbNum(think, 2))
            cur.attrs.thinkingMs = (cur.attrs.thinkingMs ?? 0) + pbNum(think, 2);
          prevWasTool = false;
        } else if (call) {
          const s = ms(pbNum(call, 59));
          const e = ms(pbNum(call, 60));
          if (s != null)
            anyTiming = true;
          const sequential = prevWasTool && s != null && toolsMaxEnd != null && s >= toolsMaxEnd;
          if (!cur || sequential) {
            lastInput = toolsMaxEnd ?? lastInput;
            newLlm(lastInput ?? s);
          }
          const c0 = cur;
          const textEnd = c0?.attrs.textEnd;
          if (s != null && c0 && !prevWasTool && (textEnd == null || s - textEnd < 30))
            b.llm(c0.id, s);
          const typeField = call.find((x) => x.w === 2 && x.f < 57);
          const kind = typeField ? TOOL_TYPES[typeField.f] ?? `tool#${typeField.f}` : "tool";
          const inner = pbTry(typeField?.v);
          const id = pbStr(call, 57) ?? `${b.root.id}:t:${b.nextId("t")}`;
          const j2 = tools.get(id) ?? [...tools.entries()].find(([k]) => k.startsWith(id) || id.startsWith(k))?.[1];
          const argsPb = pbTry(pbBytes(inner, 1));
          const args = j2?.args ?? (kind === "Shell" ? { command: pbStr(argsPb, 1), description: pbStr(argsPb, 15) } : { args: strings(argsPb).join(" ") });
          const sp = b.toolCall(id, s, j2?.name ?? kind, args, { llmId: cur.id });
          const resultPb = pbTry(pbBytes(inner, 2));
          b.toolResult(id, e, {
            output: j2?.result ?? strings(resultPb).join(`
`),
            error: j2?.error ?? false
          });
          if (e != null)
            toolsMaxEnd = Math.max(toolsMaxEnd ?? e, e);
          if (kind === "Task") {
            const childId = pbStr(pbTry(pbBytes(resultPb, 1)), 2);
            const childStore = childId ? join4(dirname(dirname(storePath)), childId, "store.db") : null;
            if (childId)
              linkedKids.add(childId);
            if (childStore && existsSync5(childStore) && depth < 4) {
              try {
                const child = build2(childStore, ref, true, depth + 1);
                const taskArgs = pbTry(pbBytes(inner, 1));
                child.root.start = child.root.subtreeStart();
                child.root.end = child.root.subtreeEnd();
                child.root.attrs.agentType = pbStr(taskArgs, 3) ?? "subagent";
                linkChild(sp, child.root, `${pbStr(taskArgs, 3) ?? "subagent"} · ${oneLine(pbStr(taskArgs, 1) ?? childId, 60)}`);
              } catch {}
            }
          }
          prevWasTool = true;
        }
      }
      b.turnEnd(toolsMaxEnd ?? b.lastTs);
    }
    if (meta.agentId && depth < 4) {
      const dir = dirname(dirname(storePath));
      for (const kid of readdirSync3(dir)) {
        if (kid === meta.agentId || linkedKids.has(kid))
          continue;
        const km = safeJson((() => {
          try {
            return readFileSync4(join4(dir, kid, "meta.json"), "utf8");
          } catch {
            return "";
          }
        })());
        const ks = join4(dir, kid, "store.db");
        if (!km?.isSubagent || !existsSync5(ks))
          continue;
        let info;
        try {
          const kdb = openReadonly(ks);
          try {
            info = decodeMeta(kdb).subagentInfo;
          } finally {
            kdb.close();
          }
        } catch {
          continue;
        }
        if (info?.parentAgentId !== meta.agentId)
          continue;
        try {
          const child = build2(ks, ref, true, depth + 1);
          child.root.start = child.root.subtreeStart();
          child.root.end = child.root.subtreeEnd();
          child.root.attrs.agentType = info.typeName ?? "subagent";
          const host = info.toolCallId && b.tools.get(info.toolCallId) || b.root;
          linkChild(host, child.root, `${info.typeName ?? "subagent"} · ${oneLine(km.title ?? kid, 60)}`);
        } catch {}
      }
    }
    if (!anyTiming && turns.length)
      notes.push("this Cursor build recorded no per-step timestamps: structure only, no timeline");
    else
      notes.push("LLM call boundaries are inferred from step order; Cursor does not record per-call tokens");
    if (pbNum(rootFs, 37))
      notes.push("conversation was compacted");
    return { root: b.root, meta: { title: meta.name && meta.name !== "New Agent" ? meta.name : ref.title, cwd: ref.cwd, model, version: "Cursor CLI", notes } };
  } finally {
    db2.close();
  }
}
var cursor = {
  id: "cursor",
  label: "Cursor CLI",
  color: "#9ca3af",
  discover() {
    const out = [];
    if (!existsSync5(ROOT))
      return out;
    for (const h of readdirSync3(ROOT)) {
      let agents;
      try {
        agents = readdirSync3(join4(ROOT, h));
      } catch {
        continue;
      }
      for (const a of agents) {
        const dir = join4(ROOT, h, a);
        const store = join4(dir, "store.db");
        if (!existsSync5(store))
          continue;
        let m = {};
        try {
          m = JSON.parse(readFileSync4(join4(dir, "meta.json"), "utf8"));
        } catch {}
        let tag = "";
        if (m.isSubagent) {
          let parent;
          try {
            const db2 = openReadonly(store);
            try {
              parent = decodeMeta(db2).subagentInfo?.parentAgentId;
            } finally {
              db2.close();
            }
          } catch {}
          if (parent && existsSync5(join4(ROOT, h, parent, "store.db")))
            continue;
          tag = "[subagent] ";
        }
        const size2 = (() => {
          try {
            return statSync5(store).size + (existsSync5(store + "-wal") ? statSync5(store + "-wal").size : 0);
          } catch {
            return 0;
          }
        })();
        const updated = Math.max(mtimeOf(store), mtimeOf(store + "-wal"), (m.updatedAtMs ?? 0) / 1000);
        out.push({ agent: "cursor", id: a, title: tag + (m.title && m.title !== "New Agent" ? m.title : "(untitled)"), cwd: m.cwd ?? "", updated, size: size2, loc: { store } });
      }
    }
    return out;
  },
  open(ref) {
    const s = ref.loc.store;
    return new RebuildSession(ref, () => [s, s + "-wal"], () => build2(s, ref, false));
  }
};

// src/adapters/antigravity.ts
import { existsSync as existsSync6, statSync as statSync6 } from "node:fs";
import { join as join5 } from "node:path";
import { homedir as homedir6 } from "node:os";
var BASE = join5(homedir6(), ".gemini", "antigravity-cli");
var TYPE_NAMES = {
  7: "grep_search",
  8: "view_file",
  9: "list_dir",
  21: "run_command",
  38: "mcp_tool",
  127: "invoke_subagent"
};
function readable(fs, depth = 0) {
  const out = [];
  for (const x of fs ?? []) {
    if (!(x.v instanceof Uint8Array) || x.v.length === 0)
      continue;
    const s = Buffer.from(x.v).toString("utf8");
    if (!s.includes("�") && /^[\t\n\r\x20-\x7e -￿]+$/.test(s) && s.length > 1)
      out.push(s);
    else if (depth < 3)
      out.push(...readable(pbTry(x.v), depth + 1));
  }
  return out;
}
function durationSec(b) {
  const fs = pbTry(b);
  return (pbNum(fs, 1) ?? 0) + (pbNum(fs, 2) ?? 0) / 1e9;
}
function build3(ref) {
  const db2 = openReadonly(ref.loc.db);
  try {
    const b = new TraceBuilder(`session:${ref.id}`, ref.title);
    const gen = new Map;
    for (const r of db2.query("select data from gen_metadata order by idx").all()) {
      const g = pbTry(r.data);
      const cm = pbTry(pbBytes(g, 1));
      const u = pbTry(pbBytes(cm, 4));
      const start = pbTimestamp(pbBytes(pbTry(pbBytes(cm, 9)), 4));
      const info = {
        usage: u ? { input: pbNum(u, 2) ?? 0, output: pbNum(u, 3) ?? 0, cacheWrite: pbNum(u, 4) ?? 0, cacheRead: pbNum(u, 5) ?? 0, reasoning: pbNum(u, 9) ?? 0 } : undefined,
        model: pbStr(cm, 21) ?? pbStr(cm, 19),
        start,
        end: start != null ? start + durationSec(pbBytes(cm, 11)) + durationSec(pbBytes(cm, 12)) : null
      };
      const idxBytes = pbBytes(g, 2);
      const idxs = [];
      if (idxBytes) {
        let i = 0;
        while (i < idxBytes.length) {
          let v = 0, mul = 1, x;
          do {
            x = idxBytes[i++];
            v += (x & 127) * mul;
            mul *= 128;
          } while (x >= 128 && i < idxBytes.length);
          idxs.push(v);
        }
      } else
        for (const v of pbAll(g, 2))
          if (typeof v === "number")
            idxs.push(v);
      for (const i of idxs)
        gen.set(i, info);
    }
    let model;
    const usedGen = new Set;
    const steps = db2.query("select idx, step_type, status, metadata, step_payload from steps order by idx").all();
    for (const s of steps) {
      const md = pbTry(s.metadata);
      const created = pbTimestamp(pbBytes(md, 1));
      const started = pbTimestamp(pbBytes(md, 32));
      const completed = pbTimestamp(pbBytes(md, 8));
      const call = pbTry(pbBytes(md, 4));
      const payloadFs = pbTry(s.step_payload);
      const body = payloadFs?.find((x) => x.w === 2 && ![1, 4, 5].includes(x.f));
      const p = pbTry(body?.v);
      switch (s.step_type) {
        case 14: {
          const q = pbStr(p, 1) || readable(pbTry(pbBytes(p, 3))).join(`
`);
          b.prompt(created, q || "(input)", { id: `step:${s.idx}` });
          break;
        }
        case 15: {
          const g = gen.get(s.idx);
          const usage2 = g && !usedGen.has(g) ? (usedGen.add(g), g.usage) : undefined;
          model = g?.model ?? model;
          const id = `step:${s.idx}`;
          b.llm(id, g?.end ?? completed ?? created, {
            start: g?.start ?? created,
            model: g?.model ?? model,
            usage: usage2,
            text: pbStr(p, 1) || undefined,
            thinking: pbStr(p, 3) || undefined,
            stopReason: pbNum(p, 12) != null ? String(pbNum(p, 12)) : undefined
          });
          for (const tc of pbAll(p, 7)) {
            const t = pbTry(tc);
            const tid = pbStr(t, 1);
            if (!tid)
              continue;
            b.toolCall(tid, completed ?? created, pbStr(t, 2) ?? "tool", safeJson(pbStr(t, 3) ?? "") ?? pbStr(t, 3), { llmId: id });
          }
          break;
        }
        case 17: {
          const err = pbTry(pbBytes(p, 3));
          const msg = pbStr(err, 1) || pbStr(err, 2) || pbStr(err, 3) || "error";
          const tid = pbStr(call, 1);
          if (tid && b.tools.has(tid))
            b.toolResult(tid, completed ?? created, { output: msg, error: msg, start: started ?? undefined });
          else
            b.note(created, "error", msg, { error: true });
          break;
        }
        case 23:
          b.note(created, "checkpoint", readable(p).slice(0, 3).join(`
`) || "checkpoint", { id: `step:${s.idx}` });
          break;
        case 90:
        case 98:
          b.touch(created);
          break;
        default: {
          const tid = pbStr(call, 1);
          const name = pbStr(call, 2) ?? TYPE_NAMES[s.step_type] ?? `step_${s.step_type}`;
          const id = tid ?? `step:${s.idx}`;
          if (!b.tools.has(id))
            b.toolCall(id, started ?? created, name, safeJson(pbStr(call, 3) ?? "") ?? {});
          b.toolResult(id, completed ?? created, {
            start: started ?? undefined,
            output: readable(p).join(`
`),
            error: s.status === 7 ? "error" : false
          });
        }
      }
    }
    return { root: b.root, meta: { title: ref.title, cwd: ref.cwd, model, version: "Antigravity CLI", notes: [] } };
  } finally {
    db2.close();
  }
}
var antigravity = {
  id: "antigravity",
  label: "Antigravity",
  color: "#a78bfa",
  discover() {
    const idx = join5(BASE, "conversation_summaries.db");
    if (!existsSync6(idx))
      return [];
    const db2 = openReadonly(idx);
    try {
      const rows = db2.query("select conversation_id id, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id parent from conversation_summaries where app_data_dir = 'antigravity-cli'").all();
      const out = [];
      for (const r of rows) {
        if (r.parent)
          continue;
        const file = join5(BASE, "conversations", `${r.id}.db`);
        if (!existsSync6(file) || !r.step_count)
          continue;
        let cwd = "";
        try {
          const ws = JSON.parse(r.workspace_uris || "[]");
          cwd = decodeURIComponent(String(ws[0] ?? "").replace(/^file:\/\//, ""));
        } catch {}
        const updated = parseTs(String(r.last_modified_time ?? "").replace(" ", "T")) ?? mtimeOf(file);
        out.push({ agent: "antigravity", id: r.id, title: oneLine(r.preview || "(untitled)", 120), cwd, updated, size: statSync6(file).size, loc: { db: file } });
      }
      return out;
    } finally {
      db2.close();
    }
  },
  open(ref) {
    return new RebuildSession(ref, () => [ref.loc.db, ref.loc.db + "-wal"], () => build3(ref));
  }
};

// src/adapters/droid.ts
import { existsSync as existsSync7, readdirSync as readdirSync4, readFileSync as readFileSync5, statSync as statSync7 } from "node:fs";
import { join as join6 } from "node:path";
import { homedir as homedir7 } from "node:os";
var ROOT2 = join6(homedir7(), ".factory", "sessions");
function build4(ref) {
  const path = ref.loc.path;
  const b = new TraceBuilder(`session:${ref.id}`, ref.title);
  let head = {};
  let lastTs = null;
  for (const line of readFileSync5(path, "utf8").split(`
`)) {
    const d = line ? safeJson(line) : null;
    if (!d)
      continue;
    const ts = parseTs(d.timestamp);
    if (d.type === "session_start")
      head = d;
    else if (d.type === "compaction_state")
      b.note(ts, "compaction", `${d.summaryKind ?? "compaction"} (${d.removedCount ?? "?"} messages removed)`);
    else if (d.type === "todo_state")
      b.touch(ts);
    else if (d.type === "message") {
      const m = d.message ?? {};
      const content = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }];
      if (m.role === "user") {
        const results = content.filter((c) => c?.type === "tool_result");
        if (results.length) {
          for (const r of results)
            b.toolResult(r.tool_use_id, ts, { output: contentText(r.content), error: !!r.is_error });
        } else if (String(d.id ?? "").startsWith("context-") || m.visibility === "llm_only") {
          b.touch(ts);
        } else if (m.visibility === "user_only") {
          b.note(ts, "notice", contentText(content), { error: /error|no active subscription/i.test(contentText(content)) });
        } else {
          const texts = content.filter((c) => c?.type === "text").map((c) => c.text);
          const prompt = texts.filter((t) => !t.trimStart().startsWith("<system-reminder>")).pop() ?? texts.pop() ?? "";
          b.prompt(ts, prompt, { id: d.id });
        }
      } else if (m.role === "assistant") {
        const sp = b.llm(d.id, ts, { start: lastTs ?? undefined, model: ref.loc.model });
        sp.attrs.timing = "inferred";
        for (const c of content) {
          if (c?.type === "text")
            b.llm(d.id, ts, { text: c.text });
          else if (c?.type === "thinking")
            b.llm(d.id, ts, { thinking: c.thinking || "[encrypted]" });
          else if (c?.type === "tool_use")
            b.toolCall(c.id, ts, c.name, c.input, { llmId: d.id });
        }
      }
    }
    if (ts != null)
      lastTs = ts;
  }
  return {
    root: b.root,
    meta: {
      title: head.sessionTitle || head.title || ref.title,
      cwd: head.cwd ?? ref.cwd,
      model: ref.loc.model,
      version: "Factory Droid",
      notes: ["LLM start times are inferred from the previous record; Droid stores no per-call token usage"]
    }
  };
}
var droid = {
  id: "droid",
  label: "Droid",
  color: "#fb923c",
  discover() {
    const out = [];
    if (!existsSync7(ROOT2))
      return out;
    const files = [];
    for (const e of readdirSync4(ROOT2, { withFileTypes: true })) {
      if (e.isDirectory())
        for (const f of readdirSync4(join6(ROOT2, e.name))) {
          if (f.endsWith(".jsonl"))
            files.push(join6(ROOT2, e.name, f));
        }
      else if (e.name.endsWith(".jsonl"))
        files.push(join6(ROOT2, e.name));
    }
    for (const p of files) {
      const st = statSync7(p);
      let title = "", cwd = "", model;
      try {
        const { head } = peekFile(p, 16 * 1024);
        const first = safeJson(head.split(`
`)[0] ?? "");
        title = first?.sessionTitle || first?.title || "";
        cwd = first?.cwd ?? "";
        if (!head.includes('"type":"message"'))
          continue;
      } catch {
        continue;
      }
      try {
        model = JSON.parse(readFileSync5(p.replace(/\.jsonl$/, ".settings.json"), "utf8")).model;
      } catch {}
      const id = p.split("/").pop().replace(/\.jsonl$/, "");
      out.push({ agent: "droid", id, title: oneLine(title || "(untitled)", 120), cwd, updated: st.mtimeMs / 1000, size: st.size, loc: { path: p, model } });
    }
    return out;
  },
  open(ref) {
    return new RebuildSession(ref, () => [ref.loc.path], () => build4(ref));
  }
};

// src/adapters/goose.ts
import { existsSync as existsSync8 } from "node:fs";
import { join as join7 } from "node:path";
import { homedir as homedir8 } from "node:os";
var DB2 = join7(process.env.XDG_DATA_HOME ?? join7(homedir8(), ".local", "share"), "goose", "sessions", "sessions.db");
var J = (s) => {
  try {
    return typeof s === "string" ? JSON.parse(s) : s ?? {};
  } catch {
    return {};
  }
};
function build5(ref) {
  const db2 = openReadonly(DB2);
  try {
    const b = new TraceBuilder(`session:${ref.id}`, ref.title);
    const rows = db2.query("select id, message_id, role, content_json, created_timestamp, timestamp, metadata_json from messages where session_id = ? order by created_timestamp, id").all(ref.id);
    let prev = null;
    for (const r of rows) {
      const created = parseTs(r.created_timestamp);
      const inserted = parseTs(r.timestamp) ?? created;
      const content = J(r.content_json);
      const meta = J(r.metadata_json);
      if (r.role === "user") {
        const results = content.filter((c) => c.type === "toolResponse");
        for (const c of results) {
          const v = c.toolResult?.value ?? {};
          b.toolResult(c.id, created ?? inserted, { output: contentText(v.content ?? c.toolResult), error: c.toolResult?.status === "error" || !!v.isError });
        }
        const text = content.filter((c) => c.type === "text").map((c) => c.text).join(`
`);
        if (text && meta.userVisible !== false)
          b.prompt(created, text, { id: String(r.id) });
      } else if (r.role === "assistant") {
        const id = `${ref.id}:${r.id}`;
        const u = meta.usage;
        const sp = b.llm(id, inserted, {
          start: prev ?? created ?? undefined,
          model: ref.loc.model,
          usage: u ? { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cacheReadTokens ?? 0, cacheWrite: 0, reasoning: 0 } : undefined
        });
        sp.attrs.timing = "inferred";
        for (const c of content) {
          if (c.type === "text")
            b.llm(id, null, { text: c.text });
          else if (c.type === "thinking")
            b.llm(id, null, { thinking: c.thinking ?? c.text });
          else if (c.type === "toolRequest") {
            const v = c.toolCall?.value ?? {};
            b.toolCall(c.id, inserted, v.name ?? "tool", v.arguments, { llmId: id });
          }
        }
      }
      prev = inserted ?? created ?? prev;
    }
    return { root: b.root, meta: { title: ref.title, cwd: ref.cwd, model: ref.loc.model, version: "Goose", notes: ["Goose records 1-second timestamps; LLM start times are inferred"] } };
  } finally {
    db2.close();
  }
}
var goose = {
  id: "goose",
  label: "Goose",
  color: "#facc15",
  discover() {
    if (!existsSync8(DB2))
      return [];
    const db2 = openReadonly(DB2);
    try {
      const rows = db2.query("select * from sessions").all();
      return rows.filter((r) => !r.parent_session_id && !["sub_agent", "hidden"].includes(r.session_type)).map((r) => ({
        agent: "goose",
        id: String(r.id),
        title: oneLine(r.name || r.description || "(untitled)", 120),
        cwd: r.working_dir ?? "",
        updated: parseTs(r.updated_at) ?? 0,
        size: 0,
        loc: { model: J(r.model_config_json).model_name ?? r.provider_name }
      }));
    } finally {
      db2.close();
    }
  },
  open(ref) {
    const stamp = () => {
      const db2 = openReadonly(DB2);
      try {
        const r = db2.query("select updated_at u, (select count(*) from messages where session_id = ?) n from sessions where id = ?").get(ref.id, ref.id);
        return { token: `${r?.u}:${r?.n}`, time: parseTs(r?.u) ?? 0 };
      } finally {
        db2.close();
      }
    };
    return new RebuildSession(ref, () => [DB2], () => build5(ref), stamp);
  }
};

// src/adapters/gemini.ts
import { existsSync as existsSync9, readdirSync as readdirSync5, readFileSync as readFileSync6, statSync as statSync8 } from "node:fs";
import { join as join8 } from "node:path";
import { createHash } from "node:crypto";
import { homedir as homedir9 } from "node:os";
var ROOT3 = join8(homedir9(), ".gemini", "tmp");
var PROTECTED = new Set(["Library", "Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music", "Public", "Applications"]);
var hashMap = null;
function projectPath(hash) {
  if (!hashMap) {
    hashMap = new Map;
    const home = homedir9();
    const cands = new Set([home, "/"]);
    const addKids = (dir, depth) => {
      if (depth < 0)
        return;
      let kids = [];
      try {
        kids = readdirSync5(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith(".") && !(dir === home && PROTECTED.has(d.name)) && d.name !== "node_modules").map((d) => join8(dir, d.name));
      } catch {
        return;
      }
      for (const k of kids) {
        cands.add(k);
        addKids(k, depth - 1);
      }
    };
    addKids(home, 2);
    for (const c of cands)
      hashMap.set(createHash("sha256").update(c).digest("hex"), c);
  }
  return hashMap.get(hash) ?? "";
}
function readChat(path) {
  return JSON.parse(readFileSync6(path, "utf8"));
}
function build6(ref) {
  const files = ref.loc.files.map((p) => ({ path: p, data: readChat(p) }));
  files.sort((a, b2) => (parseTs(a.data.startTime) ?? 0) - (parseTs(b2.data.startTime) ?? 0));
  const b = new TraceBuilder(`session:${ref.id}`, ref.title);
  let first = "";
  let model;
  files.forEach((f, fi) => {
    if (fi > 0)
      b.note(parseTs(f.data.startTime), "new chat file", "chat history reset or compressed (/clear or compression)");
    let prevTs = null;
    for (const m of f.data.messages ?? []) {
      const ts = parseTs(m.timestamp);
      if (m.type === "user") {
        const text = contentText(m.content);
        first ||= text;
        b.prompt(ts, text, { id: m.id });
      } else if (m.type === "gemini") {
        model = m.model ?? model;
        const tk = m.tokens;
        const thoughts = (m.thoughts ?? []).map((t) => `${t.subject ? t.subject + ": " : ""}${t.description ?? ""}`).join(`
`);
        b.llm(m.id, ts, {
          start: prevTs ?? undefined,
          model: m.model,
          text: typeof m.content === "string" ? m.content : contentText(m.content),
          thinking: thoughts || undefined,
          usage: tk ? { input: Math.max(0, (tk.input ?? 0) - (tk.cached ?? 0)), cacheRead: tk.cached ?? 0, cacheWrite: 0, output: tk.output ?? 0, reasoning: tk.thoughts ?? 0 } : undefined
        }).attrs.timing = "inferred";
        for (const tc of m.toolCalls ?? []) {
          const end = parseTs(tc.timestamp);
          b.toolCall(tc.id, ts, tc.name ?? tc.displayName ?? "tool", tc.args, { llmId: m.id });
          b.toolResult(tc.id, end ?? ts, {
            output: typeof tc.resultDisplay === "string" ? tc.resultDisplay : contentText(tc.result),
            error: tc.status && tc.status !== "success" ? String(tc.status) : false
          });
        }
      }
      prevTs = ts;
    }
  });
  return {
    root: b.root,
    meta: {
      title: oneLine(first, 100) || ref.title,
      cwd: ref.cwd,
      model,
      version: "Gemini CLI",
      notes: [
        "Gemini CLI does not record tool calls, and model calls that only request tools are not written: counts and tokens are lower bounds",
        "LLM start times are inferred from the previous message"
      ]
    }
  };
}
var gemini = {
  id: "gemini",
  label: "Gemini CLI",
  color: "#4796e3",
  discover() {
    const out = [];
    if (!existsSync9(ROOT3))
      return out;
    const bySession = new Map;
    for (const hash of readdirSync5(ROOT3)) {
      const chats = join8(ROOT3, hash, "chats");
      if (!existsSync9(chats))
        continue;
      for (const f of readdirSync5(chats)) {
        if (!f.startsWith("session-") || !f.endsWith(".json"))
          continue;
        const p = join8(chats, f);
        let data;
        try {
          data = readChat(p);
        } catch {
          continue;
        }
        const sid = data.sessionId ?? f;
        const st = statSync8(p);
        const e = bySession.get(sid) ?? { files: [], updated: 0, size: 0, hash, title: "" };
        e.files.push(p);
        e.updated = Math.max(e.updated, st.mtimeMs / 1000);
        e.size += st.size;
        if (!e.title) {
          const u = (data.messages ?? []).find((m) => m.type === "user");
          if (u)
            e.title = oneLine(contentText(u.content), 120);
        }
        bySession.set(sid, e);
      }
    }
    for (const [sid, e] of bySession)
      out.push({ agent: "gemini", id: sid, title: e.title || "(untitled)", cwd: projectPath(e.hash), updated: e.updated, size: e.size, loc: { files: e.files } });
    return out;
  },
  open(ref) {
    return new RebuildSession(ref, () => ref.loc.files, () => build6(ref));
  }
};

// src/adapters/pi.ts
import { existsSync as existsSync10, readdirSync as readdirSync6, readFileSync as readFileSync7, statSync as statSync9 } from "node:fs";
import { join as join9 } from "node:path";
import { homedir as homedir10 } from "node:os";
function sessionsDir() {
  const base = process.env.PI_CODING_AGENT_DIR ?? join9(homedir10(), ".pi", "agent");
  return join9(base, "sessions");
}
function build7(path, ref) {
  const entries = [];
  for (const line of readFileSync7(path, "utf8").split(`
`)) {
    const d = line ? safeJson(line) : undefined;
    if (d && typeof d === "object")
      entries.push(d);
  }
  const header = entries.find((e) => e.type === "session") ?? {};
  const byId = new Map;
  for (const e of entries)
    if (e.id && e.type !== "session")
      byId.set(e.id, e);
  const leaf = [...entries].reverse().find((e) => e.type !== "session" && e.id);
  const active = new Set;
  for (let e = leaf;e; e = e.parentId ? byId.get(e.parentId) : undefined) {
    if (active.has(e.id))
      break;
    active.add(e.id);
  }
  const abandoned = [...byId.keys()].filter((k) => !active.has(k)).length;
  const b = new TraceBuilder(`session:${ref.id}`, ref.title);
  let title = null;
  let firstPrompt = "";
  let model;
  for (const e of entries) {
    if (e.type === "session" || e.id && !active.has(e.id))
      continue;
    const ts = parseTs(e.timestamp);
    if (e.type === "session_info" && e.name)
      title = e.name;
    else if (e.type === "model_change")
      model = `${e.provider}/${e.modelId}`;
    else if (e.type === "compaction")
      b.note(ts, "compaction", e.summary ?? "context compacted", { id: e.id });
    else if (e.type === "branch_summary")
      b.note(ts, "branch summary", e.summary ?? "", { id: e.id });
    else if (e.type === "message") {
      const m = e.message ?? {};
      if (m.role === "user") {
        const text = contentText(m.content);
        firstPrompt ||= text;
        b.prompt(ts, text, { id: e.id, images: extractImages(m.content) });
      } else if (m.role === "assistant") {
        const u = m.usage;
        const out = u?.output ?? 0;
        const sp = b.llm(e.id, ts, {
          start: parseTs(m.timestamp),
          model: m.model ? m.provider ? `${m.provider}/${m.model}` : m.model : undefined,
          usage: u ? { input: u.input ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, output: out, reasoning: u.reasoning ?? 0 } : undefined,
          stopReason: m.stopReason,
          error: m.stopReason === "error" || m.stopReason === "aborted" ? m.errorMessage ?? m.stopReason : undefined,
          attrs: u?.cost?.total != null ? { cost: `$${u.cost.total.toFixed(4)}` } : undefined
        });
        for (const blk of Array.isArray(m.content) ? m.content : []) {
          if (blk?.type === "thinking")
            b.llm(e.id, ts, { thinking: blk.thinking || (blk.thinkingSignature ? "[encrypted reasoning]" : "") });
          else if (blk?.type === "text")
            b.llm(e.id, ts, { text: blk.text });
          else if (blk?.type === "toolCall")
            b.toolCall(blk.id, ts, blk.name, blk.arguments, { llmId: e.id });
        }
        if (m.stopReason === "aborted")
          b.interrupt(ts);
      } else if (m.role === "toolResult") {
        b.toolResult(m.toolCallId, parseTs(m.timestamp) ?? ts, {
          output: contentText(m.content),
          error: !!m.isError,
          durationMs: m.durationMs ?? m.details?.durationMs,
          images: extractImages(m.content),
          meta: m.details && typeof m.details === "object" ? Object.fromEntries(Object.entries(m.details).filter(([, v]) => typeof v !== "object")) : undefined
        });
        if (typeof m.details?.diff === "string") {
          const t = b.tools.get(m.toolCallId);
          if (t)
            t.attrs.unifiedDiff = m.details.diff;
        }
      } else if (m.role === "bashExecution") {
        b.note(ts, "user !cmd", `${m.command ?? ""}
${contentText(m.output ?? m.content)}`, { id: e.id });
      } else
        b.touch(ts);
    } else
      b.touch(ts);
  }
  const notes = ["tool start times are inferred (the calling LLM call's end); parallel tools share one end time unless durationMs is recorded"];
  if (abandoned)
    notes.push(`${abandoned} entries on abandoned branches are hidden (showing the active branch)`);
  return {
    root: b.root,
    meta: { title: title ?? (firstPrompt ? oneLine(firstPrompt, 100) : ref.title), cwd: header.cwd, model, version: `pi v${header.version ?? "?"} format`, notes }
  };
}
var pi = {
  id: "pi",
  label: "Pi",
  color: "#f472b6",
  discover() {
    const root = sessionsDir();
    const out = [];
    if (!existsSync10(root))
      return out;
    for (const dir of readdirSync6(root)) {
      const d = join9(root, dir);
      let files = [];
      try {
        files = readdirSync6(d).filter((f) => f.endsWith(".jsonl"));
      } catch {
        continue;
      }
      for (const f of files) {
        const p = join9(d, f);
        const st = statSync9(p);
        let cwd = "", title = "", id = f.replace(/\.jsonl$/, "").split("_").pop();
        try {
          const { head, tail } = peekFile(p, 64 * 1024);
          for (const line of (head + `
` + tail).split(`
`)) {
            const e = line.startsWith("{") ? safeJson(line) : undefined;
            if (!e)
              continue;
            if (e.type === "session") {
              cwd = e.cwd ?? cwd;
              id = e.id ?? id;
            } else if (e.type === "session_info" && e.name)
              title = e.name;
            else if (!title && e.type === "message" && e.message?.role === "user")
              title = oneLine(contentText(e.message.content), 120);
          }
        } catch {}
        out.push({ agent: "pi", id, title: title || "(untitled)", cwd, updated: st.mtimeMs / 1000, size: st.size, loc: p });
      }
    }
    return out;
  },
  open(ref) {
    return new RebuildSession(ref, () => [ref.loc], () => build7(ref.loc, ref));
  }
};

// src/adapters/index.ts
var ADAPTERS = [claude, codex, opencode, cursor, antigravity, gemini, pi, droid, goose];
function adapterFor(id) {
  const a = ADAPTERS.find((x) => x.id === id);
  if (!a)
    throw new Error(`unknown agent ${id}`);
  return a;
}

// src/core/lang.ts
var BY_EXT = {
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  ksh: "bash",
  envrc: "bash",
  py: "python",
  pyi: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  m: "objectivec",
  mm: "objectivec",
  php: "php",
  lua: "lua",
  pl: "perl",
  r: "r",
  sql: "sql",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  conf: "ini",
  cfg: "ini",
  env: "bash",
  json: "json",
  jsonl: "json",
  xml: "xml",
  html: "xml",
  htm: "xml",
  svg: "xml",
  plist: "xml",
  css: "css",
  scss: "scss",
  less: "less",
  graphql: "graphql",
  gql: "graphql",
  mk: "makefile",
  diff: "diff",
  patch: "diff",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  md: "markdown",
  tf: "ini",
  prisma: "graphql",
  vue: "xml",
  svelte: "xml"
};
var BY_NAME = {
  makefile: "makefile",
  dockerfile: "bash",
  justfile: "makefile",
  ".zshrc": "bash",
  ".bashrc": "bash",
  ".profile": "bash",
  ".tmux.conf": "bash",
  ".gitconfig": "ini",
  gemfile: "ruby",
  rakefile: "ruby"
};
function langForPath(path) {
  if (!path)
    return;
  const base = path.split("/").pop().toLowerCase();
  if (BY_NAME[base])
    return BY_NAME[base];
  const ext = base.match(/\.([a-z0-9]+)$/)?.[1];
  return ext ? BY_EXT[ext] : undefined;
}
function langForCommand(line) {
  if (/\b(python3?|uv run|ipython)\b/.test(line))
    return "python";
  if (/\b(node|bun|deno|tsx|ts-node)\b/.test(line))
    return "typescript";
  if (/\b(sqlite3|psql|mysql|duckdb|clickhouse)\b/.test(line))
    return "sql";
  if (/\bruby\b/.test(line))
    return "ruby";
  if (/\bperl\b/.test(line))
    return "perl";
  if (/\b(bash|sh|zsh)\b\s*(-s)?\s*(<<|$)/.test(line))
    return "bash";
  if (/\bjq\b/.test(line))
    return "json";
  return;
}
function splitHeredocs(cmd) {
  const lines = cmd.split(`
`);
  const out = [];
  let buf = [];
  const flush = () => {
    if (buf.length)
      out.push({ kind: "cmd", text: buf.join(`
`), lang: "bash" });
    buf = [];
  };
  for (let i = 0;i < lines.length; i++) {
    const line = lines[i];
    buf.push(line);
    const m = line.match(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/);
    if (!m)
      continue;
    const delim = m[3];
    const strip = m[1] === "-";
    let j2 = i + 1;
    const body = [];
    while (j2 < lines.length && (strip ? lines[j2].trim() : lines[j2]) !== delim)
      body.push(lines[j2++]);
    if (j2 >= lines.length)
      continue;
    const before = line.slice(0, line.indexOf("<<"));
    const targets = [...before.matchAll(/(?:(?<![0-9&])>>?|\btee\s+(?:-a\s+)?)\s*(['"]?)([^\s'";|&<>]+)\1/g)].map((x) => x[2]).filter((t) => t !== "/dev/null");
    const target = targets[targets.length - 1];
    const lang = langForPath(target) ?? langForCommand(line);
    flush();
    out.push({ kind: "heredoc", text: body.join(`
`), lang, path: target, label: target ? `→ ${target}` : lang ? `stdin · ${lang}` : "heredoc" });
    const rest = lines[j2].slice(lines[j2].indexOf(delim) + delim.length);
    buf = rest.trim() ? [rest] : [];
    i = j2;
  }
  flush();
  return out.filter((s) => s.kind === "heredoc" || s.text.trim());
}
function sniffLang(text) {
  const t = text.trimStart();
  if ((t.startsWith("{") || t.startsWith("[")) && /[}\]]\s*$/.test(text)) {
    try {
      JSON.parse(text);
      return "json";
    } catch {}
  }
  if (t.startsWith("<?xml") || /^<(!doctype|html|svg)\b/i.test(t))
    return "xml";
  if (/^diff --git |^--- \S.*\n\+\+\+ \S/m.test(text) && /^@@ /m.test(text))
    return "diff";
  return;
}

// src/ui/blocks.ts
import { existsSync as existsSync11, readFileSync as readFileSync8, statSync as statSync10 } from "node:fs";
function filetypeOf(path) {
  const ext = path?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  switch (ext) {
    case "ts":
    case "mts":
    case "cts":
      return "typescript";
    case "tsx":
      return "typescriptreact";
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
    case "json":
    case "jsonc":
      return "javascript";
    case "md":
    case "mdx":
    case "markdown":
      return "markdown";
    case "zig":
      return "zig";
  }
  return;
}
var PREVIEW = { code: 160, text: 6000 };
var FULL = { code: 20000, text: 2000000 };
function capLines(s, n) {
  const lines = s.split(`
`);
  return lines.length <= n ? { text: s, more: 0 } : { text: lines.slice(0, n).join(`
`), more: lines.length - n };
}
function syntaxFor(path) {
  const ft = filetypeOf(path);
  return ft ? { ft } : { lang: langForPath(path) };
}
function code(text, L, o = {}) {
  const { text: t, more } = capLines(text.replace(/\t/g, "  "), L.code);
  const out = [{ k: "code", text: t, ...o }];
  if (more)
    out.push({ k: "more", text: `${more.toLocaleString()} more lines — o to expand` });
  return out;
}
function shrinkPastes(text, limit) {
  let excess = text.length - limit;
  if (excess <= 0)
    return { text, cut: 0 };
  const re = /(<pasted_content\b[^>]*>)([\s\S]*?)(<\/pasted_content\b[^>]*>)/g;
  const bodies = [...text.matchAll(re)].map((m) => m[2].length).sort((a, b) => b - a);
  if (!bodies.length)
    return { text, cut: 0 };
  const cuts = new Map;
  for (const len of bodies) {
    if (excess <= 0)
      break;
    const c = Math.min(excess + 48, Math.max(0, len - 400));
    if (c > 0 && !cuts.has(len))
      cuts.set(len, c), excess -= c;
  }
  let cut = 0;
  const out = text.replace(re, (all, open, body, close) => {
    const c = cuts.get(body.length);
    if (!c)
      return all;
    cuts.delete(body.length);
    cut += c;
    return `${open}${body.slice(0, body.length - c)}
… [${c.toLocaleString()} more characters]
${close}`;
  });
  return { text: out, cut };
}
function prose(text, L, muted = false) {
  const shrunk = shrinkPastes(text, L.text);
  const src = shrunk.text;
  const t = src.length > L.text ? src.slice(0, L.text) : src;
  const out = [{ k: "md", text: t, muted }];
  const more = shrunk.cut + Math.max(0, src.length - L.text);
  if (more > 0)
    out.push({ k: "more", text: `${more.toLocaleString()} more characters — o to expand` });
  return out;
}
var fileImages = new Map;
var IMG_EXT = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
function imagesFor(text, embedded) {
  const out = [...embedded ?? []];
  if (!text)
    return out;
  const paths = new Set;
  for (const m of text.matchAll(/\[Image(?: #\d+)?:\s*source:\s*([^\]\n]+?)\]/g))
    paths.add(m[1].trim());
  for (const m of text.matchAll(/^\s*((?:~|\/)[^\n]*?\.(?:png|jpe?g|gif|webp))\s*$/gim))
    paths.add(m[1].trim());
  for (let p of [...paths].slice(0, 6)) {
    if (p.startsWith("~"))
      p = (process.env.HOME ?? "") + p.slice(1);
    let ref = fileImages.get(p);
    if (ref === undefined) {
      ref = null;
      try {
        const mime = IMG_EXT[p.split(".").pop().toLowerCase()];
        if (mime && existsSync11(p) && statSync10(p).size < 25000000)
          ref = { mime, b64: readFileSync8(p).toString("base64") };
      } catch {}
      fileImages.set(p, ref);
    }
    if (ref && !out.some((x) => x.b64.length === ref.b64.length && x.b64.slice(0, 64) === ref.b64.slice(0, 64)))
      out.push(ref);
  }
  return out;
}
function dropImageMarkers(text, images) {
  return images?.length ? text.replace(/^\s*\[image\]\s*$/gm, "").replace(/\n{3,}/g, `

`).trim() : text;
}
function parseInput(inp) {
  if (typeof inp === "string") {
    try {
      return JSON.parse(inp);
    } catch {
      return inp;
    }
  }
  return inp;
}
function str(v) {
  return typeof v === "string" && v ? v : undefined;
}
function pick2(o, keys) {
  for (const k of keys)
    if (str(o?.[k]))
      return o[k];
  return;
}
function unifiedFromStrings(oldS, newS, path = "file") {
  const a = oldS.split(`
`), b = newS.split(`
`);
  const lines = [];
  if (a.length * b.length > 250000) {
    for (const l of a)
      lines.push("-" + l);
    for (const l of b)
      lines.push("+" + l);
  } else {
    const n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i2 = n - 1;i2 >= 0; i2--)
      for (let j3 = m - 1;j3 >= 0; j3--)
        dp[i2][j3] = a[i2] === b[j3] ? dp[i2 + 1][j3 + 1] + 1 : Math.max(dp[i2 + 1][j3], dp[i2][j3 + 1]);
    let i = 0, j2 = 0;
    while (i < n || j2 < m) {
      if (i < n && j2 < m && a[i] === b[j2])
        lines.push(" " + a[i]), i++, j2++;
      else if (i < n && (j2 >= m || dp[i + 1][j2] >= dp[i][j2 + 1]))
        lines.push("-" + a[i]), i++;
      else
        lines.push("+" + b[j2]), j2++;
    }
  }
  const oldN = lines.filter((l) => l[0] !== "+").length;
  const newN = lines.filter((l) => l[0] !== "-").length;
  return `--- a/${path}
+++ b/${path}
@@ -1,${oldN} +1,${newN} @@
${lines.join(`
`)}
`;
}
function unifiedFromHunks(hunks, path = "file") {
  let out = `--- a/${path}
+++ b/${path}
`;
  for (const h of hunks) {
    out += `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@
`;
    for (const l of h.lines ?? [])
      out += l + `
`;
  }
  return out;
}
function unifiedFromApplyPatch(patch) {
  const files = [];
  const sections = patch.split(/^\*\*\* (?=(?:Update|Add|Delete) File: )/m).slice(1);
  for (const sec of sections) {
    const head = sec.match(/^(Update|Add|Delete) File: (.+)$/m);
    if (!head)
      continue;
    const kind = head[1], path = head[2].trim();
    const body = sec.split(`
`).slice(1).filter((l) => !l.startsWith("*** End Patch") && !l.startsWith("*** Move to:"));
    const hunks = [];
    let cur = null;
    for (const l of body) {
      if (l.startsWith("@@")) {
        cur = [];
        hunks.push(cur);
      } else if (/^[ +-]/.test(l) || l === "") {
        if (!cur)
          hunks.push(cur = []);
        cur.push(l === "" ? " " : l);
      }
    }
    let diff = `--- a/${path}
+++ b/${path}
`;
    let line = 1;
    for (const h of hunks) {
      while (h.length && h[h.length - 1] === " ")
        h.pop();
      if (!h.length)
        continue;
      const oldN = h.filter((l) => l[0] !== "+").length, newN = h.filter((l) => l[0] !== "-").length;
      diff += `@@ -${kind === "Add" ? 0 : line},${oldN} +${kind === "Delete" ? 0 : line},${newN} @@
${h.join(`
`)}
`;
      line += Math.max(oldN, newN) + 1;
    }
    files.push({ path, diff, kind });
  }
  return files;
}
function validDiff(d) {
  const lines = d.split(`
`);
  let i = lines.findIndex((l) => l.startsWith("@@"));
  if (i < 0)
    return false;
  while (i < lines.length) {
    const m = lines[i].match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
    if (!m) {
      if (/^(diff --git|---|\+\+\+|index |new file|deleted file|similarity|rename)/.test(lines[i]) || lines[i] === "") {
        i++;
        continue;
      }
      return false;
    }
    const want = [Number(m[1] ?? 1), Number(m[2] ?? 1)];
    let o = 0, n = 0;
    i++;
    while (i < lines.length && (o < want[0] || n < want[1])) {
      const c = lines[i][0];
      if (c === "-")
        o++;
      else if (c === "+")
        n++;
      else if (c === " " || lines[i] === "")
        o++, n++;
      else if (c === "\\") {} else
        return false;
      i++;
    }
    if (o !== want[0] || n !== want[1])
      return false;
  }
  return true;
}
function unifiedFromPiDiff(d, path = "file") {
  if (/^(---|@@)/m.test(d))
    return d;
  const hunks = [];
  let cur = null;
  for (const raw of d.split(`
`)) {
    const m = raw.match(/^([ +-])\s*(\d+) (.*)$/) ?? raw.match(/^([ +-])\s*(\d+)$/);
    if (!m) {
      if (/^\s*\.\.\.\s*$/.test(raw))
        cur = null;
      continue;
    }
    if (!cur)
      hunks.push(cur = { lines: [], oldStart: Number(m[2]) });
    cur.lines.push(m[1] + (m[3] ?? ""));
  }
  if (!hunks.length)
    return null;
  let out = `--- a/${path}
+++ b/${path}
`;
  let delta = 0;
  for (const h of hunks) {
    const oldN = h.lines.filter((l) => l[0] !== "+").length, newN = h.lines.filter((l) => l[0] !== "-").length;
    out += `@@ -${h.oldStart},${oldN} +${h.oldStart + delta},${newN} @@
${h.lines.join(`
`)}
`;
    delta += newN - oldN;
  }
  return out;
}
function stripLineNumbers(out) {
  const lines = out.split(`
`);
  const re = /^\s*(\d+)(?:→|\t)(.*)$/;
  const sample = lines.slice(0, 20).filter((l) => l.trim());
  if (!sample.length || sample.filter((l) => re.test(l)).length < sample.length * 0.8)
    return null;
  const first = Number(lines.find((l) => re.test(l))?.match(re)?.[1] ?? 1);
  return { text: lines.map((l) => l.match(re)?.[2] ?? l).join(`
`).replace(/\n+$/, ""), offset: first - 1 };
}
function todoItems(inp) {
  const arr = inp?.todos ?? inp?.plan ?? inp?.items ?? inp?.merge;
  if (!Array.isArray(arr) || !arr.length)
    return null;
  return arr.map((t) => ({ text: String(t.content ?? t.step ?? t.text ?? t.title ?? t.description ?? JSON.stringify(t)), status: String(t.status ?? (t.completed ? "completed" : "pending")) }));
}
function toolInputBlocks(sp, L) {
  const name = sp.attrs.tool ?? "tool";
  const inp = parseInput(sp.attrs.input);
  const cat = toolCategory(name);
  const out = [];
  if (typeof inp === "string") {
    if (/apply_patch/.test(name) || inp.startsWith("*** Begin Patch"))
      return patchBlocks(inp, L);
    return code(inp, L, /exec/.test(name) ? { ft: "javascript" } : { lang: sniffLang(inp), wrap: true });
  }
  if (!inp || typeof inp !== "object")
    return [{ k: "text", text: String(inp ?? "") }];
  const cmd = inp.command ?? inp.cmd ?? inp.CommandLine ?? inp.script;
  if (cmd != null && (cat === "shell" || typeof cmd === "string" || Array.isArray(cmd))) {
    const c = Array.isArray(cmd) ? cmd.length === 3 && /sh$/.test(cmd[0]) ? cmd[2] : cmd.join(" ") : String(cmd);
    if (str(inp.description))
      out.push({ k: "text", text: inp.description, fg: "muted", italic: true });
    for (const seg of splitHeredocs(c)) {
      if (seg.kind === "cmd")
        out.push(...code(seg.text, L, { lang: "bash", wrap: true, label: "$" }));
      else {
        out.push({ k: "role", role: "heredoc", name: seg.label });
        const syn = seg.path ? syntaxFor(seg.path) : { lang: seg.lang };
        out.push(...code(seg.text, L, { ...syn, numbers: true }));
      }
    }
    const rest = Object.entries(inp).filter(([k, v]) => !["command", "cmd", "CommandLine", "script", "description"].includes(k) && v != null && v !== "");
    if (rest.length)
      out.push({ k: "kv", rows: rest.map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]) });
    return out;
  }
  const path = pick2(inp, ["file_path", "filePath", "path", "target_file", "TargetFile", "AbsolutePath", "notebook_path", "file"]);
  if (sp.attrs.patch?.length && path)
    return [{ k: "kv", rows: [["file", tildify(path)]] }, { k: "diff", diff: unifiedFromHunks(sp.attrs.patch, path), ft: filetypeOf(path), numbers: true }];
  const recorded = typeof sp.attrs.unifiedDiff === "string" ? unifiedFromPiDiff(sp.attrs.unifiedDiff, path) : null;
  if (recorded)
    return [...path ? [{ k: "kv", rows: [["file", tildify(path)]] }] : [], { k: "diff", diff: recorded, ft: filetypeOf(path), numbers: true }];
  const oldS = pick2(inp, ["old_string", "oldString", "old_str", "oldText", "old"]) ?? (typeof inp.old_string === "string" ? "" : undefined);
  const newS = pick2(inp, ["new_string", "newString", "new_str", "newText", "new"]);
  if (newS != null && (oldS != null || ("old_string" in inp) || ("oldString" in inp))) {
    return [{ k: "kv", rows: [["file", tildify(path ?? "")], ...inp.replace_all ? [["replace all", "yes"]] : []] }, { k: "diff", diff: unifiedFromStrings(oldS ?? "", newS, path), ft: filetypeOf(path), numbers: false }];
  }
  if (Array.isArray(inp.edits) && inp.edits.length) {
    out.push({ k: "kv", rows: [["file", tildify(path ?? "")], ["edits", String(inp.edits.length)]] });
    for (const e of inp.edits.slice(0, 20))
      out.push({ k: "diff", diff: unifiedFromStrings(pick2(e, ["old_string", "oldText", "old"]) ?? "", pick2(e, ["new_string", "newText", "new"]) ?? "", path), ft: filetypeOf(path), numbers: false });
    return out;
  }
  if (typeof inp.input === "string" && inp.input.includes("*** Begin Patch"))
    return patchBlocks(inp.input, L);
  if (typeof inp.patch === "string")
    return patchBlocks(inp.patch, L);
  const content = pick2(inp, ["content", "contents", "file_text", "text", "CodeContent"]);
  if (path && content != null && (cat === "edit" || cat === "other")) {
    return [{ k: "kv", rows: [["file", tildify(path)], ["size", `${content.split(`
`).length} lines`]] }, ...code(content, L, { ...syntaxFor(path), numbers: true })];
  }
  const todos = todoItems(inp);
  if (todos)
    return [{ k: "todo", items: todos }];
  if (cat === "agent" && str(inp.prompt ?? inp.task ?? inp.message)) {
    const rest = Object.entries(inp).filter(([k, v]) => !["prompt", "task", "message"].includes(k) && v != null && typeof v !== "object");
    if (rest.length)
      out.push({ k: "kv", rows: rest.map(([k, v]) => [k, String(v)]) });
    out.push(...prose(String(inp.prompt ?? inp.task ?? inp.message), L));
    return out;
  }
  const rows = [];
  const tail = [];
  for (const [k, v] of Object.entries(inp)) {
    if (v == null || v === "")
      continue;
    if (typeof v === "string" && (v.includes(`
`) || v.length > 160)) {
      const lang = /sql|query/i.test(k) ? "sql" : /script|code|command|cmd/i.test(k) ? "bash" : sniffLang(v);
      tail.push({ k: "role", role: k }, ...code(v, L, path ? { ...syntaxFor(path), wrap: true } : { lang, wrap: true }));
    } else if (typeof v === "object")
      tail.push({ k: "role", role: k }, ...code(JSON.stringify(v, null, 2), L, { ft: "javascript" }));
    else
      rows.push([k, k.toLowerCase().includes("path") ? tildify(String(v)) : String(v)]);
  }
  return [...rows.length ? [{ k: "kv", rows }] : [], ...tail];
}
function patchBlocks(patch, L) {
  const files = unifiedFromApplyPatch(patch);
  if (!files.length)
    return code(patch, L);
  const out = [];
  for (const f of files.slice(0, 30)) {
    out.push({ k: "role", role: f.kind === "Add" ? "added" : f.kind === "Delete" ? "deleted" : "modified", name: tildify(f.path) });
    if (f.diff.includes(`
@@ `))
      out.push({ k: "diff", diff: f.diff, ft: filetypeOf(f.path), numbers: false });
    else
      out.push({ k: "text", text: f.kind === "Delete" ? "(file deleted)" : "(no line changes: rename or empty update)", fg: "muted", italic: true });
  }
  return out;
}
function toolOutputBlocks(sp, L) {
  const out = [];
  const text = String(sp.attrs.output ?? (sp.open ? "(still running)" : ""));
  const inp = parseInput(sp.attrs.input);
  const path = inp && typeof inp === "object" ? pick2(inp, ["file_path", "filePath", "path", "target_file", "AbsolutePath"]) : undefined;
  const cat = toolCategory(sp.attrs.tool ?? "");
  for (const img of sp.attrs.images ?? [])
    out.push({ k: "image", img });
  if (out.length && /^(\s*\[image\]\s*)+$/.test(text))
    return out;
  if (!text.trim())
    return out.length ? out : [{ k: "text", text: "(no output)", fg: "muted", italic: true }];
  if (sp.error)
    return [...out, ...code(text, L, { tone: "error", wrap: true })];
  if (cat === "read") {
    const stripped = stripLineNumbers(text);
    if (stripped)
      return [...out, ...code(stripped.text, L, { ...syntaxFor(path), numbers: true, offset: stripped.offset })];
    return [...out, ...code(text, L, syntaxFor(path))];
  }
  if (cat === "web" || cat === "agent")
    return [...out, ...prose(text, L)];
  const sniff = sniffLang(text);
  if (sniff === "json") {
    try {
      return [...out, ...code(JSON.stringify(JSON.parse(text.trim()), null, 2), L, { lang: "json" })];
    } catch {}
  }
  if (sniff === "diff")
    return [...out, ...validDiff(text) ? [{ k: "diff", diff: text, numbers: true }] : code(text, L, { lang: "diff" })];
  return [...out, ...code(text, L, { lang: sniff })];
}
function callSummary(c) {
  const label = toolLabel(c.attrs.tool ?? "tool", c.attrs.input);
  const i = label.indexOf(" · ");
  return { name: c.attrs.tool ?? "tool", summary: i >= 0 ? label.slice(i + 3) : "", error: c.error, id: c.id };
}
function generationCards(sp, L) {
  const parent = sp.parent;
  const sibs = parent?.children ?? [];
  const idx = sibs.indexOf(sp);
  const input = [];
  const prior = [];
  for (let j2 = idx - 1;j2 >= 0; j2--) {
    const c = sibs[j2];
    if (c.kind === "llm")
      break;
    prior.unshift(c);
  }
  if (!sibs.slice(0, idx).some((c) => c.kind === "llm") && parent?.attrs.prompt) {
    input.push({ k: "role", role: "user" }, ...prose(dropImageMarkers(parent.attrs.prompt, parent.attrs.images), L));
    for (const img of imagesFor(parent.attrs.prompt, parent.attrs.images))
      input.push({ k: "image", img });
  }
  for (const c of prior) {
    if (c.kind === "tool") {
      const s = callSummary(c);
      input.push({ k: "role", role: "tool", name: `${s.name}${s.summary ? " · " + s.summary : ""}`, error: c.error });
      const o = String(c.attrs.output ?? (c.open ? "(still running)" : ""));
      input.push(...code(o || "(no output)", { ...L, code: Math.min(L.code, 12) }, { tone: c.error ? "error" : undefined, lang: sniffLang(o) }));
      for (const img of c.attrs.images ?? [])
        input.push({ k: "image", img });
    } else if (c.kind === "event") {
      input.push({ k: "role", role: c.name.split(" · ")[0] ?? "message" }, ...prose(dropImageMarkers(c.attrs.text ?? "", c.attrs.images), { ...L, text: 1500 }, true));
      for (const img of imagesFor(c.attrs.text, c.attrs.images))
        input.push({ k: "image", img });
    }
  }
  const output = [];
  const th = (sp.attrs.thinking ?? []).filter(Boolean).join(`

`);
  if (th)
    output.push({ k: "role", role: "reasoning" }, { k: "text", text: th.length > L.text ? th.slice(0, L.text) + "…" : th, fg: "muted", italic: true });
  const tx = (sp.attrs.text ?? []).filter(Boolean).join(`

`);
  if (tx)
    output.push({ k: "role", role: "assistant" }, ...prose(tx, L));
  const calls = sibs.filter((c) => c.kind === "tool" && c.attrs.llm === sp.id).map(callSummary);
  const server = sp.children.filter((c) => c.kind === "server").map((c) => ({ ...callSummary(c), name: `${c.attrs.tool} (server)` }));
  if (calls.length || server.length)
    output.push({ k: "role", role: "tool calls" }, { k: "calls", items: [...calls, ...server] });
  if (sp.attrs.error)
    output.push({ k: "role", role: "error", error: true }, { k: "code", text: String(sp.attrs.error), tone: "error", wrap: true });
  const u = sp.attrs.usage;
  const rows = [];
  const add = (k, v, c) => v != null && v !== "" && v !== 0 && rows.push([k, typeof v === "number" ? v.toLocaleString() : String(v), c]);
  add("model", sp.attrs.model, "llm");
  add("input tokens", u?.input);
  add("cache read", u?.cacheRead);
  add("cache write", u?.cacheWrite);
  add("output tokens", u?.output);
  add("reasoning tokens", u?.reasoning);
  add("stop reason", sp.attrs.stopReason);
  add("thinking time", sp.attrs.thinkingMs ? fmtDur(sp.attrs.thinkingMs / 1000) : undefined);
  add("timing", sp.attrs.timing === "exact" ? "exact (request start recorded)" : "inferred from the previous event");
  for (const k of ["effort", "querySource", "advisor", "requestId", "agentName", "cost"])
    add(k, sp.attrs[k]);
  return [
    { title: "Input", blocks: input.length ? input : [{ k: "text", text: "(no recorded input)", fg: "muted", italic: true }] },
    { title: "Output", blocks: output.length ? output : [{ k: "text", text: "(no recorded output)", fg: "muted", italic: true }] },
    { title: "Metadata", blocks: [{ k: "kv", rows }] }
  ];
}
function finalText(sp) {
  const llms = [...sp.walk()].filter((x) => x.kind === "llm" && x.turn() === sp.turn());
  for (let i = llms.length - 1;i >= 0; i--) {
    const t = (llms[i].attrs.text ?? []).filter(Boolean).join(`

`);
    if (t)
      return t;
  }
  return;
}
function observationCards(sp, now, full = false) {
  const L = full ? FULL : PREVIEW;
  if (sp.kind === "llm")
    return generationCards(sp, L);
  if (sp.kind === "tool" || sp.kind === "server") {
    const meta = [];
    const out = String(sp.attrs.output ?? "");
    for (const [k, v] of Object.entries(sp.attrs.resultMeta ?? {})) {
      if (v === "" || v == null || v === false || meta.length >= 12)
        continue;
      if (/^(prompt|oldString|newString|old_string|new_string|content|originalFile|structuredPatch|filePath|file_path)$/.test(k))
        continue;
      const sv = String(v);
      if (sv.length > 200 || sv.includes(`
`) || out && out.includes(sv) && sv.length > 20)
        continue;
      meta.push([k, sv]);
    }
    if (typeof sp.attrs.error === "string")
      meta.push(["error", sp.attrs.error, "error"]);
    meta.push(["call id", sp.id.length < 80 ? sp.id : sp.id.slice(0, 77) + "…"]);
    meta.push(["duration", `${fmtDur(sp.duration)}  (wall time, includes approval waits)`]);
    return [
      { title: `Input · ${sp.attrs.tool ?? "tool"}`, blocks: toolInputBlocks(sp, L) },
      { title: sp.error ? "Output · error" : "Output", tone: sp.error ? "error" : undefined, blocks: toolOutputBlocks(sp, L) },
      { title: "Metadata", blocks: [{ k: "kv", rows: meta }] }
    ];
  }
  if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const cards = [];
    if (sp.attrs.prompt) {
      const b2 = [{ k: "role", role: "user" }, ...prose(dropImageMarkers(sp.attrs.prompt, sp.attrs.images), L)];
      for (const img of imagesFor(sp.attrs.prompt, sp.attrs.images))
        b2.push({ k: "image", img });
      cards.push({ title: "Input", blocks: b2 });
    }
    if (sp.kind !== "session") {
      const ft = finalText(sp);
      if (ft)
        cards.push({ title: "Output", blocks: [{ k: "role", role: "assistant" }, ...prose(ft, L)] });
    }
    const g = aggregate(sp);
    const m = sp.attrs.agentMeta ?? {};
    const rows = [];
    const add = (k, v, c) => v != null && v !== "" && rows.push([k, String(v), c]);
    add("agent type", m.agentType ?? sp.attrs.agentType, "agent");
    add("description", m.description);
    add("agent id", sp.attrs.agentId);
    if (sp.attrs.fork)
      add("fork", "yes (inherits the parent's context)");
    add("origin", sp.attrs.origin);
    if (sp.attrs.reportedDurationMs != null)
      add("reported", `${fmtDur(sp.attrs.reportedDurationMs / 1000)}  (agent's own timer)`);
    if (sp.attrs.interrupted)
      add("interrupted", "yes", "warn");
    add("generations", `${g.llm}   Σ ${fmtDur(g.llmTime)}`);
    add("tool calls", `${g.tool}   Σ ${fmtDur(g.toolTime)}`);
    add("tokens", `${humanTokens(g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite)} in → ${humanTokens(g.tokens.output)} out`);
    add("models", [...g.models].map(([k, n]) => `${k} ×${n}`).join(", "));
    cards.push({ title: "Metadata", blocks: [{ k: "kv", rows }] });
    if (g.byTool.size) {
      const top = [...g.byTool].sort((a, b2) => b2[1].total - a[1].total).slice(0, 12);
      cards.push({ title: "Tools", blocks: [{ k: "kv", rows: top.map(([n, t]) => [n, `×${t.n}   ${fmtDur(t.total)}${t.err ? `   ${t.err} failed` : ""}`, t.err ? "error" : undefined]) }] });
    }
    return cards;
  }
  if (sp.kind === "hook") {
    const h = sp.attrs.hook;
    const b2 = [];
    if (h?.command)
      b2.push({ k: "role", role: "command" }, ...code(h.command, L, { wrap: true, lang: "bash" }));
    for (const k of ["stdout", "stderr", "content"])
      if (h?.[k] && String(h[k]).trim() && String(h[k]).trim() !== "{}")
        b2.push({ k: "role", role: k }, ...code(String(h[k]), L, { wrap: true }));
    for (const i of sp.attrs.hooks ?? [])
      b2.push({ k: "role", role: fmtDur((i.durationMs ?? 0) / 1000) }, ...code(String(i.command ?? ""), L, { wrap: true, lang: "bash" }));
    return [{ title: "Hook", blocks: b2 }, { title: "Metadata", blocks: [{ k: "kv", rows: [["event", String(h?.hookEvent ?? "")], ["exit code", String(h?.exitCode ?? "")]] }] }];
  }
  const b = prose(dropImageMarkers(sp.attrs.text ?? "", sp.attrs.images), L);
  for (const img of imagesFor(sp.attrs.text, sp.attrs.images))
    b.push({ k: "image", img });
  return [{ title: "Content", blocks: b }];
}
function observationJson(sp, now, full) {
  const clipStr = (v) => {
    if (typeof v === "string")
      return full || v.length <= 600 ? v : v.slice(0, 600) + `… (${v.length.toLocaleString()} chars)`;
    if (Array.isArray(v))
      return v.map(clipStr);
    if (v && typeof v === "object")
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipStr(x)]));
    return v;
  };
  const { images, ...attrs } = sp.attrs;
  const end = sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? sp.subtreeEnd() : sp.end;
  return JSON.stringify({
    id: sp.id,
    type: sp.kind,
    name: sp.name,
    startTime: sp.start != null ? new Date(sp.start * 1000).toISOString() : null,
    endTime: end != null ? new Date(end * 1000).toISOString() : null,
    latency: spanDuration(sp, now),
    level: sp.error ? "ERROR" : sp.open ? "RUNNING" : "DEFAULT",
    children: sp.children.length,
    attributes: clipStr(attrs),
    ...images?.length ? { images: images.map((i) => ({ mime: i.mime, bytes: Math.floor(i.b64.length * 3 / 4) })) } : {}
  }, null, 2);
}

// src/orca/service.ts
function plain(md) {
  return md.replace(/```[\s\S]*?```/g, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|`/g, "").replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "");
}
function scriptLabel(src) {
  const names = [...src.matchAll(/\btools\.(\w+)\s*\(/g)].map((m) => m[1]);
  const cmds = [...src.matchAll(/\bcmd\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, (_, c) => c === "n" || c === "t" ? " " : c));
  if (names.length === 1 && cmds.length === 1)
    return `${names[0]} ${cmds[0]}`;
  const counts = new Map;
  for (const n of names)
    counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts].map(([k, c]) => c > 1 ? `${k} ×${c}` : k).join(", ");
}
var MAX_ANSWER = 900000;
var IMAGE_CHUNK = 700000;
var refs = null;
var refsAt = 0;
var open = new Map;
var MAX_OPEN = 3;
function sessions(force = false) {
  if (!refs || force || Date.now() - refsAt > 15000) {
    const all = [];
    for (const a of ADAPTERS) {
      try {
        all.push(...a.discover());
      } catch {}
    }
    all.sort((x, y) => y.updated - x.updated);
    refs = all;
    refsAt = Date.now();
  }
  return refs;
}
function index(o) {
  o.byId = new Map;
  for (const sp of o.h.root.walk())
    o.byId.set(sp.id, sp);
}
function get(agent, id) {
  const key = `${agent}:${id}`;
  let o = open.get(key);
  if (!o) {
    let ref = sessions().find((r) => r.agent === agent && r.id === id);
    if (!ref)
      ref = sessions(true).find((r) => r.agent === agent && r.id === id);
    if (!ref)
      throw Object.assign(new Error(`unknown session ${agent}:${id}`), { code: "not_found" });
    const h = adapterFor(agent).open(ref);
    h.poll();
    o = { ref, h, version: 1, byId: new Map, images: new Map, lastWrite: h.lastWrite() };
    index(o);
    open.set(key, o);
    while (open.size > MAX_OPEN)
      open.delete(open.keys().next().value);
  } else {
    open.delete(key);
    open.set(key, o);
  }
  return o;
}
var isFastHook = (c) => c.kind === "hook" && !c.error && (c.duration ?? 0) < 0.25;
var visible = (list, hooks) => hooks ? list : list.filter((c) => !isFastHook(c));
function soleAgent(sp, hooks) {
  if (sp.kind !== "tool")
    return null;
  const list = visible(sp.children, hooks);
  return list.length === 1 && list[0].kind === "agent" ? list[0] : null;
}
function kidsOf(sp, hooks) {
  return visible((soleAgent(sp, hooks) ?? sp).children, hooks);
}
function shownAs(sp, hooks) {
  return sp.kind === "agent" && sp.parent && soleAgent(sp.parent, hooks) === sp ? sp.parent : sp;
}
function diffSize(sp) {
  let d = null;
  const inp = typeof sp.attrs.input === "string" ? sp.attrs.input : sp.attrs.input;
  try {
    if (sp.attrs.patch?.length)
      d = unifiedFromHunks(sp.attrs.patch);
    else if (typeof sp.attrs.unifiedDiff === "string")
      d = unifiedFromPiDiff(sp.attrs.unifiedDiff, "");
    else if (inp && typeof inp === "object") {
      const o = inp.old_string ?? inp.oldString ?? inp.old_str ?? inp.oldText;
      const n = inp.new_string ?? inp.newString ?? inp.new_str ?? inp.newText;
      if (typeof n === "string" && typeof (o ?? "") === "string" && (("old_string" in inp) || ("oldString" in inp) || ("old_str" in inp) || ("oldText" in inp)))
        d = unifiedFromStrings(o ?? "", n);
      else if (typeof inp.input === "string" && inp.input.includes("*** Begin Patch"))
        d = unifiedFromApplyPatch(inp.input).map((f) => f.diff).join(`
`);
    } else if (typeof inp === "string" && inp.includes("*** Begin Patch"))
      d = unifiedFromApplyPatch(inp).map((f) => f.diff).join(`
`);
  } catch {}
  if (!d)
    return;
  let add = 0, del = 0;
  for (const l of d.split(`
`)) {
    if (l.startsWith("+++") || l.startsWith("---"))
      continue;
    if (l[0] === "+")
      add++;
    else if (l[0] === "-")
      del++;
  }
  return add || del ? { add, del } : undefined;
}
function row(sp, hooks = false) {
  const u = sp.attrs.usage;
  const r = {
    id: sp.id,
    kind: sp.kind,
    name: sp.name.length > 300 ? sp.name.slice(0, 299) + "…" : sp.name,
    start: sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? sp.subtreeStart() : sp.start,
    end: sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session" ? sp.subtreeEnd() : sp.end,
    dur: spanDuration(sp),
    error: sp.error,
    open: sp.open,
    kids: kidsOf(sp, hooks).length
  };
  if (sp.kind === "llm") {
    r.model = String(sp.attrs.model ?? "");
    r.calls = (sp.attrs.calls ?? []).slice(0, 8);
    r.timing = sp.attrs.timing;
    const text = (sp.attrs.text ?? []).filter(Boolean).join(" ");
    const think = (sp.attrs.thinking ?? []).filter((t) => t && !t.startsWith("[")).join(" ");
    const say = oneLine(plain(text), 220), thought = oneLine(plain(think), 220);
    if (say)
      r.say = say;
    else if (thought)
      r.say = thought, r.sayIsThinking = true;
    if (u) {
      r.tokIn = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      r.tokOut = u.output ?? 0;
    }
  } else if (sp.kind === "tool" || sp.kind === "server") {
    r.tool = sp.attrs.tool;
    r.llm = sp.attrs.llm;
    r.cat = toolCategory(sp.attrs.tool ?? "");
    const i = sp.name.indexOf(" · ");
    r.label = i >= 0 ? sp.name.slice(i + 3) : "";
    const nested = sp.children.filter((c) => c.kind === "tool");
    if (nested.length === 1) {
      const n = nested[0], j2 = n.name.indexOf(" · ");
      r.label = `${n.attrs.tool ?? "tool"}${j2 >= 0 ? " " + n.name.slice(j2 + 3) : ""}`;
    } else if (nested.length > 1) {
      const counts = new Map;
      for (const n of nested)
        counts.set(String(n.attrs.tool ?? "tool"), (counts.get(String(n.attrs.tool ?? "tool")) ?? 0) + 1);
      r.label = [...counts].map(([k, c]) => c > 1 ? `${k} ×${c}` : k).join(", ");
    } else if (/\btools\.\w+\s*\(/.test(r.label)) {
      const src = typeof sp.attrs.input === "string" ? sp.attrs.input : typeof sp.attrs.input?.input === "string" ? sp.attrs.input.input : r.label;
      r.label = oneLine(scriptLabel(src), 200) || r.label;
    }
    const ag = soleAgent(sp, hooks);
    if (ag)
      r.subagent = true;
    const ec = sp.attrs.resultMeta?.exitCode;
    if (typeof ec === "number")
      r.exit = ec;
    if (r.cat === "edit" || /patch/i.test(r.tool ?? ""))
      r.diff = diffSize(sp);
  } else if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const g = aggregate(sp);
    r.tokIn = g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite;
    r.tokOut = g.tokens.output;
    r.steps = g.llm;
    r.tools = g.tool;
    r.errors = g.errors;
    if (sp.kind === "turn") {
      r.index = sp.attrs.index;
      r.prompt = promptLabel(sp.attrs.prompt ?? "", 400);
    } else if (sp.kind === "agent")
      r.prompt = oneLine(String(sp.attrs.prompt ?? ""), 400);
  }
  return r;
}
function listSessions(input = {}) {
  const rows = sessions(!!input.refresh).slice(0, 3000).map((r) => {
    const a = ADAPTERS.find((x) => x.id === r.agent);
    return { agent: r.agent, agentLabel: a.label, color: a.color, id: r.id, title: r.title.slice(0, 300), cwd: r.cwd, updated: r.updated, size: r.size };
  });
  return { sessions: rows, agents: ADAPTERS.map((a) => ({ id: a.id, label: a.label, color: a.color })) };
}
function openTrace(input) {
  const o = get(input.agent, input.id);
  const m = o.h.meta();
  const g = aggregate(o.h.root);
  const turns = o.h.root.children.filter((c) => c.kind === "turn");
  let maxTurn = 0.001;
  for (const t of turns) {
    const s = t.subtreeStart(), e = t.subtreeEnd();
    if (s != null && e != null)
      maxTurn = Math.max(maxTurn, e - s);
  }
  return {
    version: o.version,
    meta: { ...m, agent: o.ref.agent, id: o.ref.id },
    root: row(o.h.root),
    stats: {
      turns: turns.length,
      llm: g.llm,
      tool: g.tool,
      agent: g.agent,
      errors: g.errors,
      quickHooks: [...o.h.root.walk()].filter(isFastHook).length,
      llmTime: g.llmTime,
      toolTime: g.toolTime,
      tokIn: g.tokens.input + g.tokens.cacheRead + g.tokens.cacheWrite,
      tokOut: g.tokens.output,
      models: [...g.models].map(([k, n]) => ({ model: k, n })),
      byTool: [...g.byTool].sort((a, b) => b[1].total - a[1].total).slice(0, 25).map(([name, t]) => ({ name, n: t.n, err: t.err, total: t.total, max: t.max, p50: [...t.durs].sort((a, b) => a - b)[Math.floor(t.durs.length / 2)] ?? 0 }))
    },
    maxTurn,
    turns: turns.map((t) => ({ id: t.id, index: t.attrs.index, label: promptLabel(t.attrs.prompt ?? "", 120), start: t.subtreeStart(), dur: spanDuration(t), errors: aggregate(t).errors, open: [...t.walk()].some((x) => x.open) })),
    lastWrite: o.h.lastWrite()
  };
}
function children(input) {
  const o = get(input.agent, input.id);
  const sp = input.span === o.h.root.id ? o.h.root : o.byId.get(input.span);
  if (!sp)
    throw Object.assign(new Error("unknown span"), { code: "not_found" });
  const offset = input.offset ?? 0;
  const limit = Math.min(input.limit ?? 800, 2000);
  const list = kidsOf(sp, !!input.hooks);
  const rows = list.slice(offset, offset + limit).map((c) => row(c, !!input.hooks));
  return { span: sp.id, total: list.length, offset, rows, version: o.version };
}
function wire(cards, o, sp) {
  let n = 0;
  return cards.map((c) => ({
    title: c.title,
    tone: c.tone,
    blocks: c.blocks.map((b) => {
      if (b.k !== "image")
        return b;
      const key = `${sp.id}#${n++}`;
      o.images.set(key, b.img);
      return { k: "image", key, mime: b.img.mime, bytes: Math.floor(b.img.b64.length * 3 / 4) };
    })
  }));
}
function fit(cards) {
  let size2 = JSON.stringify(cards).length;
  while (size2 > MAX_ANSWER) {
    let big = null;
    let bigLen = 0;
    for (const c of cards)
      for (const b of c.blocks) {
        const key = b.k === "diff" ? "diff" : "text";
        const v = b[key];
        if (typeof v === "string" && v.length > bigLen)
          big = { b, key }, bigLen = v.length;
      }
    if (!big || bigLen < 2000)
      break;
    const keep = Math.max(1000, bigLen - (size2 - MAX_ANSWER) - 2000);
    big.b[big.key] = big.b[big.key].slice(0, keep) + `
… [${(bigLen - keep).toLocaleString()} more characters not sent to the panel]`;
    if (big.key === "diff")
      Object.assign(big.b, { k: "code", text: big.b.diff, lang: "diff" });
    size2 = JSON.stringify(cards).length;
  }
  return cards;
}
function detail(input) {
  const o = get(input.agent, input.id);
  const sp = input.span === o.h.root.id ? o.h.root : o.byId.get(input.span);
  if (!sp)
    throw Object.assign(new Error("unknown span"), { code: "not_found" });
  const cards = input.tab === "json" ? [{ title: "Observation", blocks: [{ k: "code", text: observationJson(sp, null, !!input.full), lang: "json" }] }] : wire(observationCards(sp, null, !!input.full), o, sp);
  const turn = sp.turn();
  let breakdown = null;
  if (sp.kind === "turn" || sp.kind === "agent" || sp.kind === "session") {
    const g = aggregate(sp);
    breakdown = {
      wall: spanDuration(sp),
      llmTime: g.llmTime,
      toolTime: g.toolTime,
      llm: g.llm,
      tool: g.tool,
      tokens: g.tokens,
      models: [...g.models].map(([model, n]) => ({ model, n })),
      byTool: [...g.byTool].sort((a, b) => b[1].total - a[1].total).slice(0, 12).map(([name, t]) => ({ name, n: t.n, err: t.err, total: t.total, max: t.max }))
    };
  }
  return {
    breakdown,
    node: row(sp),
    turnIndex: turn?.attrs.index ?? null,
    offset: turn && sp !== turn && sp.start != null && turn.start != null ? sp.start - turn.start : null,
    cards: fit(cards),
    version: o.version
  };
}
function reveal(input) {
  const o = get(input.agent, input.id);
  const hooks = !!input.hooks;
  const found = o.byId.get(input.span);
  if (!found)
    return { path: [], kids: [], select: null };
  const sp = shownAs(found, hooks);
  const chain = [];
  for (let a = sp.parent;a; a = a.parent)
    if (shownAs(a, hooks) === a)
      chain.unshift(a);
  const kids = chain.map((a) => {
    const list = kidsOf(a, hooks);
    return { span: a.id, total: list.length, rows: list.slice(0, 800).map((c) => row(c, hooks)) };
  });
  return { path: chain.map((a) => a.id), kids, select: sp.id, version: o.version };
}
function image(input) {
  const o = get(input.agent, input.id);
  let img = o.images.get(input.key);
  if (!img) {
    const spanId = input.key.slice(0, input.key.lastIndexOf("#"));
    const sp = o.byId.get(spanId) ?? (spanId === o.h.root.id ? o.h.root : undefined);
    if (sp)
      wire(observationCards(sp, null, false), o, sp);
    img = o.images.get(input.key);
  }
  if (!img)
    throw Object.assign(new Error("unknown image"), { code: "not_found" });
  const offset = input.offset ?? 0;
  return { mime: img.mime, total: img.b64.length, offset, chunk: img.b64.slice(offset, offset + IMAGE_CHUNK) };
}
function poll(input) {
  const o = get(input.agent, input.id);
  const lw = o.h.lastWrite();
  let changed = false;
  if (lw !== o.lastWrite) {
    o.lastWrite = lw;
    if (o.h.poll()) {
      o.version++;
      index(o);
      changed = true;
    }
  }
  return { version: o.version, changed, lastWrite: lw, live: Date.now() / 1000 - lw < 120 };
}

// src/orca/worker.ts
import { mkdirSync, readFileSync as readFileSync9, writeFileSync } from "node:fs";
import { homedir as homedir11 } from "node:os";
import { join as join10 } from "node:path";
var STATE_DIR = join10(homedir11(), ".config", "atrace");
var STATE = join10(STATE_DIR, "orca-panel.json");
function getState() {
  try {
    return JSON.parse(readFileSync9(STATE, "utf8"));
  } catch {
    return {};
  }
}
function setState(input) {
  const clean = {
    session: input?.session && typeof input.session.agent === "string" && typeof input.session.id === "string" ? { agent: input.session.agent, id: input.session.id } : null,
    selected: typeof input?.selected === "string" ? input.selected.slice(0, 500) : null,
    follow: !!input?.follow,
    detail: !!input?.detail
  };
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE, JSON.stringify(clean));
  return clean;
}
function guard(fn) {
  return async (input) => {
    try {
      return JSON.parse(JSON.stringify(fn(input ?? {}) ?? null));
    } catch (e) {
      throw Object.assign(new Error(e?.message ?? String(e)), { code: e?.code ?? "atrace_error" });
    }
  };
}
function activate(orca) {
  orca.panels.handle("sessions.list", guard(listSessions));
  orca.panels.handle("trace.open", guard(openTrace));
  orca.panels.handle("trace.children", guard(children));
  orca.panels.handle("trace.detail", guard(detail));
  orca.panels.handle("trace.image", guard(image));
  orca.panels.handle("trace.reveal", guard(reveal));
  orca.panels.handle("trace.poll", guard(poll));
  orca.panels.handle("ui.state.get", guard(getState));
  orca.panels.handle("ui.state.set", guard(setState));
  orca.panels.handle("follow.candidates", async () => {
    const r = await orca.host.call("agents.list", {});
    const known = new Set(listSessions().sessions.map((s) => s.id));
    return JSON.parse(JSON.stringify((r?.agents ?? []).map((a) => ({ title: a.title, agent: a.agent, state: a.state, sessionId: a.sessionId ?? null, readable: !!a.sessionId && known.has(a.sessionId) }))));
  });
  orca.panels.handle("runtime.info", guard(() => ({ node: process.version, platform: process.platform })));
}
export {
  activate as default
};
