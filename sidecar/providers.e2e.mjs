// 各厂商冒烟:每家用最便宜的模型跑一轮短对话(真花额度,但每家只一句话):
//   node sidecar/providers.e2e.mjs                       # 本机配了 key 的全部厂商 + Claude + ChatGPT(登录了才跑)
//   PV_ONLY=deepseek,glm node sidecar/providers.e2e.mjs  # 只跑这几家
//   PV_PROMPT="用 Bash 跑 ls" node sidecar/providers.e2e.mjs   # 换成要验的功能(保持一轮能完、输出短)
//   PV_MODE=commit node sidecar/providers.e2e.mjs          # 验提交说明「AI 生成」走各家模型(一次直问,不起会话)
//   PV_MODE=context node sidecar/providers.e2e.mjs         # 一轮结束后读取上下文构成
//   PV_MODE=claude-menu node sidecar/providers.e2e.mjs      # 按 Claude 实际订阅响应核对候选菜单
//   PV_MODE=compact node sidecar/providers.e2e.mjs          # Codex 验压缩完成并恢复用量，其余厂商跑默认冒烟
//   PV_MODE=bg node sidecar/providers.e2e.mjs              # 验后台命令还在跑时能接着回下一条消息(每家两轮)
//   PV_MODE=fixed-chat node sidecar/providers.e2e.mjs    # 验固定闲聊只回放两个自然日
// key 从本机 ~/.ChatCode/settings.json 拷进临时数据目录,跑完删掉。
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import WebSocket from "ws";
import { FIXED_CHAT_ID, recentCutoff } from "./fixed-chat.mjs";
import { PROVIDERS, resolvedProvider } from "./providers.mjs";

const settings = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".ChatCode/settings.json"), "utf8"));
const keys = settings.providerKeys || {};
const only = process.env.PV_ONLY?.split(",").map((s) => s.trim());
const BG = process.env.PV_MODE === "bg";
const FIXED = process.env.PV_MODE === "fixed-chat";
const PROMPT = process.env.PV_PROMPT || (BG && "用 Bash 工具、带 run_in_background:true 执行 `sleep 90`。启动后立刻只回 started,不要等它。") || "只回复两个字母:ok。不要调用工具。";
const targets = [];
for (const p of Object.values(PROVIDERS)) {
  if (only && !only.includes(p.id)) continue;
  if (p.id === "claude") targets.push([p.id, "claude-haiku-5-5"]);
  else if (p.id === "codex") { if (fs.existsSync(path.join(os.homedir(), ".codex/auth.json"))) targets.push([p.id, "codex/gpt-6-luna"]); }
  else if (keys[p.id]) { const r = resolvedProvider(p.id, settings); targets.push([p.id, `${p.id}/${r.smallFast || r.models?.[0]?.model}`]); }
}

const PORT = 8800 + Math.floor(Math.random() * 90);
const TOKEN = "pv-token";
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "cc-pv-"));
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "cc-pv-cwd-"));
fs.writeFileSync(path.join(DATA, "settings.json"), JSON.stringify(settings));
const COMMIT = process.env.PV_MODE === "commit";
if (COMMIT) { // 小仓库 + 一处小改动;会话直接写进 index(不起 agent 进程),模型 = 要验的那家
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: CWD });
  g("init", "-q"); fs.writeFileSync(path.join(CWD, "a.js"), "export const add = (a, b) => a + b;\n"); g("add", "-A"); g("commit", "-qm", "init");
  fs.writeFileSync(path.join(CWD, "a.js"), "export const sum = (a, b) => a + b;\n");
  fs.mkdirSync(path.join(DATA, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(DATA, "index.json"), JSON.stringify(targets.map(([p, m]) => ({ id: `pv-${p}`, cwd: CWD, model: m }))));
}
if (FIXED) {
  const history = path.join(DATA, "sessions", FIXED_CHAT_ID);
  fs.mkdirSync(history, { recursive: true });
  const cutoff = recentCutoff();
  for (const [ts, text] of [[cutoff - 60_000, "记住测试标签 CC-OLD，其值是 543617。"], [cutoff + 60_000, "记住测试标签 CC-RECENT，其值是 807426。"]]) {
    const message = { type: "user", timestamp: new Date(ts).toISOString(),
      message: { role: "user", content: [{ type: "text", text }] } };
    fs.writeFileSync(path.join(history, `${ts}.jsonl`), JSON.stringify(message) + "\n");
  }
}
const srv = spawn(process.execPath, [path.join(import.meta.dirname, "server.mjs")], {
  env: { ...process.env, CHAT_CODE_TOKEN: TOKEN, CHAT_CODE_PORT: String(PORT), CHAT_CODE_DATA_DIR: DATA, DT_NOTIFY_URL: "", CHAT_CODE_CLAUDE_BIN: process.env.CHAT_CODE_CLAUDE_BIN || path.join(os.homedir(), ".local/bin/claude") },
  stdio: "ignore",
});
const cleanup = () => { srv.kill(); for (const d of [DATA, CWD]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } };
process.on("exit", cleanup);

function runCommit(ws, provider, model) {
  return new Promise((resolve) => {
    const sid = `pv-${provider}`, t0 = Date.now();
    const done = (ok, why, text = "") => { clearTimeout(t); ws.off("message", on); resolve({ provider, model, ok, why, used: model, text: text.trim().slice(0, 60) }); };
    const t = setTimeout(() => done(false, "超时 150s"), 150000);
    const on = (raw) => {
      const m = JSON.parse(raw);
      if (m.type !== "commit_suggest" || m.sessionId !== sid) return;
      done(!!m.ok && !!m.message, m.ok ? `${Date.now() - t0}ms` : m.error, m.message || "");
    };
    ws.on("message", on);
    ws.send(JSON.stringify({ type: "commit_suggest", sessionId: sid, ai: true, hints: "- 加了 add 函数\n- 把 add 改名 sum" }));
  });
}

function runOne(ws, provider, model) {
  return new Promise((resolve) => {
    let sid = null, text = "", used = "", bg = [], second = false;
    const compact = process.env.PV_MODE === "compact" && provider === "codex";
    let compactPhase = 0, compactBoundary = false, contextTokens = 0;
    const claudeMenu = process.env.PV_MODE === "claude-menu" && provider === "claude";
    let subscriptionRejected = false, checkingMenu = false;
    const prompt = (text) => ws.send(JSON.stringify({ type: "user_message", sessionId: sid, content: [{ type: "text", text }] }));
    const done = (ok, why) => { clearTimeout(t); ws.off("message", on); resolve({ provider, model, ok, why, used, text: text.trim().slice(0, 60) }); };
    const t = setTimeout(() => done(false, "超时 120s"), 120000);
    const on = (raw) => {
      const m = JSON.parse(raw);
      if (checkingMenu && m.type === "models" && m.sessionId === "__home__") {
        const hasClaude = m.models.some((r) => /^(claude-|default$|opus|sonnet|haiku|fable)/.test(r.resolvedModel || r.model || r.value));
        return done(hasClaude !== subscriptionRejected && !subscriptionRejected,
          `Claude 菜单=${hasClaude ? "显示" : "隐藏"}${subscriptionRejected ? "，订阅拒绝（模型未测成）" : ""}${hasClaude === subscriptionRejected ? "，过滤不符" : ""}`);
      }
      if (FIXED && m.type === "history" && m.sessionId === sid) {
        if (!m.messages?.some((message) => JSON.stringify(message).includes("543617"))) return done(false, "本地历史缺过期消息");
        prompt("从本次请求提供的闲聊记录中找出测试标签 CC-RECENT 和 CC-OLD 的值。缺失即输出 NONE。只输出两项值，用空格隔开，不调用工具。");
        return;
      }
      if (m.type === "session_created" && !sid) { sid = m.sessionId; if (BG) ws.send(JSON.stringify({ type: "set_auto_approve", sessionId: sid, on: true })); ws.send(JSON.stringify({ type: "user_message", sessionId: sid, content: [{ type: "text", text: PROMPT }] })); return; }
      if (!sid || m.sessionId !== sid) return;
      if (m.type === "session_error") return done(false, m.error);
      if (m.type === "context_usage" && m.rid === sid) {
        if (m.error) return done(false, m.error);
        const { totalTokens, maxTokens, rawMaxTokens, categories } = m.data;
        const ok = totalTokens > 0 && maxTokens > 0 && categories.some(c => c.tokens > 0 && !c.isDeferred && (!c.kind || c.kind === "used"));
        return done(ok, `context=${totalTokens}/${rawMaxTokens || maxTokens} max=${maxTokens} ${categories.map(c => (c.id || c.name) + "=" + c.tokens).join(" ")}`);
      }
      if (m.type !== "sdk") return;
      const s = m.message;
      // CLI 遇 429/5xx 会退避重试十来次,干等没意义:第一次重试就判失败,把原因带出来(欠费也是 429)
      if (s.type === "system" && s.subtype === "api_retry") return done(false, `api_retry status=${s.error_status} ${String(s.error ?? "").slice(0, 120)}`);
      if (s.type === "system" && s.subtype === "background_tasks_changed") bg = s.tasks || [];
      if (claudeMenu && s.type === "assistant" && s.error === "oauth_org_not_allowed") subscriptionRejected = true;
      if (s.type === "assistant") { used = s.message?.model || used; text += (s.message?.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""); }
      if (BG && s.type === "result") {
        if (!bg.length) return done(false, second ? "第二轮时后台命令没了" : `没起后台命令 ${s.subtype}`);
        if (!second) { second = true; text = ""; ws.send(JSON.stringify({ type: "user_message", sessionId: sid, content: [{ type: "text", text: "只回复两个字母:ok。不要调用工具。" }] })); return; }
        for (const k of bg) ws.send(JSON.stringify({ type: "stop_task", sessionId: sid, taskId: k.task_id }));
      }
      if (compact && s.type === "system") {
        if (s.subtype === "compact_boundary") compactBoundary = !!s.compact_metadata?.context_usage_pending;
        if (s.subtype === "codex_context_usage") contextTokens = s.tokens;
      }
      if (s.type === "result") {
        if (claudeMenu && (subscriptionRejected || (s.subtype === "success" && !s.is_error && text.trim()))) {
          checkingMenu = true;
          ws.send(JSON.stringify({ type: "get_models", sessionId: "__home__" }));
          return;
        }
        if (compact) {
          if (s.subtype !== "success" || s.is_error) return done(false, `compact phase=${compactPhase}: ${s.subtype}`);
          if (compactPhase === 0) {
            if (!text.trim() || !contextTokens) return done(false, "缺初始回复或上下文用量");
            compactPhase = 1; contextTokens = 0;
            prompt("/compact");
            return;
          }
          if (compactPhase === 1) {
            if (!compactBoundary || contextTokens) return done(false, "压缩后未撤下旧用量");
            compactPhase = 2; text = "";
            prompt(PROMPT);
            return;
          }
          return done(!!text.trim() && contextTokens > 0, `compact 完成，下一轮 context=${contextTokens}`);
        }
        if (process.env.PV_MODE === "context" && s.subtype === "success" && !s.is_error && text.trim()) {
          ws.send(JSON.stringify({ type: "context_usage", sessionId: sid, rid: sid, preview: true }));
          return;
        }
        if (FIXED && s.subtype === "success" && !s.is_error) {
          return done(/^807426\s+NONE[.!。]?$/i.test(text.trim()), "检查过期历史与模型输入分离");
        }
        const u = s.usage || {};
        const tok = `in=${(u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)} out=${u.output_tokens || 0}`;
        done(s.subtype === "success" && !s.is_error && !!text.trim(), `${s.subtype}${s.is_error ? " is_error" : ""} ${tok}`);
      }
    };
    ws.on("message", on);
    if (FIXED) {
      sid = FIXED_CHAT_ID;
      if (model) ws.send(JSON.stringify({ type: "set_model", sessionId: sid, model }));
      ws.send(JSON.stringify({ type: "reopen_session", sessionId: sid, paged: true }));
    } else ws.send(JSON.stringify({ type: "create_session", cwd: CWD, title: `pv-${provider}`, model }));
  });
}

setTimeout(async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/?token=${TOKEN}`);
  await new Promise((r, j) => { ws.on("open", r); ws.on("error", j); });
  const res = [];
  for (const [i, [p, m]] of targets.entries()) {
    const r = await (COMMIT ? runCommit : runOne)(ws, p, m); // 一家一家来,不并发,出问题好认
    res.push(r);
    console.log(`##PROGRESS ${i + 1}/${targets.length} ${p}: ${r.ok ? "✓" : "✗"} ${m} 实际=${r.used} ${r.why} 「${r.text}」`);
  }
  const bad = res.filter((r) => !r.ok);
  console.log(bad.length ? `✗ ${bad.map((r) => r.provider).join(",")} 失败` : `✓ ${res.length} 家全过`);
  process.exit(bad.length ? 1 : 0);
}, 2500);
