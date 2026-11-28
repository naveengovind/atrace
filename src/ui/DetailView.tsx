/** Observation panel body: cards of markdown / highlighted code / diffs / images inside a scrollbox. */
import { RGBA, SyntaxStyle, TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/react"
import { memo, useMemo, type Ref } from "react"
import type { ImageRef } from "../core/format"
import { Span } from "../core/span"
import { buildDetail } from "../view/detail"
import type { Block, Section, Tone } from "../view/spec"
import { blockText } from "../view/text"
import { detailHeader, type DetailTab } from "./detail"
import { LineView, fit } from "./lines"
import { hljsStyles, highlight } from "./highlight"
import { SYN, T, themeEpoch, TYPE } from "./theme"

let cachedStyle: { epoch: number; style: SyntaxStyle } | null = null
/** Tree-sitter + highlight.js colors from the terminal-derived palette (rebuilt when the theme changes). */
function useSyntax(): SyntaxStyle {
  const r = useRenderer()
  if (!cachedStyle || cachedStyle.epoch !== themeEpoch()) {
    const c = (hex: string, extra: Record<string, boolean> = {}) => ({ fg: RGBA.fromHex(hex), ...extra })
    const S = SYN
    cachedStyle = {
      epoch: themeEpoch(),
      style: SyntaxStyle.fromStyles(
        {
          default: c(S.default),
          keyword: c(S.keyword), "keyword.return": c(S.keyword), "keyword.function": c(S.keyword), "keyword.import": c(S.keyword),
          string: c(S.string), "string.special": c(S.string), character: c(S.string),
          number: c(S.number), boolean: c(S.number), constant: c(S.number), "constant.builtin": c(S.number),
          comment: c(S.comment, { italic: true }),
          function: c(S.func), "function.call": c(S.func), "function.method": c(S.func), "function.method.call": c(S.func), constructor: c(S.type),
          type: c(S.type), "type.builtin": c(S.type),
          variable: c(S.variable), "variable.member": c(S.variable), "variable.parameter": c(S.param), property: c(S.variable),
          operator: c(S.operator), punctuation: c(S.operator), "punctuation.bracket": c(S.operator), "punctuation.delimiter": c(S.operator),
          tag: c(S.tag), attribute: c(S.attr),
          "markup.heading": c(S.heading, { bold: true }), "markup.heading.1": c(S.heading, { bold: true }), "markup.heading.2": c(S.heading, { bold: true }),
          "markup.heading.3": c(S.heading, { bold: true }), "markup.heading.4": c(S.heading, { bold: true }), "markup.heading.5": c(S.heading, { bold: true }), "markup.heading.6": c(S.heading, { bold: true }),
          "markup.strong": c(S.heading, { bold: true }), "markup.italic": c(S.default, { italic: true }), "markup.strikethrough": c(S.comment),
          "markup.raw": c(S.string), "markup.raw.block": c(S.default), "markup.link": c(S.link, { underline: true }), "markup.link.url": c(S.link, { underline: true }),
          "markup.link.label": c(S.link), "markup.list": c(S.operator), "markup.quote": c(S.comment, { italic: true }),
          "punctuation.special": c(S.comment), conceal: c(S.comment),
          ...Object.fromEntries(Object.entries(hljsStyles()).map(([k, [hex, extra]]) => [k, c(hex, (extra ?? {}) as Record<string, boolean>)])),
        },
        r.nativeScene!,
      ),
    }
  }
  return cachedStyle.style
}


export type ImageProtocol = "auto" | "blocks" | "kitty"

/** Only filetypes whose tree-sitter parsers ship with OpenTUI (anything else would try a download). */
type Filetype = "typescript" | "typescriptreact" | "javascript" | "markdown" | "zig"
function filetypeOf(path: string | undefined, lang: string | undefined): Filetype | undefined {
  const ext = path?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]
  switch (ext) {
    case "ts": case "mts": case "cts": return "typescript"
    case "tsx": return "typescriptreact"
    case "js": case "mjs": case "cjs": case "jsx": case "json": case "jsonc": return "javascript"
    case "md": case "mdx": case "markdown": return "markdown"
    case "zig": return "zig"
  }
  if (!ext) {
    if (lang === "typescript") return "typescript"
    if (lang === "javascript" || lang === "json") return "javascript"
    if (lang === "markdown") return "markdown"
  }
  return undefined
}

const TONE_FG: Record<Tone, string> = { default: T.text, muted: T.muted, accent: TYPE.llm!.fg, good: T.ok, warn: T.warn, bad: T.error }
const fgOf = (t: Tone | undefined, d: string = T.text) => (t ? TONE_FG[t] : d)

interface BlockProps { b: Block; first: boolean; style: SyntaxStyle; width: number; imageProtocol: ImageProtocol; assets: Map<string, ImageRef> }

function BlockView({ b, first, style, width, imageProtocol, assets }: BlockProps) {
  switch (b.k) {
    case "markdown":
      return <markdown content={b.text} syntaxStyle={style} fg={fgOf(b.tone)} conceal />
    case "text":
      return (
        <text wrapMode="word" fg={fgOf(b.tone)} attributes={b.italic ? TextAttributes.ITALIC : undefined}>
          {b.text}
        </text>
      )
    case "heading":
      return (
        <text marginTop={first ? 0 : 1} wrapMode="none">
          <span fg={fgOf(b.tone, T.muted)} attributes={TextAttributes.BOLD}>{b.text}</span>
          {b.detail ? <span fg={T.muted}>{"  " + b.detail}</span> : null}
        </text>
      )
    case "code": {
      const bad = b.tone === "bad"
      const fg = bad ? T.error : T.text
      const wrap = b.wrap ? "word" : "none"
      const ft = bad ? undefined : filetypeOf(b.path, b.lang)
      const styled = !ft && b.lang && !bad ? highlight(b.text, b.lang, style) : null
      const body = ft
        ? <code content={b.text} filetype={ft} syntaxStyle={style} wrapMode={wrap} fg={fg} />
        : <text content={styled ?? b.text} wrapMode={wrap} fg={fg} />
      return (
        <box backgroundColor={T.code} paddingLeft={1} paddingRight={1} flexDirection="row" marginTop={0}>
          {b.prompt ? <text fg={T.faint}>{b.prompt + " "}</text> : null}
          {b.lineNumbers ? (
            <line-number fg={T.ghost} minWidth={3} paddingRight={1} showLineNumbers lineNumberOffset={(b.firstLine ?? 1) - 1} flexGrow={1}>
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
            diff={b.patch} view="unified" filetype={filetypeOf(b.path, b.lang)} syntaxStyle={style} showLineNumbers={b.lineNumbers} wrapMode="none"
            fg={T.text} lineNumberFg={T.ghost} addedBg={T.addedBg} removedBg={T.removedBg} addedContentBg={T.addedBg} removedContentBg={T.removedBg}
            contextBg={T.code} contextContentBg={T.code} addedSignColor={T.ok} removedSignColor={T.error}
            addedLineNumberBg={T.addedBg} removedLineNumberBg={T.removedBg}
          />
        </box>
      )
    case "facts": {
      const kw = Math.min(20, Math.max(8, ...b.rows.map((r) => r.label.length + 2)))
      return (
        <box flexDirection="column">
          {b.rows.map((r, i) => (
            <box key={i} flexDirection="row">
              <text fg={T.muted} width={kw} wrapMode="none">{r.label}</text>
              <text flexGrow={1} wrapMode="word" fg={fgOf(r.tone)}>{r.value}</text>
            </box>
          ))}
        </box>
      )
    }
    case "image": {
      const img = assets.get(b.asset)
      return img ? <ImageBlock b64={img.b64} mime={img.mime} width={width} protocol={imageProtocol} /> : <text fg={T.faint}>{`[image ${b.mime}]`}</text>
    }
    case "todo":
      return (
        <box flexDirection="column">
          {b.items.map((t, i) => (
            <text key={i} wrapMode="word">
              <span fg={t.state === "done" ? T.ok : t.state === "doing" ? T.warn : T.faint}>{t.state === "done" ? "☑ " : t.state === "doing" ? "◐ " : "☐ "}</span>
              <span fg={t.state === "done" ? T.muted : T.text} attributes={t.state === "done" ? TextAttributes.STRIKETHROUGH : t.state === "doing" ? TextAttributes.BOLD : undefined}>{t.text}</span>
            </text>
          ))}
        </box>
      )
    case "links":
      return (
        <box flexDirection="column">
          {b.items.map((c, i) => (
            <text key={i} wrapMode="none">
              <span fg={c.tone === "bad" ? T.error : TYPE.tool!.fg}>{"▸ "}</span>
              <span fg={c.tone === "bad" ? T.error : T.bright} attributes={TextAttributes.BOLD}>{c.label}</span>
              <span fg={T.muted}>{c.detail ? "  " + c.detail : ""}</span>
            </text>
          ))}
        </box>
      )
    case "command":
      return (
        <text wrapMode="word">
          <span fg={TYPE.turn!.fg} attributes={TextAttributes.BOLD}>{b.name}</span>
          <span fg={T.text}>{b.args ? " " + b.args : ""}</span>
        </text>
      )
    case "fold":
      return (
        <box flexDirection="column" marginTop={first ? 0 : 1}>
          <text wrapMode="none">
            <span fg={fgOf(b.tone, T.muted)} attributes={TextAttributes.BOLD}>{b.title}</span>
          </text>
          <box flexDirection="column" paddingLeft={2}>
            {b.blocks.map((c, i) => (
              <BlockView key={i} b={c} first={i === 0} style={style} width={width - 2} imageProtocol={imageProtocol} assets={assets} />
            ))}
          </box>
        </box>
      )
    case "bars":
    case "more":
      // plain-text translation is exactly what a terminal wants for these; "more" adds this surface's key
      return (
        <box flexDirection="column">
          {blockText(b).map((l, i) => (
            <text key={i} wrapMode="none" fg={b.k === "more" ? T.faint : T.text} attributes={b.k === "more" ? TextAttributes.ITALIC : undefined}>
              {b.k === "more" ? `${l}  (o to expand)` : l}
            </text>
          ))}
        </box>
      )
    default: {
      const unknown: never = b
      return <text fg={T.muted}>{blockText(unknown as Block).join("\n")}</text>
    }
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

/** A section as a titled card; collapsible sections are shown open (a terminal pane scrolls instead). */
function SectionView({ s: sec, style, width, imageProtocol, assets }: { s: Section; style: SyntaxStyle; width: number; imageProtocol: ImageProtocol; assets: Map<string, ImageRef> }) {
  const bad = sec.tone === "bad"
  return (
    <box
      border borderStyle="rounded" borderColor={bad ? T.errorBorder : T.border}
      title={` ${sec.title}${sec.note ? ` · ${sec.note}` : ""} `} titleAlignment="left" titleColor={bad ? T.error : T.text}
      flexDirection="column" paddingLeft={1} paddingRight={1} marginBottom={1} flexShrink={0} gap={0}
    >
      {sec.blocks.map((b, i) => (
        <BlockView key={i} b={b} first={i === 0} style={style} width={width - 4} imageProtocol={imageProtocol} assets={assets} />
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
  // a running step's "Took" counts up: rebuild each second while it is open
  const tick = sp.open && now != null ? Math.floor(now) : 0
  const built = useMemo(() => buildDetail(sp, { now, full, raw: tab === "json" }), [sp.id, sig, tab, full, tick])
  const header = detailHeader(built.spec, width - 2, tab)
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
        {built.spec.sections.map((sec, i) => (
          <SectionView key={i} s={sec} style={style} width={width - 3} imageProtocol={imageProtocol} assets={built.assets} />
        ))}
      </scrollbox>
    </box>
  )
})

/** Changes whenever what the panel shows for this span could have changed. */
export function spanSig(sp: Span): string {
  return `${sp.end}|${sp.open}|${sp.error}|${sp.children.length}|${String(sp.attrs.output ?? "").length}|${(sp.attrs.text ?? []).length}|${(sp.attrs.thinking ?? []).length}`
}
