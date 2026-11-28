/** Paint atrace's own dark background instead of leaving the terminal's. */
export function useSolidBackground() {
  T.bg = SOLID.bg
  T.panel = SOLID.panel
}

/** Dark, neutral observability palette (zinc greys + muted type badges), in the spirit of Langfuse's trace view. */
/** The solid background, for --solid-bg; by default the terminal's own background shows through. */
export const SOLID = { bg: "#09090b", panel: "#0c0c0e" }

export const T = {
  bg: "transparent",
  panel: "transparent",
  card: "#111114",
  code: "#0a0a0c",
  border: "#27272a",
  borderFocus: "#52525b",
  sel: "#1c1c21",
  selLane: "#18181c",
  hover: "#141417",
  text: "#d4d4d8",
  bright: "#fafafa",
  muted: "#a1a1aa",
  faint: "#52525b",
  ghost: "#3f3f46",
  accent: "#60a5fa",
  lane: "#0f0f12",
  laneTick: "#1a1a1e",
  pill: "#18181b",
  error: "#f87171",
  errorBg: "#450a0a",
  warn: "#fbbf24",
  warnBg: "#422006",
  ok: "#4ade80",
  live: "#4ade80",
  // kept for code that colors by kind
  llm: "#d8b4fe",
  server: "#f0abfc",
  tool: "#fdba74",
  agent: "#f9a8d4",
  hook: "#5eead4",
  event: "#86efac",
  turn: "#93c5fd",
}

/** Observation types, Langfuse-style. */
export const TYPE: Record<string, { label: string; fg: string; bg: string }> = {
  session: { label: "TRACE", fg: "#e4e4e7", bg: "#27272a" },
  turn: { label: "SPAN", fg: "#93c5fd", bg: "#172554" },
  llm: { label: "GENERATION", fg: "#d8b4fe", bg: "#3b0764" },
  server: { label: "TOOL", fg: "#f0abfc", bg: "#4a044e" },
  tool: { label: "TOOL", fg: "#fdba74", bg: "#431407" },
  agent: { label: "AGENT", fg: "#f9a8d4", bg: "#500724" },
  hook: { label: "SPAN", fg: "#5eead4", bg: "#042f2e" },
  event: { label: "EVENT", fg: "#86efac", bg: "#052e16" },
}

/** Short badge text for dense tree rows (fixed width). */
export const SHORT: Record<string, string> = {
  session: "TRACE", turn: "SPAN", llm: "GEN", server: "TOOL", tool: "TOOL", agent: "AGENT", hook: "HOOK", event: "EVENT",
}

export const KIND_COLOR: Record<string, string> = Object.fromEntries(Object.entries(TYPE).map(([k, v]) => [k, v.fg]))
export const KIND_LABEL: Record<string, string> = Object.fromEntries(Object.entries(TYPE).map(([k, v]) => [k, v.label]))
export const KIND_ICON: Record<string, string> = { turn: "◆", llm: "●", server: "◇", tool: "▸", agent: "◎", hook: "⚑", event: "·", session: "■" }
