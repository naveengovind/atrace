# atrace

A terminal trace viewer for coding-agent sessions. It rebuilds a span waterfall
(session → turn → LLM call / tool call / subagent) from the transcripts that agents already
write to disk. It needs no hooks, no OpenTelemetry and no server, works on past sessions, and
follows live ones. Built with TypeScript + [OpenTUI](https://github.com/anomalyco/opentui) on Bun.

```
atrace                  browse sessions from every agent (tab / 0-9 to filter by agent)
atrace <id-prefix>      open one session        atrace -l -f   newest session, follow live
atrace --list           list sessions           atrace -a codex,cursor   limit to some agents
atrace --dump <id>      span tree as text       atrace --json <id>       span tree as JSON
```

## Install

```
bun install -g github:naveengovind/atrace
atrace update        # later: move to the latest version (atrace update --check only looks)
```

Needs [Bun](https://bun.sh) (it runs the TypeScript directly). To read agents on another machine, install
it there and run it in that machine's terminal: transcripts are read where they are written.

## Supported agents

| agent | reads | LLM call timing | tool timing | tokens | subagents |
|---|---|---|---|---|---|
| Claude Code | `~/.claude/projects/**.jsonl` | exact (`api-request`) | exact | ✓ | ✓ (incl. forks) |
| Codex | `~/.codex` rollouts (`.jsonl`/`.zst`) + `state_5.sqlite` | inferred from inputs | exact on 0.147+ | ✓ | ✓ (thread spawn) |
| OpenCode | `opencode.db` (v2 + legacy tables) | exact | exact | ✓ | ✓ (child sessions) |
| Cursor CLI | `~/.cursor/chats/*/*/store.db` (protobuf blobs) | inferred from steps | exact on newer builds | — | ✓ (Task) |
| Grok Build | `~/.grok/agent-host/sessions/*/session.sqlite` (Cursor's agent format; `GROK_HOME`) | inferred from steps, matched to Grok's per-turn call count | exact | per turn | ✓ (child sessions) |
| Antigravity CLI | `~/.gemini/antigravity-cli/conversations/*.db` | exact | exact | ✓ | schema only |
| Gemini CLI | `~/.gemini/tmp/*/chats/*.json` | inferred | not recorded | ✓ (lower bound) | — |
| Pi | `~/.pi/agent/sessions/**.jsonl` (active branch) | exact | start inferred | ✓ | — |
| Factory Droid | `~/.factory/sessions/**.jsonl` | inferred | exact | — | — |
| Goose | `sessions.db` | inferred (1 s precision) | inferred | when recorded | — |

Each session's header shows format caveats, such as "Gemini CLI doesn't record tool calls".
Not supported: Codex 2025-08 rollouts (no timestamps), OpenCode 0.3.x JSON files, the
Antigravity IDE's encrypted `.pb` files, and Cursor's 2025 store layout.

## How it works

```
adapters/<agent>.ts  ──translate──▶  core/builder.ts (TraceBuilder)  ──▶  core/span.ts (Span tree)  ──▶  ui/
 (one per format)       prompt / llm / toolCall / toolResult /           turn detection, nesting,
                        hook / note / turnEnd / interrupt                 timing rules, subagent links
```

Every adapter only maps its agent's records onto the builder's normalized events. Turn
boundaries, span nesting, idle detection, interrupt handling and live updates are shared code.
Adding an agent means writing a `discover()` (cheap listing) and an `open()` that feeds the builder.

Live sessions: append-only JSONL is tailed by byte offset (`JsonlTail`, which is safe for splits
inside a multi-byte character). Formats that rewrite files, and databases, are re-parsed when a
change stamp moves.

Databases belonging to other programs are opened so that atrace never creates files next to them
(`core/sqlite.ts`). With WAL and its `-shm` present: a normal read-only open. With WAL but no
`-shm`: the WAL is replayed into an in-memory copy. Otherwise: `immutable=1`.

### One UI spec, many surfaces

```
Span tree ──▶ view/ (builders) ──▶ UI spec (plain JSON) ──▶ surfaces/
              tree   which spans are rows        RowSpec, RunSpec,        dom   → any web surface
              rows   labels, status, timing      DetailSpec: sections     ui/   → terminal app (OpenTUI)
              detail sections, facts, blocks    of typed blocks          text  → --spec, fallback for all
```

Everything about *what* to show is decided once, in `src/view`: which spans are rows (quick hooks
hidden, a subagent folded into the tool that started it), each row's words and status, and each
step's title, facts and sections (Reasoning, Response, Tool calls, What it received, Command, Change,
Output, Prompt, Where the time went, Details). Surfaces only translate the spec into their medium.
The schema is `src/view/spec.ts`: JSON only, no colors or key bindings (tones, icons, languages and
paths instead), actions as data, sections switched on by `id`.

- **Add a surface:** render `RunSpec`, `RowSpec` and `DetailSpec`. Start from `view/text.ts` (the
  reference translation, ~70 lines) or `surfaces/dom/render.ts` for anything with a DOM. Use the
  tree model in `view/tree.ts` for expansion, and `blockText()` for any block kind you don't draw yet.
- **Add a block kind:** add it to `Block` in `spec.ts`, then `view/text.ts` and `view/validate.ts`.
  The other surfaces use exhaustive switches, so they fail to compile until they handle it.
- **Check it:** `bun test/verify-spec.ts` builds every span of every session twice and checks the
  specs are identical, survive a JSON round-trip and validate. `atrace --spec <id>` prints a run as
  text (`--json` for the raw spec, `--span <id>` for one step).

## Keys

The layout follows Langfuse-style trace views: TRACE → SPAN (turn) → GENERATION / TOOL / AGENT / EVENT
observations on the left, with the selected observation on the right (header pills,
Preview/JSON tabs, Input / Output / Metadata cards; generations show chat-style role cards).

Tool calls are formatted by what they do, not dumped as JSON: shell commands as `$ cmd` with output,
file reads with real line numbers and syntax highlighting, writes as the file, edits/patches as diffs
(using the agent's recorded patch when there is one), todo lists as checklists, subagent prompts and
replies as rendered markdown. Shell commands are highlighted as bash, and heredoc bodies are split out and
highlighted as the language they're written to (`cat > x.tsx <<EOF`, `python3 - <<EOF`, `sqlite3 … <<SQL`).
Syntax highlighting uses OpenTUI's tree-sitter grammars for TS/TSX/JS/Markdown/Zig and highlight.js
(via lowlight) for ~35 more languages: bash, python, go, rust, sql, yaml, json, ruby, c/c++, java, …

Images in prompts and tool results, and images referenced by path (`[Image: source: /path.png]`), are drawn
inline with the kitty graphics protocol when the terminal supports it (Ghostty, kitty, WezTerm) and with
block characters otherwise. `i` cycles auto / blocks / kitty, `p` opens the images full size in the system viewer.

`↑↓/jk` move · `⏎/space` fold · `←→/hl` collapse/expand · `t` Tree ⇄ Timeline · `v` Preview ⇄ JSON ·
`e`/`E` expand turn/all · `c` collapse · `z`/`x` zoom in/out · `/` search (names, inputs, outputs,
thinking), `n`/`N` · `tab` focus detail · `o` full-screen detail · `s` stats · `f` follow live ·
`H` all hooks · `d` row lines (turns and model calls use up to 3, 2 or 1) · `esc` back. It paints its own dark background. `--transparent` (or `ATRACE_BG=transparent`) uses your terminal's instead, with colors taken from the terminal: it asks for the terminal's foreground, background and ANSI palette at start (and again when the terminal switches light/dark), so text uses your text color, greys and tints are mixed from your background, and accents use your theme's colors. The mouse works for clicking (rows, Tree/Timeline, sidebar) and scrolling.

## Development

```
bun install
bun test                      # chunked-tail parsing, DOM surface, every block kind
bun test/verify-all.ts        # parse every session on this machine, check invariants
bun test/verify-spec.ts       # every step's spec: deterministic, plain JSON, valid, renders as text
bun test/verify-tree.ts       # carets match what expanding shows; every row reachable from the root
bun test/verify-blocks.ts     # every step's detail: no exceptions, valid diffs, no image bytes in JSON
bun test/snap-span.tsx out.json claude <id> Edit 0   # render one observation panel headlessly
bun test/snap.tsx out/ <id> e j j snap:name     # headless frames (KITTY=1 for kitty keys)
uv run test/render.py out/*.json                # frames → PNG
```
