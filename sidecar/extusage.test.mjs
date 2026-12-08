// 自检:设置页「近30天使用N次」的转录统计(extusage.mjs)。跑法: node sidecar/extusage.test.mjs
// 造一个假的 projects 目录:同一轮重复调用只算一次、自己输入 /xxx 也算、tool_result / isMeta 不开新轮、超 30 天的轮不算、子 agent 转录整段算一轮。
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extUsage, toolKey } from "./extusage.mjs";

const DAY = 86400e3;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const user = (ts, content, extra = {}) => ({ type: "user", timestamp: iso(ts), message: { role: "user", content }, ...extra });
const call = (ts, ...uses) => ({ type: "assistant", timestamp: iso(ts),
  message: { role: "assistant", content: uses.map(([name, input], i) => ({ type: "tool_use", id: `t${ts}${i}`, name, input })) } });
const result = (ts) => user(ts, [{ type: "tool_result", tool_use_id: "x", content: "ok" }]);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "extusage-"));
const write = (rel, rows) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); };

const t = now - 2 * DAY;
write("proj-a/s1.jsonl", [
  // 第 1 轮:同一个 skill 调两次、MCP 同服务调两个工具、中间夹着 tool_result 和 isMeta 注入 → 各算 1
  user(t, "帮我做个页面"),
  call(t + 1, ["Skill", { skill: "huashu-design" }]),
  result(t + 2),
  user(t + 3, [{ type: "text", text: "skill 正文" }], { isMeta: true }),
  call(t + 4, ["mcp__claude_ai_Gmail__search_threads", {}], ["mcp__claude_ai_Gmail__get_thread", {}]),
  result(t + 5),
  call(t + 6, ["Skill", { skill: "huashu-design" }], ["Skill", { skill: "frontend-design:frontend-design" }]),
  // 第 2 轮:真人新消息 → 再用一次算第 2 次;插件 MCP 和插件 agent
  user(t + 10, [{ type: "text", text: "再改改" }]),
  call(t + 11, ["Skill", { skill: "/huashu-design" }], ["mcp__plugin_chrome-devtools-mcp_chrome-devtools__click", {}]),
  call(t + 12, ["Agent", { subagent_type: "frontend-design:reviewer" }], ["Read", { file_path: "/x" }]),
  // 第 3 轮:什么都没用 → 不出现
  user(t + 20, "谢谢"),
  call(t + 21, ["Read", { file_path: "/y" }]),
]);
// 自己输入 /xxx:算一次;同一轮 agent 又调了同一个 skill,仍只算一次。插件 skill 的 /插件:skill 也认
write("proj-a/slash.jsonl", [
  user(t + 50, "<command-message>huashu-design</command-message>\n<command-name>/huashu-design</command-name>\n<command-args>做个页面</command-args>"),
  user(t + 51, [{ type: "text", text: "Base directory for this skill: /x" }], { isMeta: true }),
  call(t + 52, ["Skill", { skill: "huashu-design" }]),
  user(t + 60, "<command-message>frontend-design:frontend-design</command-message>\n<command-name>/frontend-design:frontend-design</command-name>\n<command-args></command-args>"),
  user(t + 70, "<command-name>/compact</command-name>"),
]);
// 31 天前的一轮:不算(文件 mtime 新,但轮的时间旧)
write("proj-a/old.jsonl", [user(now - 31 * DAY, "旧的"), call(now - 31 * DAY + 1, ["Skill", { skill: "huashu-design" }])]);
// 子 agent 转录:开头没有 user 行,整段算一轮
write("proj-a/s1/subagents/agent-1.jsonl", [call(t + 30, ["mcp__chrome-live__click", {}]), call(t + 31, ["mcp__chrome-live__fill", {}])]);
// 整个文件 31 天没动过:不扫
write("proj-b/stale.jsonl", [user(now - 40 * DAY, "x"), call(now - 40 * DAY, ["Skill", { skill: "stale-skill" }])]);
const old = new Date(now - 40 * DAY); fs.utimesSync(path.join(dir, "proj-b/stale.jsonl"), old, old);

assert.strictEqual(toolKey("Skill", { skill: "/a:b" }), "s:a:b");
assert.strictEqual(toolKey("mcp__claude_ai_TT_Center__read_email", {}), "m:claude_ai_TT_Center");
assert.strictEqual(toolKey("Read", {}), null);

const turns = await extUsage(dir, now);
const count = (k) => turns.filter((keys) => keys.includes(k)).length;
assert.strictEqual(turns.length, 6, "有用到东西的轮:s1 两轮 + 子 agent 一轮 + slash 三轮");
assert.strictEqual(count("s:huashu-design"), 3, "同一轮两次只算一次;/xxx 和 agent 同轮也只算一次;31 天前那轮不算");
assert.strictEqual(count("m:claude_ai_Gmail"), 1);
assert.strictEqual(count("s:frontend-design:frontend-design"), 2, "agent 调一次 + 自己 /插件:skill 一次");
assert.strictEqual(count("a:frontend-design:reviewer"), 1);
assert.strictEqual(count("m:plugin_chrome-devtools-mcp_chrome-devtools"), 1);
assert.strictEqual(count("m:chrome-live"), 1, "子 agent 转录整段算一轮");
assert.strictEqual(count("s:stale-skill"), 0);

// 文件追加了新一轮 → 缓存按 mtime/size 失效,重新计入
fs.appendFileSync(path.join(dir, "proj-a/s1.jsonl"),
  [user(t + 40, "再来"), call(t + 41, ["Skill", { skill: "huashu-design" }])].map((r) => JSON.stringify(r)).join("\n") + "\n");
const again = await extUsage(dir, now);
assert.strictEqual(again.filter((k) => k.includes("s:huashu-design")).length, 4);

fs.rmSync(dir, { recursive: true, force: true });
console.log("extusage ok");
