/** Tiny DOM helpers for the browser surfaces. Text is only ever inserted as text nodes. */
export type El = HTMLElement
export type Kid = Node | string | null | undefined | false

export function h(tag: string, attrs: Record<string, any> = {}, ...kids: Kid[]): El {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue
    if (k === "class") el.className = v
    else if (k === "style" && typeof v === "object") for (const [p, val] of Object.entries(v)) el.style.setProperty(p, String(val))
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v)
    else el.setAttribute(k, v === true ? "" : String(v))
  }
  for (const c of kids) if (c != null && c !== false) el.append(typeof c === "string" ? document.createTextNode(c) : c)
  return el
}

export function put(el: El | null, ...kids: Kid[]) {
  el?.replaceChildren(...(kids.filter((k) => k != null && k !== false) as (Node | string)[]))
}

// static icon paths (24×24, stroked); never built from transcript data
const ICON: Record<string, string> = {
  back: "M15 18l-6-6 6-6",
  model: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z",
  shell: "M4 17l6-5-6-5M12 19h8",
  read: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 13h8M8 17h5",
  edit: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3",
  web: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18",
  agent: "M12 8V4M8 4h8M5 8h14v11H5zM9 13h.01M15 13h.01M9 17h6",
  plan: "M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2",
  other: "M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z",
  user: "M20 21a8 8 0 0 0-16 0M12 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10z",
  event: "M12 12h.01",
  hook: "M13 2L4 14h7l-1 8 9-12h-7z",
  turn: "M4 12h16M4 6h16M4 18h10",
  session: "M4 6h16M4 12h16M4 18h16",
  chevron: "M9 6l6 6-6 6",
  follow: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  refresh: "M21 12a9 9 0 1 1-2.6-6.4M21 4v5h-5",
}

export function icon(name: string, cls = ""): El {
  const span = h("span", { class: `ic ${cls}`, "aria-hidden": "true" })
  span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ICON[name] ?? ICON.other}"/></svg>`
  return span
}
