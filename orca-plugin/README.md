# atrace for Orca

A sidebar panel that shows agent sessions as traces: turns, model calls, tool calls and subagents with
timing, tokens, formatted inputs and outputs (syntax highlighting, diffs, images).

Built from `~/Developer/atrace` (`bun run build:orca`). Do not edit `dist/` or `panel/app.js` by hand.

The worker only reads agent session files on this machine (`~/.claude`, `~/.codex`,
`~/.local/share/opencode`, `~/.cursor/chats`, `~/.gemini`, `~/.pi`, `~/.factory`, `~/.local/share/goose`).
Databases are opened read-only and never modified; nothing leaves the machine.
