/**
 * DOM surface: translates specs (src/view/spec.ts) into HTML elements. Any browser-based surface can use
 * it (the Orca panel today); the host supplies a context for what only it can do: run actions, fetch
 * image bytes, and optionally draw diffs with a richer renderer. Styling lives with the host (CSS classes).
 */
import hljs from "highlight.js/lib/common"
import type { Action, Block, DetailSpec, Fact, RowSpec, Section, Tone } from "../../view/spec"
import { blockText } from "../../view/text"
import { h, icon, type El, type Kid } from "./h"

export interface DomCtx {
  /** do what an action asks (select another step, load the full detail) */
  act(a: Action): void
  /** fill `img` with the asset's bytes; update `caption` when loaded or failed */
  image(asset: string, img: HTMLImageElement, caption: El): void
  /** draw a diff into `host` with a richer renderer; return false (or throw) to use the built-in one */
  diff?(host: El, b: Extract<Block, { k: "diff" }>): boolean
}

const TONE: Record<Tone, string> = { default: "", muted: "muted", accent: "c-accent", good: "c-ok", warn: "c-warn", bad: "c-bad" }
const tone = (t?: Tone) => (t ? TONE[t] : "")

// ------------------------------------------------------------------ code, markdown

function codeEl(text: string, lang?: string): El {
  const code = h("code", {})
  if (lang && hljs.getLanguage(lang) && text.length < 400_000) code.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
  else code.textContent = text
  return code
}

function codeBlock(b: Extract<Block, { k: "code" }>): El {
  const lines = b.text.split("\n")
  const gutter = b.lineNumbers
    ? h("span", { class: "gutter", "aria-hidden": "true" }, lines.map((_, i) => String(i + (b.firstLine ?? 1))).join("\n"))
    : b.prompt ? h("span", { class: "gutter prompt", "aria-hidden": "true" }, b.prompt) : null
  const bad = b.tone === "bad"
  return h("pre", { class: `code ${b.wrap ? "wrap" : ""} ${bad ? "bad" : ""}` }, gutter, bad ? h("code", {}, b.text) : codeEl(b.text, b.lang))
}

function plainDiff(b: Extract<Block, { k: "diff" }>): El {
  const out = h("div", { class: "diff", role: "table" })
  let o = 0, n = 0
  for (const line of b.patch.split("\n")) {
    if (/^(---|\+\+\+|diff |index )/.test(line)) continue
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (m) {
      o = Number(m[1]); n = Number(m[2])
      if (out.childElementCount) out.append(h("div", { class: "d-gap" }, "⋯"))
      continue
    }
    if (!line) continue
    const sign = line[0]
    const kind = sign === "+" ? "d-add" : sign === "-" ? "d-del" : "d-same"
    const ln = b.lineNumbers ? (sign === "+" ? n++ : sign === "-" ? o++ : (o++, n++)) : ""
    out.append(h("div", { class: `d-line ${kind}` }, h("span", { class: "d-num" }, String(ln)), h("span", { class: "d-sign" }, sign === " " ? "" : sign === "-" ? "−" : "+"), codeEl(line.slice(1), b.lang)))
  }
  return out
}

/** Minimal markdown: always text nodes; fences, headings, lists, quotes, inline code/bold/italic. */
export function markdown(src: string): El {
  const root = h("div", { class: "md" })
  const lines = src.replace(/\r/g, "").split("\n")
  const inline = (s: string): Node[] => {
    const out: Node[] = []
    let last = 0
    for (const m of s.matchAll(/(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<![*\w])\*[^*\n]+\*(?!\w))/g)) {
      if (m.index! > last) out.push(document.createTextNode(s.slice(last, m.index)))
      const t = m[0]
      out.push(t.startsWith("`") ? h("code", { class: "icode" }, t.slice(1, -1)) : t.startsWith("**") ? h("strong", {}, ...inline(t.slice(2, -2))) : h("em", {}, ...inline(t.slice(1, -1))))
      last = m.index! + t.length
    }
    if (last < s.length) out.push(document.createTextNode(s.slice(last)))
    return out
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const fence = line.match(/^\s*```([\w+-]*)\s*$/)
    if (fence) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) body.push(lines[i++]!)
      i++
      root.append(h("pre", { class: "code" }, codeEl(body.join("\n"), fence[1] || undefined)))
    } else if (/^#{1,6}\s/.test(line)) {
      root.append(h("h4", {}, ...inline(line.replace(/^#{1,6}\s+/, ""))))
      i++
    } else if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const list = h(/^\s*\d+\./.test(line) ? "ol" : "ul", {})
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i]!)) {
        let item = lines[i++]!.replace(/^\s*([-*+]|\d+\.)\s+/, "")
        // a wrapped item continues on indented lines that aren't items themselves
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]!) && !/^\s*([-*+]|\d+\.)\s+/.test(lines[i]!)) item += " " + lines[i++]!.trim()
        list.append(h("li", {}, ...inline(item)))
      }
      root.append(list)
    } else if (/^\s*>/.test(line)) {
      const q: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i]!)) q.push(lines[i++]!.replace(/^\s*>\s?/, ""))
      root.append(h("blockquote", {}, ...inline(q.join("\n"))))
    } else if (!line.trim()) i++
    else {
      const para: string[] = []
      while (i < lines.length && lines[i]!.trim() && !/^\s*(```|#{1,6}\s|[-*+]\s|\d+\.\s|>)/.test(lines[i]!)) para.push(lines[i++]!)
      root.append(h("p", {}, ...inline(para.join("\n"))))
    }
  }
  return root
}

function lightbox(src: string) {
  const close = () => box.remove()
  const box = h("div", { class: "lightbox", role: "dialog", "aria-label": "Image", onclick: close }, h("img", { src, alt: "" }))
  document.addEventListener("keydown", function esc(e) { if (e.key === "Escape") { close(); document.removeEventListener("keydown", esc) } })
  document.body.append(box)
}

/** Body facts are a two-column grid of dt/dd; header facts are labeled tiles (each pair wrapped). */
function facts(rows: Fact[], cls: "facts" | "head-facts" = "facts"): El {
  return cls === "facts"
    ? h("dl", { class: cls }, ...rows.flatMap((r) => [h("dt", {}, r.label), h("dd", { class: tone(r.tone) }, r.value)]))
    : h("dl", { class: cls }, ...rows.map((r) => h("div", {}, h("dt", {}, r.label), h("dd", { class: tone(r.tone) }, r.value))))
}

// ------------------------------------------------------------------ blocks

/** One block. `where` is the section it sits in (folds in "What it received" are list items, not boxes). */
export function renderBlock(b: Block, ctx: DomCtx, where?: Section["id"]): El {
  switch (b.k) {
    case "markdown": {
      const el = h("div", { class: b.italic && b.tone === "muted" ? "reasoning" : tone(b.tone) }, markdown(b.text))
      return el
    }
    case "text":
      return h("p", { class: `plain ${b.italic ? "it" : ""} ${tone(b.tone)}` }, b.text)
    case "code":
      return codeBlock(b)
    case "diff": {
      if (ctx.diff) {
        const host = h("div", { class: "pierre" })
        try {
          if (ctx.diff(host, b)) return host
        } catch (e) {
          console.warn("diff renderer failed; using the built-in view", e)
        }
      }
      return plainDiff(b)
    }
    case "facts":
      return facts(b.rows)
    case "image": {
      const cap = h("p", { class: "cap" }, `${b.mime}, ${Math.round(b.bytes / 1024)} KB`)
      const img = h("img", { class: "img", alt: "Image from the transcript" }) as HTMLImageElement
      img.addEventListener("click", () => img.src && lightbox(img.src))
      ctx.image(b.asset, img, cap)
      return h("figure", { class: "image" }, img, cap)
    }
    case "todo":
      return h("ul", { class: "todo" }, ...b.items.map((t) => h("li", { class: t.state === "todo" ? "" : t.state }, h("span", { class: "box", "aria-hidden": "true" }), t.text)))
    case "links":
      return h("ul", { class: "calls" }, ...b.items.map((it) =>
        h("li", {}, h("button", { class: `call ${it.tone === "bad" ? "bad" : ""}`, disabled: !it.action || null, onclick: () => it.action && ctx.act(it.action) },
          h("b", {}, it.label), it.detail ? h("span", { class: "muted" }, it.detail) : null))))
    case "command":
      return h("p", { class: "cmd" }, h("code", { class: "icode" }, b.name), b.args ? ` ${b.args}` : "")
    case "heading":
      return h("h4", { class: `sub ${tone(b.tone)}` }, b.text, b.detail ? h("span", { class: "muted" }, ` ${b.detail}`) : null)
    case "fold": {
      const listItem = where === "context"
      return h("details", { class: `ctx ${listItem ? "" : "fold"} ${b.tone === "bad" ? "bad" : ""}`, open: b.open || null },
        h("summary", {}, b.title),
        h("div", { class: listItem ? "sec-body" : "fold-body" }, ...b.blocks.map((c) => renderBlock(c, ctx, where))))
    }
    case "bars": {
      const max = Math.max(0.001, ...b.rows.map((r) => r.value))
      return h("div", { class: "breakdown" },
        b.note ? h("p", { class: "muted small" }, b.note) : null,
        ...b.rows.map((r) => h("div", { class: `bd-row ${r.icon === "model" ? "model" : "tool"}` },
          h("span", { class: "bd-label" }, r.label, h("span", { class: "muted" }, ` ×${r.count}`), r.failed ? h("span", { class: "bad-text" }, ` ${r.failed} failed`) : null),
          h("span", { class: "bd-bar" }, h("span", { style: { width: `${(r.value / max) * 100}%` } })),
          h("span", { class: "bd-val" }, r.display))))
    }
    case "more":
      return h("button", { class: "link", onclick: () => ctx.act(b.action) }, `${b.hidden.toLocaleString("en-US")} more ${b.unit}. Show all.`)
    default: {
      // a kind this surface doesn't know yet (newer worker): show the text translation
      const unknown: never = b
      return h("pre", { class: "code wrap" }, blockText(unknown as Block).join("\n"))
    }
  }
}

// ------------------------------------------------------------------ detail

export function renderSection(s: Section, ctx: DomCtx): El {
  const kids = s.blocks.map((b) => renderBlock(b, ctx, s.id))
  // pointer wording is this surface's: the spec says what the links do, the DOM says how
  const noteText = s.note ?? (s.id === "calls" ? "click one to open it" : undefined)
  const note = noteText ? h("span", { class: "muted" }, ` ${noteText}`) : null
  const body = h("div", { class: "sec-body" }, ...kids)
  const cls = `sec ${s.tone === "bad" ? "bad" : ""}`
  if (s.collapse !== "none") return h("details", { class: cls, open: s.collapse === "open" || null, "data-section": s.id }, h("summary", {}, s.title, note), body)
  return h("section", { class: cls, "data-section": s.id }, h("h3", {}, s.title, note), body)
}

/** Title, subtitle and facts. `controls` sits beside the title (tabs, back button: host chrome). */
export function renderDetailHead(d: DetailSpec, controls: Kid[] = [], lead: Kid = null): El {
  return h("div", { class: "d-head" },
    lead,
    h("div", { class: "d-titles" }, h("h2", {}, d.title), d.subtitle ? h("p", { class: "d-sub" }, d.subtitle) : null),
    ...controls,
    facts(d.facts, "head-facts"))
}

export function renderDetailBody(d: DetailSpec, ctx: DomCtx): El[] {
  return d.sections.map((s) => renderSection(s, ctx))
}

// ------------------------------------------------------------------ rows

export interface RowLayout {
  depth: number
  /** extra indent (px) from grouped ancestors */
  x: number
  grouped: boolean
  selected: boolean
  expanded: boolean
  /** time lane element (host computes the axis) */
  lane: El | null
  onToggle(): void
  onSelect(): void
}

export function renderRow(r: RowSpec, L: RowLayout): El {
  const pad = { "--d": String(L.depth), "--x": `${L.x}px` }
  const common = { "data-id": r.id, role: "treeitem", "aria-selected": L.selected ? "true" : "false" }
  const caret = r.kids
    ? h("button", { class: `caret ${L.expanded ? "open" : ""}`, "aria-label": L.expanded ? "Collapse" : "Expand", onclick: (e: Event) => { e.stopPropagation(); L.onToggle() } }, icon("chevron"))
    : h("span", { class: "caret-space" })
  const failed = r.status?.kind === "failed"
  if (r.style === "turn") {
    const el = h("div", { ...common, class: `turn ${L.selected ? "sel" : ""} ${failed || r.counts?.errors ? "has-bad" : ""}`, style: pad },
      caret,
      h("div", { class: "turn-main" },
        h("div", { class: "turn-line" }, h("span", { class: "turn-n" }, r.label), h("span", { class: "turn-stats" }, `${r.counts?.steps ?? 0} ${r.counts?.steps === 1 ? "call" : "calls"}, ${r.counts?.tools ?? 0} ${r.counts?.tools === 1 ? "tool" : "tools"}`), h("span", { class: "t-dur" }, r.durText)),
        h("p", { class: "turn-prompt" }, r.detail ?? "")))
    el.addEventListener("click", L.onSelect)
    return el
  }
  let body: El
  if (r.style === "say" || r.style === "thinking" || (r.kind === "llm" && r.style === "quiet")) body = h("span", { class: `say ${r.style === "thinking" ? "thinking" : ""} ${r.style === "quiet" ? "quiet" : ""}` }, r.label)
  else if (r.style === "action")
    body = h("span", { class: "act" }, h("b", {}, r.label), r.tag ? h("span", { class: "sub-tag" }, r.tag) : null, r.detail ? h("span", { class: "act-label" }, r.detail) : null,
      r.diff ? h("span", { class: "diffstat" }, h("span", { class: "add" }, `+${r.diff.add}`), h("span", { class: "del" }, `−${r.diff.del}`)) : null)
  else if (r.style === "quiet") body = h("span", { class: "act quiet" }, r.label)
  else body = h("span", { class: "event-text" }, h("span", { class: "quiet" }, r.detail ? `${r.label}:` : r.label), r.detail ? ` ${r.detail}` : "")
  const mark = r.status ? h("span", { class: `mark ${r.status.kind === "failed" ? "bad" : "running"}`, title: r.status.kind === "failed" ? "Failed" : "Still running" }, r.status.text) : null
  const el = h("div", { ...common, class: `step ${r.kind} ${L.selected ? "sel" : ""} ${failed ? "bad" : ""} ${L.grouped ? "grouped" : ""}`, style: pad },
    caret, icon(r.icon, `k-${r.icon}`), body, mark, L.lane, h("span", { class: "t-dur" }, r.durText))
  el.addEventListener("click", L.onSelect)
  return el
}
