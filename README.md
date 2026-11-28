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

## Supported agents

| agent | reads | LLM call timing | tool timing | tokens | subagents |
|---|---|---|---|---|---|
| Claude Code | `~/.claude/projects/**.jsonl` | exact (`api-request`) | exact | ✓ | ✓ (incl. forks) |
| Codex | `~/.codex` rollouts (`.jsonl`/`.zst`) + `state_5.sqlite` | inferred from inputs | exact on 0.147+ | ✓ | ✓ (thread spawn) |
| OpenCode | `opencode.db` (v2 + legacy tables) | exact | exact | ✓ | ✓ (child sessions) |
| Cursor CLI | `~/.cursor/chats/*/*/store.db` (protobuf blobs) | inferred from steps | exact on newer builds | — | ✓ (Task) |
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
`H` all hooks · `esc` back. The mouse works for clicking (rows, Tree/Timeline, sidebar) and scrolling.

## Development

```
bun install
bun test                      # chunked-tail == whole-file parse
bun test/verify-all.ts        # parse every session on this machine, check invariants
bun test/verify-blocks.ts     # build every observation panel: no exceptions, valid diffs, no image bytes in JSON
bun test/snap-span.tsx out.json claude <id> Edit 0   # render one observation panel headlessly
bun test/snap.tsx out/ <id> e j j snap:name     # headless frames (KITTY=1 for kitty keys)
uv run test/render.py out/*.json                # frames → PNG
```

## Orca plugin

`orca-plugin/` is the same viewer as an [Orca](https://www.onorca.dev) sidebar panel ("Agent traces").
A Node worker (`src/orca/worker.ts` → `orca-plugin/dist/worker.mjs`) runs the same adapters under Orca's
Node and answers the panel in pages under Orca's 1 MiB limit; the panel (`src/orca/panel/app.ts` →
`orca-plugin/panel/app.js`) is an HTML page styled from Orca's theme variables, with highlight.js, HTML diffs
and full-resolution images. It reopens on the last session you viewed and polls live sessions.

```
bun run build:orca                                   # rebuild dist/worker.mjs and panel/app.js
orca plugin dev load orca-plugin --json              # load it (asks for approval the first time)
orca plugin open local.atrace --panel traces --json  # show it
bun test/verify-service.ts                           # largest worker answer over every span (must stay < 1 MiB)
```
