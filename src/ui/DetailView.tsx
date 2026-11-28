/** Observation panel body: cards of markdown / highlighted code / diffs / images inside a scrollbox. */
import { RGBA, SyntaxStyle, TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/react"
import { memo, useMemo, type Ref } from "react"
import { Span } from "../core/span"
import { observationCards, observationJson, type Block, type Card } from "./blocks"
import { detailHeader, type DetailTab } from "./detail"
import { LineView, fit } from "./lines"
import { HLJS_STYLES, highlight } from "./highlight"
import { T, TYPE } from "./theme"

let cachedStyle: SyntaxStyle | null = null
function useSyntax(): SyntaxStyle {
  const r = useRenderer()
  if (!cachedStyle) {
    const c = (hex: string, extra: Record<string, boolean> = {}) => ({ fg: RGBA.fromHex(hex), ...extra })
    cachedStyle = SyntaxStyle.fromStyles(
      {
        default: c("#d4d4d8"),
        keyword: c("#c4b5fd"), "keyword.return": c("#c4b5fd"), "keyword.function": c("#c4b5fd"), "keyword.import": c("#c4b5fd"),
        string: c("#a5d6a7"), "string.special": c("#a5d6a7"), character: c("#a5d6a7"),
        number: c("#fdba74"), boolean: c("#fdba74"), constant: c("#fdba74"), "constant.builtin": c("#fdba74"),
        comment: c("#71717a", { italic: true }),
        function: c("#93c5fd"), "function.call": c("#93c5fd"), "function.method": c("#93c5fd"), "function.method.call": c("#93c5fd"), constructor: c("#fcd34d"),
        type: c("#fcd34d"), "type.builtin": c("#fcd34d"),
        variable: c("#e4e4e7"), "variable.member": c("#e4e4e7"), "variable.parameter": c("#fde68a"), property: c("#e4e4e7"),
        operator: c("#a1a1aa"), punctuation: c("#a1a1aa"), "punctuation.bracket": c("#a1a1aa"), "punctuation.delimiter": c("#a1a1aa"),
        tag: c("#f9a8d4"), attribute: c("#fcd34d"),
        "markup.heading": c("#fafafa", { bold: true }), "markup.heading.1": c("#fafafa", { bold: true }), "markup.heading.2": c("#fafafa", { bold: true }),
        "markup.heading.3": c("#e4e4e7", { bold: true }), "markup.heading.4": c("#e4e4e7", { bold: true }), "markup.heading.5": c("#e4e4e7", { bold: true }), "markup.heading.6": c("#e4e4e7", { bold: true }),
        "markup.strong": c("#fafafa", { bold: true }), "markup.italic": c("#e4e4e7", { italic: true }), "markup.strikethrough": c("#71717a"),
        "markup.raw": c("#a5d6a7"), "markup.raw.block": c("#d4d4d8"), "markup.link": c("#93c5fd", { underline: true }), "markup.link.url": c("#93c5fd", { underline: true }),
        "markup.link.label": c("#93c5fd"), "markup.list": c("#a1a1aa"), "markup.quote": c("#a1a1aa", { italic: true }),
        "punctuation.special": c("#71717a"), conceal: c("#52525b"),
        ...Object.fromEntries(Object.entries(HLJS_STYLES).map(([k, [hex, extra]]) => [k, c(hex, (extra ?? {}) as Record<string, boolean>)])),
      },
      r.nativeScene!,
    )
  }
  return cachedStyle
}

const ROLE: Record<string, string> = {
  user: TYPE.turn!.fg, assistant: TYPE.llm!.fg, reasoning: T.muted, tool: TYPE.tool!.fg, "tool calls": TYPE.tool!.fg,
  error: T.error, added: T.ok, deleted: T.error, modified: T.warn, command: TYPE.hook!.fg,
}

export type ImageProtocol = "auto" | "blocks" | "kitty"

function BlockView({ b, first, style, width, imageProtocol }: { b: Block; first: boolean; style: SyntaxStyle; width: number; imageProtocol: ImageProtocol }) {
  switch (b.k) {
    case "md":
      return <markdown content={b.text} syntaxStyle={style} fg={b.muted ? T.muted : T.text} conceal />
    case "text":
      return (
        <text wrapMode="word" fg={b.fg === "muted" ? T.muted : (b.fg ?? T.text)} attributes={b.italic ? TextAttributes.ITALIC : undefined}>
          {b.text}
        </text>
      )
    case "role":
      return (
        <text marginTop={first ? 0 : 1} wrapMode="none">
          <span fg={b.error ? T.error : (ROLE[b.role] ?? T.muted)} attributes={TextAttributes.BOLD}>{b.role}</span>
          {b.name ? <span fg={T.muted}>{"  " + b.name}</span> : null}
        </text>
      )
    case "code": {
      const fg = b.tone === "error" ? T.error : b.tone === "cmd" ? T.bright : T.text
      const wrap = b.wrap ? "word" : "none"
      const styled = !b.ft && b.lang && b.tone !== "error" ? highlight(b.text, b.lang, style) : null
      const body = b.ft
        ? <code content={b.text} filetype={b.ft} syntaxStyle={style} wrapMode={wrap} fg={fg} />
        : <text content={styled ?? b.text} wrapMode={wrap} fg={fg} />
      return (
        <box backgroundColor={T.code} paddingLeft={1} paddingRight={1} flexDirection="row" marginTop={0}>
          {b.label ? <text fg={T.faint}>{b.label + " "}</text> : null}
          {b.numbers ? (
            <line-number fg={T.ghost} minWidth={3} paddingRight={1} showLineNumbers lineNumberOffset={b.offset ?? 0} flexGrow={1}>
              {body}
            </line-number>
          ) : (
            <box flexGrow={1}>{body}</box>
          )}
        </box>
      )
    }
    case "diff":
      return (
        <box backgroundColor={T.code}>
          <diff
            diff={b.diff} view="unified" filetype={b.ft} syntaxStyle={style} showLineNumbers={b.numbers} wrapMode="none"
            fg={T.text} lineNumberFg={T.ghost} addedBg="#0b2a17" removedBg="#2e0f0f" addedContentBg="#0b2a17" removedContentBg="#2e0f0f"
            contextBg={T.code} contextContentBg={T.code} addedSignColor={T.ok} removedSignColor={T.error}
            addedLineNumberBg="#0b2a17" removedLineNumberBg="#2e0f0f"
          />
        </box>
      )
    case "kv": {
      const kw = Math.min(20, Math.max(8, ...b.rows.map((r) => r[0].length + 2)))
      return (
        <box flexDirection="column">
          {b.rows.map(([k, v, c], i) => (
            <box key={i} flexDirection="row">
              <text fg={T.muted} width={kw} wrapMode="none">{k}</text>
              <text flexGrow={1} wrapMode="word" fg={c === "error" ? T.error : c === "warn" ? T.warn : c && TYPE[c] ? TYPE[c]!.fg : T.text}>{v}</text>
            </box>
          ))}
        </box>
      )
    }
    case "image":
      return <ImageBlock b64={b.img.b64} mime={b.img.mime} width={width} protocol={imageProtocol} />
    case "todo":
      return (
        <box flexDirection="column">
          {b.items.map((t, i) => {
            const done = /complete|done/i.test(t.status)
            const doing = /progress|active/i.test(t.status)
            return (
              <text key={i} wrapMode="word">
                <span fg={done ? T.ok : doing ? T.warn : T.faint}>{done ? "☑ " : doing ? "◐ " : "☐ "}</span>
                <span fg={done ? T.muted : T.text} attributes={done ? TextAttributes.STRIKETHROUGH : doing ? TextAttributes.BOLD : undefined}>{t.text}</span>
              </text>
            )
          })}
        </box>
      )
    case "calls":
      return (
        <box flexDirection="column">
          {b.items.map((c, i) => (
            <text key={i} wrapMode="none">
              <span fg={c.error ? T.error : TYPE.tool!.fg}>{"▸ "}</span>
              <span fg={c.error ? T.error : T.bright} attributes={TextAttributes.BOLD}>{c.name}</span>
              <span fg={T.muted}>{c.summary ? "  " + c.summary : ""}</span>
            </text>
          ))}
        </box>
      )
    case "more":
      return <text fg={T.faint} attributes={TextAttributes.ITALIC}>{b.text}</text>
  }
}

/** Pixel size from the PNG / JPEG / GIF / WebP header (no full decode). */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) return { w: dv.getUint32(16), h: dv.getUint32(20) }
  if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49) return { w: dv.getUint16(6, true), h: dv.getUint16(8, true) }
  // WebP extended header: "RIFF....WEBPVP8X" + 24-bit width-1 / height-1
  if (b.length > 30 && String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!, b[12]!, b[13]!, b[14]!, b[15]!) === "WEBPVP8X")
    return { w: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), h: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue }
      const m = b[i + 1]!
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: dv.getUint16(i + 5), w: dv.getUint16(i + 7) }
      i += 2 + dv.getUint16(i + 2)
    }
  }
  return null
}

function ImageBlock({ b64, mime, width, protocol }: { b64: string; mime: string; width: number; protocol: ImageProtocol }) {
  const bytes = useMemo(() => new Uint8Array(Buffer.from(b64, "base64")), [b64])
  const dims = useMemo(() => imageSize(bytes), [bytes])
  const kb = Math.round(bytes.length / 1024)
  // terminal cells are ~2:1 tall, so rows = cols * (h/w) / 2; cap the height and shrink the width to keep the aspect
  const ratio = dims ? dims.h / dims.w : 0.6
  let cols = Math.max(10, width - 4)
  let rows = Math.max(3, Math.round((cols * ratio) / 2))
  if (rows > 34) {
    rows = 34
    cols = Math.max(10, Math.round((rows * 2) / ratio))
  }
  return (
    <box flexDirection="column" marginTop={0} flexShrink={0}>
      <image source={bytes} fit="fit" protocol={protocol} width={cols} height={rows} />
      <text fg={T.faint}>{`${mime}${dims ? ` · ${dims.w}×${dims.h}` : ""} · ${kb} KB   p opens it full size`}</text>
    </box>
  )
}

function CardView({ c, style, width, imageProtocol }: { c: Card; style: SyntaxStyle; width: number; imageProtocol: ImageProtocol }) {
  return (
    <box
      border borderStyle="rounded" borderColor={c.tone === "error" ? "#7f1d1d" : T.border}
      title={` ${c.title} `} titleAlignment="left" titleColor={c.tone === "error" ? T.error : T.text}
      flexDirection="column" paddingLeft={1} paddingRight={1} marginBottom={1} flexShrink={0} gap={0}
    >
      {c.blocks.map((b, i) => (
        <BlockView key={i} b={b} first={i === 0} style={style} width={width - 4} imageProtocol={imageProtocol} />
      ))}
    </box>
  )
}

interface Props {
  sp: Span
  sig: string // changes when the span's content changes (live sessions)
  now: number | null
  width: number
  height: number
  tab: DetailTab
  full: boolean
  focused: boolean
  imageProtocol: ImageProtocol
  scrollRef: Ref<ScrollBoxRenderable>
}

export const DetailView = memo(function DetailView({ sp, sig, now, width, height, tab, full, focused, imageProtocol, scrollRef }: Props) {
  const style = useSyntax()
  const cards = useMemo<Card[]>(
    () => (tab === "json" ? [{ title: "Observation", blocks: [{ k: "code", text: observationJson(sp, now, full), ft: "javascript" }] }] : observationCards(sp, now, full)),
    [sp.id, sig, tab, full],
  )
  const header = detailHeader(sp, width - 2, now, tab)
  return (
    <box flexDirection="column" width={width} height={height} backgroundColor={T.bg}>
      <text wrapMode="none" fg={focused ? T.text : T.faint} attributes={TextAttributes.BOLD} flexShrink={0}>
        {full ? " Observation  (o / esc to close)" : " Observation"}
      </text>
      <box flexDirection="column" paddingLeft={1} flexShrink={0}>
        {header.map((l, i) => (
          <LineView key={i} line={fit(l, width - 2, T.bg)} />
        ))}
      </box>
      <scrollbox
        key={`${sp.id}:${tab}:${full}`}
        ref={scrollRef}
        flexGrow={1}
        paddingLeft={1}
        paddingRight={1}
        marginTop={1}
        scrollY
        style={{
          scrollbarOptions: { trackOptions: { foregroundColor: focused ? T.borderFocus : T.ghost, backgroundColor: T.bg } },
        }}
      >
        {cards.map((c, i) => (
          <CardView key={i} c={c} style={style} width={width - 3} imageProtocol={imageProtocol} />
        ))}
      </scrollbox>
    </box>
  )
})

/** Changes whenever what the panel shows for this span could have changed. */
export function spanSig(sp: Span): string {
  return `${sp.end}|${sp.open}|${sp.error}|${sp.children.length}|${String(sp.attrs.output ?? "").length}|${(sp.attrs.text ?? []).length}|${(sp.attrs.thinking ?? []).length}`
}
