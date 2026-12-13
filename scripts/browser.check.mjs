#!/usr/bin/env node
// 调试浏览器策略自检:从 server.mjs 抠出 browserOptions/browserPolicy,用假 HOME 跑。
// 跑法:node scripts/browser.check.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";

const src = fs.readFileSync("sidecar/server.mjs", "utf8");
const body = src.slice(src.indexOf("const BROWSER_MCP_RE"), src.indexOf("const inputTokensOf"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-browser-"));
fs.mkdirSync(path.join(home, ".claude/skills/ego-browser"), { recursive: true });
fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: {
  "chrome-devtools": { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] },
  "chrome-live": { command: "npx", args: ["chrome-devtools-mcp@latest", "--autoConnect"] },
  "github": { command: "npx", args: ["@modelcontextprotocol/server-github"] },
} }));
const fakeOs = { homedir: () => home };
const make = new Function("fs", "path", "os", "loadSettings", body + "\nreturn { browserOptions, browserPolicy };");
const { browserOptions, browserPolicy } = make(fs, path, fakeOs, () => ({}));

assert.deepStrictEqual(browserOptions().map((o) => o.id), ["ego", "mcp:chrome-devtools", "mcp:chrome-live"], "非浏览器 MCP 不该列出");
assert.deepStrictEqual(browserPolicy(""), { instruction: "", disallowed: [] }, "不限 = 行为同以前");
assert.deepStrictEqual(browserPolicy("mcp:gone"), { instruction: "", disallowed: [] }, "选的已卸载 = 不约束");
const ego = browserPolicy("ego");
assert.deepStrictEqual(ego.disallowed, ["mcp__chrome-devtools", "mcp__chrome-live"], "选 ego 要禁掉全部浏览器 MCP");
assert.ok(ego.instruction.includes("ego lite"));
const live = browserPolicy("mcp:chrome-live");
assert.deepStrictEqual(live.disallowed, ["mcp__chrome-devtools"], "选某个 MCP 只禁其他 MCP,不禁自己");
assert.ok(live.instruction.includes("mcp__chrome-live__*"));
// 启动会话时真用上了
assert.ok(/\.\.\.\(browser\.disallowed\.length \? \{ disallowedTools: browser\.disallowed \} : \{\}\)/.test(src), "query options 没接 disallowedTools");
assert.ok(/\.\.\.\(browser\.instruction \? \[browser\.instruction\] : \[\]\)/.test(src), "sysAppend 没接浏览器约定");
fs.rmSync(home, { recursive: true });
console.log("✓ browser: 调试浏览器选项与约束");
