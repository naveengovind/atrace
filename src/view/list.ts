/**
 * The session list, shared by surfaces: what counts as live, how search matches, how sessions group by
 * day and what time label each shows. Browser-safe (dates are the viewer's local time).
 */

/** A session written to within this many seconds is "running now". */
export const LIVE_WINDOW_S = 120

export interface ListItem {
  agent: string
  id: string
  title: string
  cwd: string
  updated: number
  agentLabel?: string
}

export const isLive = (s: { updated: number }, now: number) => now - s.updated < LIVE_WINDOW_S

export function matches(s: ListItem, query: string, agent?: string | null): boolean {
  if (agent && s.agent !== agent) return false
  const q = query.trim().toLowerCase()
  return !q || `${s.title} ${s.cwd} ${s.id} ${s.agent} ${s.agentLabel ?? ""}`.toLowerCase().includes(q)
}

function dayGroup(ts: number, now: number): string {
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(new Date(now * 1000)) - start(new Date(ts * 1000))) / 86400000)
  if (days <= 0) return "Today"
  if (days === 1) return "Yesterday"
  if (days < 7) return "Earlier this week"
  if (days < 31) return "Earlier this month"
  return "Older"
}

function ago(ts: number, now: number): string {
  const d = now - ts
  if (d < 60) return "just now"
  if (d < 3600) return `${Math.floor(d / 60)} min ago`
  return `${Math.floor(d / 3600)} h ago`
}

/** Short time label that fits the group it sits in. */
export function whenLabel(ts: number, group: string, now: number): string {
  const d = new Date(ts * 1000)
  if (group === "Running now") return "live"
  if (group === "Today") return ago(ts, now)
  if (group === "Yesterday") return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
  if (group === "Earlier this week") return d.toLocaleDateString("en-US", { weekday: "short" })
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

export interface ListGroup<T> {
  title: string
  live: boolean
  items: { item: T; when: string }[]
}

/** Newest first, grouped: Running now, Today, Yesterday, Earlier this week, Earlier this month, Older. */
export function groupSessions<T extends { updated: number }>(list: T[], now: number): ListGroup<T>[] {
  const groups: ListGroup<T>[] = []
  for (const item of list) {
    const title = isLive(item, now) ? "Running now" : dayGroup(item.updated, now)
    let g = groups[groups.length - 1]
    if (!g || g.title !== title) groups.push((g = { title, live: title === "Running now", items: [] }))
    g.items.push({ item, when: whenLabel(item.updated, title, now) })
  }
  return groups
}
