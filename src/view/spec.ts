/**
 * The UI spec: what to show, independent of where. Builders in src/view turn spans into these specs;
 * each surface (terminal app, plain text, a web page, and any added later) translates a spec into its own
 * output and nothing else, so layout decisions live here once.
 *
 * Rules for this file:
 * - Plain JSON only (strings, numbers, booleans, arrays, objects): specs cross process boundaries.
 * - No surface vocabulary: no colors, no CSS classes, no key bindings, no grammar names. Use tones, icons,
 *   languages and file paths, and let each surface map them.
 * - Actions are data ({ do: "select", span }), never functions.
 * - Sections are identified by `id`; surfaces switch on ids, never on titles.
 * - Adding a block kind: add it to `Block`, teach the text surface (the fallback every surface uses for
 *   kinds it doesn't know), then the other surfaces; their exhaustive switches fail to compile until then.
 * - Bump SPEC_VERSION when a change would break a surface built against the previous version.
 */
import type { SpanKind } from "../core/span"

export const SPEC_VERSION = 1

// ------------------------------------------------------------------ vocabulary

/** Meaning, not color: surfaces pick the color. */
export type Tone = "default" | "muted" | "accent" | "good" | "warn" | "bad"

/** What a row or link is, for its icon. */
export type Icon = "model" | "shell" | "read" | "edit" | "search" | "web" | "agent" | "plan" | "other" | "hook" | "event" | "user" | "turn" | "session"

/** Something the person can do from a spec element; the surface decides how (click, key, link). */
export type Action =
  | { do: "select"; span: string } // show another step
  | { do: "expand" } // load this step's detail without size limits

// ------------------------------------------------------------------ blocks

export interface Fact {
  label: string
  value: string
  tone?: Tone
}

export type Block =
  /** prose written in markdown (model replies, prompts) */
  | { k: "markdown"; text: string; tone?: Tone; italic?: boolean }
  /** a plain paragraph */
  | { k: "text"; text: string; tone?: Tone; italic?: boolean }
  /** source, output or a command. `lang` is a common language id (typescript, bash, json, …); `path` helps pick one. */
  | { k: "code"; text: string; lang?: string; path?: string; lineNumbers?: boolean; firstLine?: number; wrap?: boolean; prompt?: string; tone?: Tone }
  /** a unified diff (one file) */
  | { k: "diff"; patch: string; path?: string; lang?: string; lineNumbers: boolean }
  /** label / value pairs */
  | { k: "facts"; rows: Fact[] }
  /** an image; its bytes travel separately (see DetailBuild.assets) */
  | { k: "image"; asset: string; mime: string; bytes: number }
  /** a checklist */
  | { k: "todo"; items: { text: string; state: "done" | "doing" | "todo" }[] }
  /** a list of things that open another step (a model call's tool calls) */
  | { k: "links"; items: { label: string; detail: string; tone?: Tone; action?: Action }[] }
  /** a slash command the person typed */
  | { k: "command"; name: string; args: string }
  /** a small heading inside a section: "Modified ~/a.ts", "Heredoc → x.css" */
  | { k: "heading"; text: string; detail?: string; tone?: Tone }
  /** collapsible group (pasted text, context the agent added, one input to a model call) */
  | { k: "fold"; title: string; open: boolean; tone?: Tone; blocks: Block[] }
  /** proportional bars (where the time went) */
  | { k: "bars"; note?: string; rows: { label: string; count: number; value: number; display: string; failed?: number; icon: Icon }[] }
  /** content was cut to keep the preview small */
  | { k: "more"; hidden: number; unit: "lines" | "characters"; action: Action }

export type BlockKind = Block["k"]

// ------------------------------------------------------------------ detail of one step

export type SectionId =
  | "reasoning" | "response" | "calls" | "error" | "context" // model call
  | "input" | "output" // tool call
  | "prompt" | "final" | "breakdown" // turn / subagent / session
  | "hook" | "message" | "meta" | "raw"

export interface Section {
  id: SectionId
  title: string
  note?: string
  tone?: Tone
  /** "none": always shown; "open" / "closed": collapsible, starting that way */
  collapse: "none" | "open" | "closed"
  blocks: Block[]
}

export interface DetailSpec {
  v: typeof SPEC_VERSION
  type: "detail"
  span: { id: string; kind: SpanKind }
  title: string
  subtitle?: string
  facts: Fact[]
  sections: Section[]
  /** sections were cut; an "expand" action shows everything */
  truncated: boolean
}

// ------------------------------------------------------------------ rows of the tree

export interface RowSpec {
  id: string
  kind: SpanKind
  icon: Icon
  /** how the label reads: the model's words, its thinking, a tool action, a quiet event … */
  style: "say" | "thinking" | "quiet" | "action" | "turn" | "event" | "session"
  /** main words: what the model said, the tool's name, "Turn 3" */
  label: string
  /** secondary words: the tool's argument, the turn's prompt, the model name */
  detail?: string
  /** tag after the label (e.g. "subagent") */
  tag?: string
  status?: { kind: "running" | "failed"; text: string }
  diff?: { add: number; del: number }
  /** rows under this one (what expanding shows) */
  kids: number
  /** timing in epoch seconds, for lanes and strips; display text is pre-formatted */
  start: number | null
  end: number | null
  dur: number | null
  durText: string
  /** the model call that requested this tool call (surfaces may group them) */
  llm?: string
  tokens?: { in: number; out: number }
  model?: string
  /** turn / subagent / session counts */
  counts?: { steps: number; tools: number; errors: number }
  index?: number
}

// ------------------------------------------------------------------ a whole run

export interface TurnMark {
  id: string
  index: number
  label: string
  start: number | null
  dur: number | null
  failed: boolean
  running: boolean
}

export interface RunSpec {
  v: typeof SPEC_VERSION
  type: "run"
  title: string
  agent: { id: string; label: string; color: string }
  cwd?: string
  branch?: string
  /** one sentence: "19 model calls and 17 tool calls over 2m 15s. 2 failures." */
  summary: string
  /** caveats about what the agent records */
  notes: string[]
  turns: TurnMark[]
  quickHooks: number
  root: RowSpec
}
