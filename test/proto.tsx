import { testRender } from "@opentui/react/test-utils"
import { act, useMemo } from "react"
import { RGBA, SyntaxStyle } from "@opentui/core"
import { useRenderer } from "@opentui/react"
import { readFileSync, writeFileSync } from "node:fs"
const png = new Uint8Array(readFileSync("/tmp/atr/test.png"))
function Demo() {
  const r = useRenderer()
  const style = useMemo(() => SyntaxStyle.fromStyles({
    keyword: { fg: RGBA.fromHex("#c792ea") }, string: { fg: RGBA.fromHex("#c3e88d") }, comment: { fg: RGBA.fromHex("#676e95"), italic: true },
    number: { fg: RGBA.fromHex("#f78c6c") }, function: { fg: RGBA.fromHex("#82aaff") }, type: { fg: RGBA.fromHex("#ffcb6b") }, default: { fg: RGBA.fromHex("#d4d4d8") },
    "markup.heading": { fg: RGBA.fromHex("#82aaff"), bold: true }, "markup.strong": { bold: true }, "markup.raw": { fg: RGBA.fromHex("#c3e88d") },
  }, r.nativeScene!), [r])
  const code = `import { x } from "./y"\n// comment\nexport function f(a: number): string {\n  return \`v\${a}\`\n}`
  const diff = `--- a/f.ts\n+++ b/f.ts\n@@ -1,3 +1,3 @@\n const a = 1\n-const b = 2\n+const b = 3\n const c = 4\n`
  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor="#09090b" padding={1} gap={1}>
      <box border borderStyle="rounded" borderColor="#27272a" title=" markdown " padding={1}>
        <markdown content={"## Heading\nSome **bold** text and `inline code`.\n\n- item one\n- item two\n\n```ts\nconst a = 1\n```"} syntaxStyle={style} />
      </box>
      <box border borderStyle="rounded" borderColor="#27272a" title=" code ">
        <line-number fg="#52525b" minWidth={3} paddingRight={1} showLineNumbers>
          <code content={code} filetype="typescript" syntaxStyle={style} />
        </line-number>
      </box>
      <box border borderStyle="rounded" borderColor="#27272a" title=" diff " height={7}>
        <diff diff={diff} view="unified" filetype="typescript" syntaxStyle={style} showLineNumbers />
      </box>
      <box border borderStyle="rounded" borderColor="#27272a" title=" image " height={8} width={30}>
        <image source={png} fit="fit" protocol="blocks" width={26} height={6} />
      </box>
    </box>
  )
}
const t = await testRender(<Demo />, { width: 90, height: 48 })
for (let i = 0; i < 20; i++) { await act(async () => { await Bun.sleep(60) }); await t.renderOnce() }
console.log(t.captureCharFrame())
const fr = t.captureSpans()
const hex = (c: any) => "#" + [c.r, c.g, c.b].map((x: number) => Math.round(x * 255).toString(16).padStart(2, "0")).join("")
writeFileSync("/tmp/atr/proto.json", JSON.stringify({ cols: fr.cols, rows: fr.rows, lines: fr.lines.map((l) => l.spans.map((s) => ({ t: s.text, w: s.width, fg: hex(s.fg), bg: s.bg.a > 0 ? hex(s.bg) : null, a: s.attributes }))) }))
process.exit(0)
