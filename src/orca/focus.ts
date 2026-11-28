/** The focused pane in an Orca terminal layout (`orca terminal list --include-visual-layouts`). Pure. */

export interface Pane {
  tabId: string
  leafId: string
  /** how Orca names a pane in agent records: `${tabId}:${leafId}` */
  paneKey: string
  title: string | null
}

/** The active tab's active pane in a workspace's terminal layout. */
export function activePane(layout: any): Pane | null {
  const groups: any[] = []
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return
    if (n.type === "group") groups.push(n)
    for (const v of Object.values(n)) if (v && typeof v === "object") walk(v)
  }
  walk(layout.root)
  const g = groups.find((x) => x.active === true || x.focused === true) ?? groups[0]
  const tab = g?.tabs?.find((t: any) => t.tabId === g.activeTabId)
  if (!tab) return null
  const leafId = tab.activeLeafId
  let title: string | null = null
  const find = (n: any) => {
    if (!n || typeof n !== "object") return
    if (n.leafId === leafId && n.type === "terminal") title = n.title ?? null
    for (const v of Object.values(n)) if (v && typeof v === "object") find(v)
  }
  find(tab.panes)
  return { tabId: tab.tabId, leafId, paneKey: `${tab.tabId}:${leafId}`, title }
}
