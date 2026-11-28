/** Which agent Follow shows: the pinned one if it's still there, else a working agent, else the most recently changed. */
export interface FollowAgent { sessionId?: string | null; state?: string; stateStartedAt?: number; title?: string | null; agent?: string | null }
export function pickFollow<T extends FollowAgent>(agents: T[], pinned: string | null): T | undefined {
  const withSession = agents.filter((a) => a.sessionId)
  const rank = (a: T) => (a.state === "working" ? 2e15 : 0) + (a.stateStartedAt ?? 0)
  return (pinned ? withSession.find((a) => a.sessionId === pinned) : undefined) ?? [...withSession].sort((a, b) => rank(b) - rank(a))[0]
}
