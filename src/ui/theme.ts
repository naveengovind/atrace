export const T = {
  bg: "#0f111a",
  panel: "#131620",
  turnRow: "#171b28",
  sel: "#2a3352",
  selLane: "#232a45",
  border: "#262b3d",
  borderFocus: "#5a6ea8",
  text: "#c8d3f5",
  bright: "#e4e9ff",
  muted: "#7a82a8",
  faint: "#3f4560",
  accent: "#82aaff",
  lane: "#161a27",
  laneTick: "#1d2233",
  code: "#0b0d14",
  llm: "#c099ff",
  server: "#fca7ea",
  tool: "#65bcff",
  agent: "#ffc777",
  hook: "#4fd6be",
  event: "#636da6",
  turn: "#82aaff",
  error: "#ff757f",
  warn: "#ff966c",
  ok: "#c3e88d",
  live: "#c3e88d",
}

export const KIND_COLOR: Record<string, string> = {
  turn: T.turn, llm: T.llm, server: T.server, tool: T.tool, agent: T.agent, hook: T.hook, event: T.event, session: T.accent,
}

export const KIND_ICON: Record<string, string> = {
  turn: "◆", llm: "●", server: "◇", tool: "▸", agent: "◎", hook: "⚑", event: "·", session: "■",
}

export const KIND_LABEL: Record<string, string> = {
  turn: "TURN", llm: "LLM", server: "SERVER TOOL", tool: "TOOL", agent: "SUBAGENT", hook: "HOOK", event: "EVENT", session: "SESSION",
}
