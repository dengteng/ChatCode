// 自检:固定「归档」组 —— 归档放组顶、组不能删;归档里的删除彻底删文件且不进「最近历史」;
// 闲聊进归档改标题(模型调不通时退回首条用户消息)。
// 跑法: node sidecar/archive.test.mjs
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { WebSocket } from "ws";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cc-archive-"));
const DATA = path.join(tmp, "data"), PORT = 18978;
const SESS = path.join(DATA, "sessions");
const CLAUDE_CFG = path.join(tmp, "claude");
const proj = path.join(CLAUDE_CFG, "projects", "-repo");
fs.mkdirSync(SESS, { recursive: true });
fs.mkdirSync(proj, { recursive: true });

const repo = path.join(tmp, "repo");
fs.mkdirSync(repo);
fs.writeFileSync(path.join(repo, "keep.txt"), "项目文件");
const casualCwd = path.join(DATA, "casual", "c1");
fs.mkdirSync(casualCwd, { recursive: true });

const entries = [
  { id: "p1", title: "p1", cwd: repo, sdkSessionId: "sdk-p1", createdAt: 1 },
  { id: "p2", title: "p2", cwd: repo, sdkSessionId: "sdk-p2", createdAt: 1 },
  { id: "c1", title: "闲聊", cwd: casualCwd, createdAt: 1, casual: true, model: "claude-haiku-5-5" },
];
fs.writeFileSync(path.join(DATA, "index.json"), JSON.stringify(entries));
fs.writeFileSync(path.join(DATA, "closed.json"), JSON.stringify([{ id: "p1", title: "旧的一条", cwd: repo, closedAt: 1 }]));
for (const e of entries) fs.writeFileSync(path.join(SESS, `${e.id}.jsonl`), "");
fs.writeFileSync(path.join(SESS, "c1.jsonl"), JSON.stringify({ type: "user", message: { content: "帮我想想周末去哪爬山" } }) + "\n");
fs.writeFileSync(path.join(SESS, "p1.jsonl"), JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "独一无二的口令 zebra42" }] } }) + "\n");
fs.writeFileSync(path.join(proj, "sdk-p1.jsonl"), "{}");
fs.mkdirSync(path.join(proj, "sdk-p1"));

const readIndex = () => JSON.parse(fs.readFileSync(path.join(DATA, "index.json"), "utf8"));
const readClosed = () => JSON.parse(fs.readFileSync(path.join(DATA, "closed.json"), "utf8"));

// 指向不存在的 CLI:标题总结必然调不通,走首条用户消息兜底(测试不花真额度)
const env = { ...process.env, CHAT_CODE_PORT: String(PORT), CHAT_CODE_DATA_DIR: DATA, CLAUDE_CONFIG_DIR: CLAUDE_CFG, CHAT_CODE_CLAUDE_BIN: path.join(tmp, "no-claude") };
for (const k of ["CHAT_CODE_TOKEN", "CHAT_CODE_RELAY_URL", "CHAT_CODE_HOST_TOKEN"]) delete env[k];
const srv = spawn(process.execPath, [path.join(import.meta.dirname, "server.mjs")], { env, stdio: "ignore" });
const done = (code) => { srv.kill(); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(code); };
setTimeout(() => { console.error("超时:sidecar 没回包"); done(1); }, 30000);

// 每步发一条消息,之后每收到一份 index 都试一次 check,过了才走下一步(闲聊改名是异步的,会晚一份 index)
const STEPS = [
  {
    name: "连上就有固定的归档组,排在最后",
    check: (_idx, groups) => assert.deepStrictEqual(groups.at(-1), { id: "archive", name: "归档", fixed: true }),
  },
  {
    name: "归档 p1 → 进归档组",
    msg: { type: "archive_session", sessionId: "p1" },
    check: (idx) => assert.strictEqual(idx.find((e) => e.id === "p1").groupId, "archive"),
  },
  {
    name: "再归档 p2 → 排在归档组最顶上",
    msg: { type: "archive_session", sessionId: "p2" },
    check: (idx) => assert.deepStrictEqual(idx.filter((e) => e.groupId === "archive").map((e) => e.id), ["p2", "p1"]),
  },
  {
    name: "归档组删不掉,组内会话不回落",
    msg: { type: "delete_group", id: "archive" },
    send2: { type: "rename_session", sessionId: "p2", title: "p2" }, // delete_group 被挡掉不广播,借一次改名拿到下一份 index
    check: (idx, groups) => {
      assert.ok(groups.some((g) => g.id === "archive"));
      assert.strictEqual(idx.find((e) => e.id === "p1").groupId, "archive");
    },
  },
  {
    name: "闲聊进归档 → 标题从「闲聊」换成内容(兜底取首条用户消息)",
    msg: { type: "archive_session", sessionId: "c1" },
    check: (idx) => assert.strictEqual(idx.find((e) => e.id === "c1").title, "帮我想想周末去哪爬山"),
  },
  {
    name: "归档里删除 p1 → 索引、回收站、日志、SDK 转录全清,项目目录不动",
    msg: { type: "purge_session", sessionId: "p1" },
    check: (idx) => {
      assert.ok(!idx.some((e) => e.id === "p1"));
      assert.ok(!readClosed().some((e) => e.id === "p1"), "不能留在「最近历史」");
      assert.ok(!fs.existsSync(path.join(SESS, "p1.jsonl")));
      assert.ok(!fs.existsSync(path.join(proj, "sdk-p1.jsonl")), "SDK 转录要删");
      assert.ok(!fs.existsSync(path.join(proj, "sdk-p1")), "SDK 转录旁的目录要删");
      assert.ok(fs.existsSync(path.join(repo, "keep.txt")), "项目目录绝不能碰");
    },
  },
  {
    name: "删掉的会话搜不到",
    msg: { type: "search_messages", query: "zebra42" },
    on: "search_results",
    check: (_idx, _g, m) => assert.deepStrictEqual(m.results, []),
  },
  {
    name: "删除闲聊 → 临时目录一起删",
    msg: { type: "purge_session", sessionId: "c1" },
    check: (idx) => {
      assert.ok(!idx.some((e) => e.id === "c1"));
      assert.ok(!fs.existsSync(casualCwd));
    },
  },
];

let i = 0, lastErr;
const run = (ws) => { const s = STEPS[i]; if (s.msg) ws.send(JSON.stringify(s.msg)); if (s.send2) ws.send(JSON.stringify(s.send2)); };
const onMsg = (ws) => (raw) => {
  const m = JSON.parse(String(raw));
  const step = STEPS[i];
  if (m.type !== (step.on || "index")) return;
  try { step.check(readIndex(), m.groups || [], m); } catch (e) { lastErr = e; return; } // 还没到位,等下一份
  console.log(`PASS: ${step.name}`);
  lastErr = undefined;
  if (++i < STEPS.length) run(ws); else done(0);
};
process.on("exit", () => { if (lastErr && i < STEPS.length) console.error(`FAIL: ${STEPS[i].name} —— ${lastErr.message}`); });
const tryConnect = (n = 0) => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  ws.on("error", () => { if (n < 40) setTimeout(() => tryConnect(n + 1), 300); else { console.error("连不上 sidecar"); done(1); } });
  ws.on("message", onMsg(ws));
};
tryConnect();
