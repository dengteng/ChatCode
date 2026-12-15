// Codex 引擎接进 sidecar 的端到端自检(不花额度:codex 换成 codex-agent.test.mjs 里的假 app-server):
//   node sidecar/codex.e2e.mjs
// 验:菜单里有 ChatGPT 模型、codex 会话能跑完一轮、命令审批走现有权限卡片、thread id 落进 index、用量条收到 ChatGPT 额度。
// 新会话默认「全部放行」,先关掉才看得到审批卡片。
// 走真实路径:先开 Claude 会话再切到 codex —— 曾因旧进程 interrupt 的异步 reject 没接住把 sidecar 整个带崩。
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import WebSocket from "ws";

const PORT = 8800 + Math.floor(Math.random() * 90);
const TOKEN = "cx-token";
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "cc-cx-"));
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "cc-cx-cwd-"));
const BIN = path.join(DATA, "codex");
fs.writeFileSync(BIN, `#!/bin/sh\nexec "${process.execPath}" "${path.join(import.meta.dirname, "codex-agent.test.mjs")}" --fake\n`, { mode: 0o755 });
const srv = spawn(process.execPath, [path.join(import.meta.dirname, "server.mjs")], {
  env: { ...process.env, CHAT_CODE_TOKEN: TOKEN, CHAT_CODE_PORT: String(PORT), CHAT_CODE_DATA_DIR: DATA, DT_NOTIFY_URL: "", CHAT_CODE_CODEX_BIN: BIN },
  stdio: "ignore",
});
const bye = (msg, code) => {
  srv.kill();
  for (const d of [DATA, CWD]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  console.log(msg); process.exit(code);
};
setTimeout(() => bye("✗ 超时", 1), 30000);

setTimeout(() => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/?token=${TOKEN}`);
  const out = (o) => ws.send(JSON.stringify(o));
  let sid = null, perm = null, sawCodexModel = false, sawAccountModel = false, text = "", codexUsage = null, codexAuth = null;
  ws.on("error", (e) => bye(`ERR ${e.message}`, 1));
  ws.on("open", () => out({ type: "create_session", cwd: CWD, title: "cx-e2e", model: "claude-opus-5-5" }));
  ws.on("message", async (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "session_created") { sid = m.sessionId; out({ type: "auth_status" }); out({ type: "set_auto_approve", sessionId: sid, on: false }); out({ type: "set_model", sessionId: sid, model: "codex/gpt-6.2-sol" });
      setTimeout(() => out({ type: "user_message", sessionId: sid, content: [{ type: "text", text: "hi" }] }), 3000); return; }
    if (m.type === "auth_status") codexAuth = m.status?.codex;
    if (m.type === "usage" && m.codexUsage) codexUsage = m.codexUsage; // 账户级,不带 sessionId
    if (m.sessionId !== sid) return;
    if (m.type === "models" && m.models.some((x) => x.value === "codex/gpt-6.2-sol")) sawCodexModel = true;
    if (m.type === "models" && m.models.some((x) => x.value === "codex/gpt-a")) sawAccountModel = true;
    if (m.type === "session_error") bye(`✗ session_error: ${m.error}`, 1);
    if (m.type === "permission_request") { perm = m; out({ type: "permission_response", sessionId: sid, requestId: m.requestId, behavior: "allow" }); }
    if (m.type !== "sdk") return;
    const s = m.message;
    if (s.type === "assistant") text += s.message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    if (s.type !== "result") return;
    await new Promise((r) => setTimeout(r, 300)); // 收尾后那次额度读取是异步的
    for (let i = 0; i < 50 && !codexAuth; i++) await new Promise((r) => setTimeout(r, 200)); // authStatus 还要跑 claude / gh,比这一轮慢
    const entry = JSON.parse(fs.readFileSync(path.join(DATA, "index.json"), "utf8")).find((e) => e.id === sid);
    const checks = [
      ["菜单里有 ChatGPT 模型", sawCodexModel],
      ["菜单换成账号能用的模型", sawAccountModel],
      ["命令审批走权限卡片", perm?.toolName === "Bash" && perm?.input?.command === "ls", JSON.stringify(perm)],
      ["回复文本", text === "你好"],
      ["一轮成功收尾", s.subtype === "success" && !s.is_error],
      ["thread id 落进 index", entry?.sdkSessionId === "thread-1"],
      ["用量条收到 ChatGPT 额度", codexUsage?.session?.usedPct === 42 && codexUsage?.weekly?.usedPct === 7, JSON.stringify(codexUsage)],
      ["设置页拿到 ChatGPT 登录状态", codexAuth?.loggedIn && codexAuth.method === "ChatGPT Plus", JSON.stringify(codexAuth)],
      ["日志落盘", fs.readFileSync(path.join(DATA, "sessions", `${sid}.jsonl`), "utf8").includes("\"type\":\"result\"")],
    ];
    for (const [k, ok, why] of checks) console.log(`${ok ? "✓" : "✗"} ${k}${ok || !why ? "" : ` — ${why}`}`);
    bye(checks.every(([, ok]) => ok) ? "all ok" : "✗ 有失败项", checks.every(([, ok]) => ok) ? 0 : 1);
  });
}, 1500);
