#!/usr/bin/env node
// 多选转发的自检:气泡「多选」→ 勾几条 → 贴到本会话输入框 / 发到别的会话(引用 chip 进它的草稿再切过去)。
// 跑法:node scripts/forward.check.mjs
import { readFileSync } from "node:fs";
import assert from "node:assert";

const C = readFileSync("src/components/Composer.tsx", "utf8");
const T = readFileSync("src/components/Chat.tsx", "utf8");

// 1. 目标会话没挂载,chip 只能写进它的草稿;草稿恢复那段 effect 会原样装回
assert.ok(/export function appendSnipsToDraft\(sessionId: string/.test(C), "缺 appendSnipsToDraft");
assert.ok(/draftStore\.set\(sessionId, \{ \.\.\.d, html: d\.html \+ html \}\)/.test(C), "发到会话要追加在原草稿后面,不能覆盖");
// 2. 一次插多个:第二个起不再装回 lastCaret,否则每个都插回原位、顺序倒过来
assert.ok(/insertSnippetChip\(x\.text as string, !!d\.end, x\.label \|\| undefined, i > 0\)/.test(C), "多个 chip 要 keep 光标,顺序才对");
assert.ok(/if \(keep\) \{/.test(C), "insertSnippetChip 缺 keep 分支");
// 3. label 走纯文本,会话标题带 < 不会注入 HTML
assert.ok(/chip\.firstElementChild!\.append\(label\)/.test(C), "chip 标签要当纯文本塞");
// 4. 转发按时间先后排,每条带来源;跨会话带原会话名
assert.ok(/\[\.\.\.picked\]\.sort\(\(a, b\) => a - b\)/.test(T), "转发要按 ts 排序");
assert.ok(/text: `\[\$\{from\} · \$\{p\.label\}\]/.test(T), "跨会话 chip 正文要带「来自会话」和消息标签");
// 5. 多选模式下点行 = 勾选,捕获阶段拦掉行里的链接和按钮
assert.ok(/onMouseDownCapture=\{pickCapture\} onClickCapture=\{pickCapture\}/.test(T), "时间线要在捕获阶段接管点击");
assert.ok(/useEffect\(\(\) => \{ setPicked\(null\); \}, \[session\.id\]\)/.test(T), "切会话要退出多选");

console.log("✓ forward: 多选转发到输入框 / 其他会话");
