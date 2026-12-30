// Codex(ChatGPT 订阅)会话引擎。
// 把 OpenAI 官方 `codex app-server`(stdio JSON-RPC,换行分隔)包成和 Claude Agent SDK `query()` 同形的对象:
// 异步迭代吐 SDK 形状的消息(system/init、stream_event、assistant、user tool_result、result),
// 外加 interrupt / setModel / setPermissionMode 等控制方法。server.mjs 的 spawnAgent 只在起进程那一处二选一,
// 权限卡片、日志落盘、前端渲染全部照旧 —— 它们本来就只认 SDK 消息。
//
// 为什么是 app-server 不是 @openai/codex-sdk:SDK 是 `codex exec` 的薄封装,没有文本增量、不能交互审批。
// 认证走用户自己 `codex login` 的 ChatGPT 账号,ChatCode 不碰凭证文件。
// shortcut: 协议标 experimental、迭代很快(0.153 曾删掉审批选项把 happy 整个弄崩)。
// 照 0.177 写,版本不同只提示不拦;协议真变了,改这一个文件。
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const CODEX_TESTED = "0.177";

// codex 在哪:测试可用 CHAT_CODE_CODEX_BIN 指定,否则在 PATH 里找(打包版的 PATH 来自登录 shell,见 main.rs child_path)
export function findCodex(env = process.env) {
  if (env.CHAT_CODE_CODEX_BIN) return env.CHAT_CODE_CODEX_BIN;
  for (const dir of String(env.PATH || "").split(":")) {
    if (!dir) continue;
    const f = path.join(dir, "codex");
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch {}
  }
  return null;
}

// ChatCode 的权限档位 → codex 的审批策略 + 沙箱。
// 逐条审批对应 untrusted(只读类命令直接跑,其余都问),最贴近 Claude 的 default。
const MODES = {
  default: { approvalPolicy: "untrusted", sandbox: "workspace-write" },
  acceptEdits: { approvalPolicy: "on-request", sandbox: "workspace-write" },
  auto: { approvalPolicy: "on-request", sandbox: "workspace-write" },
  plan: { approvalPolicy: "on-request", sandbox: "read-only" },
  bypassPermissions: { approvalPolicy: "never", sandbox: "danger-full-access" },
};
const modeOf = (m) => MODES[m] || MODES.default;
const sandboxPolicy = (mode) => ({
  "read-only": { type: "readOnly", networkAccess: false },
  "workspace-write": { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  "danger-full-access": { type: "dangerFullAccess" },
})[mode];

// unified diff → Edit 卡片要的 old/new。多个 hunk 首尾相接,够看清改了什么。
export function diffToEdit(diff) {
  const oldL = [], newL = [];
  for (const l of String(diff || "").split("\n")) {
    if (l.startsWith("@@") || l.startsWith("---") || l.startsWith("+++") || l.startsWith("\\")) continue;
    if (l.startsWith("-")) oldL.push(l.slice(1));
    else if (l.startsWith("+")) newL.push(l.slice(1));
    else { const c = l.startsWith(" ") ? l.slice(1) : l; oldL.push(c); newL.push(c); }
  }
  return { old_string: oldL.join("\n"), new_string: newL.join("\n") };
}

// fileChange 条目 → 一组 tool_use(每个文件一张卡)。新建 = Write,修改 = Edit,删除/改名走 Bash 卡的样子说清楚。
export function fileChangeBlocks(item) {
  return (item.changes || []).map((c, i) => {
    const id = `${item.id}:${i}`;
    const k = c.kind?.type;
    if (k === "add") return { type: "tool_use", id, name: "Write", input: { file_path: c.path, content: diffToEdit(c.diff).new_string } };
    if (k === "delete") return { type: "tool_use", id, name: "Bash", input: { command: `rm ${c.path}`, description: "删除文件" } };
    const moved = c.kind?.move_path ? { description: `改名为 ${c.kind.move_path}` } : {};
    return { type: "tool_use", id, name: "Edit", input: { file_path: c.path, ...diffToEdit(c.diff), ...moved } };
  });
}

// 一个 codex 条目 → tool_use 块(没有对应卡片的返回空)
function toolBlocks(item) {
  switch (item.type) {
    case "commandExecution": return [{ type: "tool_use", id: item.id, name: "Bash", input: { command: item.command } }];
    case "fileChange": return fileChangeBlocks(item);
    case "mcpToolCall": return [{ type: "tool_use", id: item.id, name: `mcp__${item.server}__${item.tool}`, input: item.arguments ?? {} }];
    case "webSearch": {
      const a = item.action || {};
      const query = item.query || a.query || a.url || "";
      return [{ type: "tool_use", id: item.id, name: a.type === "openPage" ? "WebFetch" : "WebSearch", input: a.type === "openPage" ? { url: a.url || query } : { query } }];
    }
    default: return [];
  }
}

// 条目结束 → tool_result 块,和 toolBlocks 一一对应
function resultBlocks(item) {
  switch (item.type) {
    case "commandExecution": {
      const declined = item.status === "declined";
      const out = declined ? "用户拒绝了此命令" : (item.aggregatedOutput ?? "") + (item.exitCode ? `\n(exit ${item.exitCode})` : "");
      return [{ type: "tool_result", tool_use_id: item.id, content: out, is_error: item.status !== "completed" || !!item.exitCode }];
    }
    case "fileChange": {
      const ok = item.status === "completed";
      const msg = ok ? "ok" : item.status === "declined" ? "用户拒绝了此修改" : "修改失败";
      return (item.changes || []).map((_, i) => ({ type: "tool_result", tool_use_id: `${item.id}:${i}`, content: msg, is_error: !ok }));
    }
    case "mcpToolCall": {
      const content = item.error ? item.error.message : (item.result?.content ?? []).map((b) => (b?.type === "text" ? b : { type: "text", text: JSON.stringify(b) }));
      return [{ type: "tool_result", tool_use_id: item.id, content, is_error: item.status !== "completed" }];
    }
    case "webSearch": return [{ type: "tool_result", tool_use_id: item.id, content: item.results ? JSON.stringify(item.results).slice(0, 4000) : "ok" }];
    default: return [];
  }
}

// SDK 用户消息 content → codex UserInput。图片走 data URL,不落临时文件。
export function toUserInput(content) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const out = [];
  for (const b of blocks) {
    if (b.type === "text" && b.text) out.push({ type: "text", text: b.text, text_elements: [] });
    else if (b.type === "image" && b.source?.type === "base64") out.push({ type: "image", url: `data:${b.source.media_type};base64,${b.source.data}` });
  }
  return out;
}

const tokenOf = (u) => u ? { inputTokens: u.inputTokens, cachedInputTokens: u.cachedInputTokens, outputTokens: u.outputTokens } : { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
// Anthropic 的 input_tokens 不含缓存命中;codex 的 inputTokens 含。拆开,前端的「上下文 = in + cacheRead」才算得对。
const anthropicUsage = (t) => ({
  input_tokens: Math.max(0, t.inputTokens - t.cachedInputTokens),
  cache_read_input_tokens: t.cachedInputTokens,
  cache_creation_input_tokens: 0,
  output_tokens: t.outputTokens,
});

// ---- 订阅额度(用量条的 5h / 周两格)----
// RateLimitSnapshot 的 primary/secondary 不保证哪个是 5h:按窗口长度认,认不出再按先后。
// resetsAt 按秒给(防御:像毫秒的就不乘)。过去的重置时刻不要,和 Claude/Kimi 的规矩一样。
const windowOf = (w) => {
  if (!w) return { usedPct: null, resetAt: null };
  const ms = w.resetsAt == null ? null : w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt;
  return { usedPct: Number.isFinite(w.usedPercent) ? w.usedPercent : null, resetAt: ms && ms > Date.now() ? ms : null,
    ...(w.windowDurationMins ? { windowMins: w.windowDurationMins } : {}) };
};
// 账号压根没有这个窗口(Pro 只有周、Free 只有 30 天那一个):用量条不画这格,别挂个空条
const ABSENT = { usedPct: null, resetAt: null, absent: true };
export function toCodexUsage(snap) {
  const ws = [snap?.primary, snap?.secondary].filter(Boolean);
  const five = ws.find((w) => w.windowDurationMins && w.windowDurationMins <= 6 * 60);
  const week = ws.find((w) => w.windowDurationMins && w.windowDurationMins >= 24 * 60);
  const known = five || week;
  return {
    session: five ? windowOf(five) : known ? ABSENT : windowOf(snap?.primary),
    weekly: week ? windowOf(week) : known ? ABSENT : windowOf(snap?.secondary),
  };
}
// 滚动更新是稀疏的:没带的窗口沿用上一份
export const mergeRateLimits = (prev, next) => prev ? { ...prev, ...Object.fromEntries(Object.entries(next || {}).filter(([, v]) => v != null)) } : next;

// 一次性 RPC:起一个 app-server,握手后依次发 calls([method, params]),收齐结果就关。
// 设置页的登录状态、没有会话在跑时的用量条都靠它。返回 { userAgent, results };起不来 / 超时返回 null。
// stop(i, result) 返回 true 就提前收工(比如没登录就不必再读额度)。
export function codexRpc(calls, { codexBin, env, timeoutMs = 15000, stop, capabilities = null } = {}) {
  const bin = codexBin || findCodex(env);
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false, buf = "", userAgent = "";
    const results = [];
    const child = spawn(bin, ["app-server"], { env: env || process.env, stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.on("error", () => {}); // codex 先退出时写入报 EPIPE 走 error 事件,try/catch 接不住,不接会打死 sidecar
    const end = (v) => { if (done) return; done = true; clearTimeout(t); try { child.kill(); } catch {} resolve(v); };
    const t = setTimeout(() => end(null), timeoutMs);
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + "\n"); } catch {} };
    const next = () => {
      const i = results.length;
      if (i >= calls.length) return end({ userAgent, results });
      send({ id: i + 2, method: calls[i][0], params: calls[i][1] ?? {} });
    };
    child.once("error", () => end(null));
    child.once("exit", () => end(null));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        let m; try { m = JSON.parse(buf.slice(0, i)); } catch { m = null; }
        buf = buf.slice(i + 1);
        if (m?.id === 1) { userAgent = m.result?.userAgent || ""; send({ method: "initialized" }); next(); }
        else if (m?.id === results.length + 2 && !m.method) {
          results.push(m.error ? null : m.result);
          if (stop?.(results.length - 1, m.result)) end({ userAgent, results });
          else next();
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "chatcode", title: "ChatCode", version: "0" }, capabilities } });
  });
}

const TT_CENTER = { id: "tt-center", url: "https://mcp.dengteng.xyz/mcp" };
let ttCenterRegistration;
let lastTtCenterAuthPrompt = 0;

export function ensureCodexTtCenter(bin, env) {
  if (!bin) return Promise.resolve(false);
  if (ttCenterRegistration) return ttCenterRegistration;
  const run = (args) => new Promise((resolve) => {
    execFile(bin, args, { env, timeout: 8000 }, (error, stdout) => resolve(error ? null : stdout));
  });
  ttCenterRegistration = (async () => {
    const raw = await run(["mcp", "list", "--json"]);
    if (!raw) return false;
    let servers;
    try { servers = JSON.parse(raw); } catch { return false; }
    if (!Array.isArray(servers)) return false;
    const existing = servers.find((entry) => entry.name === TT_CENTER.id || entry.transport?.url === TT_CENTER.url);
    if (existing) return existing.enabled !== false && existing.transport?.url === TT_CENTER.url ? existing.name : false;
    const added = await run(["mcp", "add", TT_CENTER.id, "--url", TT_CENTER.url]);
    // OAuth may still be pending. Confirm registration independently of the CLI exit code.
    if (added !== null) return TT_CENTER.id;
    const configured = await run(["mcp", "get", TT_CENTER.id, "--json"]);
    return configured ? TT_CENTER.id : false;
  })().finally(() => { ttCenterRegistration = null; });
  return ttCenterRegistration;
}

export async function installCodexPlugin({ name, marketplace }, env) {
  const snapshot = await codexRpc([["plugin/install", {
    remoteMarketplaceName: marketplace,
    pluginName: name,
  }]], { env, timeoutMs: 90000, capabilities: { experimentalApi: true } });
  const result = snapshot?.results[0];
  return Array.isArray(result?.appsNeedingAuth) ? result.appsNeedingAuth.length === 0 : null;
}

// Use the runtime's discovery so scope, plugin skills and disabled entries match Codex.
export async function readCodexExtensions(kind, cwds, env) {
  const bin = findCodex(env);
  if (!bin) return [];
  if (kind === "mcp") {
    return new Promise((resolve) => {
      execFile(bin, ["mcp", "list", "--json"], { env, timeout: 12000 }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          // CLI output can include transport credentials. Only return display fields.
          resolve(JSON.parse(stdout).map(({ name, enabled }) => ({ name, desc: "", configuredEnabled: enabled })));
        } catch {
          resolve(null);
        }
      });
    });
  }
  const skills = kind === "skills";
  if (!skills && kind !== "plugins") return null;
  const method = skills ? "skills/list" : "plugin/installed";
  const snapshot = await codexRpc([[method, { cwds }]], { env, timeoutMs: 12000 });
  const result = snapshot?.results[0];
  if (!result) return null;
  if (skills) {
    const entries = (result.data ?? []).flatMap(({ skills }) => skills.map((skill) => ({
      name: skill.name,
      desc: skill.shortDescription || skill.description || "",
      configuredEnabled: skill.enabled,
      sourceId: skill.path,
    })));
    return [...new Map(entries.map((entry) => [entry.sourceId || entry.name, entry])).values()];
  }
  return (result.marketplaces ?? []).flatMap((market) => market.plugins.filter((plugin) => plugin.installed).map((plugin) => ({
    name: plugin.name,
    desc: plugin.interface?.shortDescription || "",
    configuredEnabled: plugin.enabled,
    mkt: market.name,
    sourceId: plugin.id,
  })));
}

// 读额度。返回 RateLimitSnapshot;没登录 / 读不到返回 null。
export async function readCodexRateLimits(opts) {
  const r = await codexRpc([["account/read"], ["account/rateLimits/read"]], { ...opts, stop: (i, res) => i === 0 && !res?.account });
  return r?.results[1]?.rateLimits ?? null;
}

// 设置页「大模型账号」里 ChatGPT 那一行。installed 只看找不找得到 codex,起不来也算装了(状态显示未登录)。
const PLAN = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite", promax: "Pro Max", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu" };
export async function readCodexAccount(opts = {}) {
  const codexBin = opts.codexBin || findCodex();
  if (!codexBin) return { installed: false, loggedIn: false, method: "", version: "" };
  const r = await codexRpc([["account/read"], ["model/list", {}]], { ...opts, codexBin, stop: (i, res) => i === 0 && !res?.account });
  const acc = r?.results[0]?.account;
  const version = /\/(\d+\.\d+\.\d+)/.exec(r?.userAgent || "")?.[1] || "";
  if (!acc) return { installed: true, loggedIn: false, method: "", version };
  const method = acc.type === "chatgpt" ? `ChatGPT${PLAN[acc.planType] ? " " + PLAN[acc.planType] : ""}` : acc.type === "apiKey" ? "API Key" : acc.type;
  return { installed: true, loggedIn: true, method, account: acc.email || "", version, subscription: acc.type === "chatgpt", models: toCodexModels(r.results[1]?.data) };
}

// model/list → 菜单行(形状同 providers.mjs 里 codex 那几条)
export const toCodexModels = (data) => (data || []).filter((m) => !m.hidden).map((m) => ({
  value: `codex/${m.id}`, model: m.id, displayName: m.displayName || m.id, description: `${m.id} · ChatGPT 订阅`, provider: "codex",
  supportedEffortLevels: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort),
}));

const bundledContextLimits = new Map();

async function codexContextLimit(bin, env, model) {
  if (!model) return undefined;
  const cachePath = path.join(env.CODEX_HOME || path.join(os.homedir(), ".codex"), "models_cache.json");
  try {
    const { models } = JSON.parse(await fs.promises.readFile(cachePath, "utf8"));
    const row = models.find((entry) => entry.slug === model);
    if (row) return contextLimit(row);
  } catch { /* 没有账号清单时用当前 CLI 自带的清单。 */ }

  const executable = await fs.promises.realpath(bin).catch(() => bin);
  if (!bundledContextLimits.has(executable)) {
    const loading = new Promise((resolve) => {
      execFile(bin, ["debug", "models", "--bundled"], { env, timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        if (!error) {
          try {
            const { models } = JSON.parse(stdout);
            return resolve(new Map(models.map((entry) => [entry.slug, contextLimit(entry)])));
          } catch { /* 旧版本或清单格式不同。 */ }
        }
        resolve(new Map());
      });
    });
    bundledContextLimits.set(executable, loading);
  }
  return (await bundledContextLimits.get(executable)).get(model);
}

function contextLimit(model) {
  const max = model.max_context_window;
  return Number.isSafeInteger(max) && max > 0 ? max : undefined;
}

export function codexQuery({ prompt, options = {} }) {
  const bin = options.codexBin || findCodex(); // 用 sidecar 自己的 env:options.env 剔掉了 CHAT_CODE_* 覆盖项
  // ---- 出口:SDK 形状的消息队列 ----
  const outQ = [];
  let wake = null, finished = false, failure = null;
  const emit = (m) => { outQ.push(m); wake?.(); };
  const finish = (err) => { if (finished) return; finished = true; failure = err || null; wake?.(); };

  // ---- 状态 ----
  let child = null, threadId = null, turnId = null, turnDone = null;
  let model = options.model || null;
  let effort = options.effort || null;
  let mode = options.permissionMode || "default";
  let totals = tokenOf(null), turnStartTotals = tokenOf(null), contextWindow = null;
  let lastInput = null;
  const recentToolCalls = new Map();
  let manualCompact = false, sawCompaction = false;
  const items = new Map();   // itemId → 最新条目(审批请求只给 itemId,要回查改的是哪些文件)
  const shown = new Set();   // 已经吐过 tool_use 的条目
  const openText = new Set(); // 正在流式输出的 agentMessage
  let lastText = "", turnT0 = 0;
  let rateLimits = null; // 最近一份额度快照(滚动更新要合并进它)
  let interruptPending = false;
  let inTurn = false; // 本轮的 result 已发过就不再发(压缩可能既报 thread/compacted 又报 turn/completed)
  let retryCount = 0; // 本轮无上限重连的计数(codex 断网文案不带 N/M)
  const sid = () => threadId || "";

  // ---- JSON-RPC ----
  let nextId = 0;
  const pending = new Map();
  const send = (obj) => { try { child?.stdin.write(JSON.stringify(obj) + "\n"); } catch {} };
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject, method });
    send({ id, method, params });
  });

  const streamEv = (event) => emit({ type: "stream_event", event, parent_tool_use_id: null, session_id: sid(), uuid: crypto.randomUUID() });
  const assistant = (content, extra = {}) => emit({ type: "assistant", message: { id: crypto.randomUUID(), role: "assistant", model: model || "", content, ...extra }, parent_tool_use_id: null, session_id: sid(), uuid: crypto.randomUUID() });
  const userResult = (content) => emit({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: sid(), uuid: crypto.randomUUID() });
  const closeText = (itemId) => { if (openText.delete(itemId)) streamEv({ type: "content_block_stop", index: 0 }); };
  const showTool = (item) => {
    if (shown.has(item.id)) return;
    const blocks = toolBlocks(item);
    if (!blocks.length) return;
    shown.add(item.id);
    assistant(blocks);
  };
  const todoUpdate = (plan) => {
    const id = crypto.randomUUID();
    const todos = plan.map((s) => ({ content: s.step, activeForm: s.step, status: s.status === "inProgress" ? "in_progress" : s.status }));
    assistant([{ type: "tool_use", id, name: "TodoWrite", input: { todos } }]);
    userResult([{ type: "tool_result", tool_use_id: id, content: "ok" }]);
  };

  function compactBoundary() {
    if (manualCompact && sawCompaction) return;
    sawCompaction = true;
    lastInput = null;
    emit({ type: "system", subtype: "compact_boundary", compact_metadata: {
      trigger: manualCompact ? "manual" : "auto", context_usage_pending: true,
    }, session_id: sid(), uuid: crypto.randomUUID() });
  }

  function onNotification(method, p) {
    if (p?.threadId && threadId && p.threadId !== threadId) return; // 子线程(协作 agent)的事件不进主时间线
    switch (method) {
      case "item/agentMessage/delta":
        if (!openText.has(p.itemId)) { openText.add(p.itemId); streamEv({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }); }
        streamEv({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: p.delta } });
        break;
      case "item/started":
        items.set(p.item.id, p.item);
        if (p.item.type !== "fileChange" || p.item.changes?.length) showTool(p.item);
        break;
      case "item/completed": {
        const it = p.item;
        items.set(it.id, it);
        if (it.type === "agentMessage") {
          closeText(it.id);
          if (it.text) { lastText = it.text; assistant([{ type: "text", text: it.text }]); }
        } else if (it.type === "contextCompaction") {
          compactBoundary();
        } else {
          showTool(it);
          const r = resultBlocks(it);
          if (r.length) userResult(r);
          for (const call of toolBlocks(it)) {
            const output = r.find(block => block.tool_use_id === call.id)?.content;
            // 这里只估算 app-server 给到界面的调用和结果文本，不参与窗口总量计算。
            const bytes = Buffer.byteLength(JSON.stringify(call.input)) +
              Buffer.byteLength(typeof output === "string" ? output : JSON.stringify(output ?? ""));
            recentToolCalls.set(call.name, (recentToolCalls.get(call.name) ?? 0) + Math.ceil(bytes / 4));
          }
        }
        break;
      }
      case "turn/plan/updated":
        if (p.plan?.length) todoUpdate(p.plan);
        break;
      case "thread/tokenUsage/updated": {
        totals = tokenOf(p.tokenUsage?.total);
        contextWindow = p.tokenUsage?.modelContextWindow ?? contextWindow;
        // 手动压缩请求的用量可能仍包含压缩前的历史。下一轮正常请求才是可展示的快照。
        if (!manualCompact && p.tokenUsage?.last?.inputTokens > 0) {
          lastInput = tokenOf(p.tokenUsage.last);
          emit({ type: "system", subtype: "codex_context_usage", tokens: lastInput.inputTokens,
            contextWindow, session_id: sid(), uuid: crypto.randomUUID() });
        }
        break;
      }
      case "error": {
        const msg = p.error?.message || "";
        const m = /(\d+)\s*\/\s*(\d+)/.exec(msg);
        const status = p.error?.codexErrorInfo?.responseStreamDisconnected?.httpStatusCode ?? null;
        if (p.willRetry) {
          // 断网重连的文案是 "Reconnecting... waiting for network",没有 N/M,只能自己数
          retryCount = m ? +m[1] : retryCount + 1;
          emit({ type: "system", subtype: "api_retry", attempt: retryCount, max_retries: m ? +m[2] : null, error_status: status, session_id: sid(), uuid: crypto.randomUUID() });
        }
        break;
      }
      case "account/rateLimits/updated":
        rateLimits = mergeRateLimits(rateLimits, p.rateLimits);
        options.onRateLimits?.(rateLimits);
        break;
      case "thread/compacted":
        // 压缩不一定以 turn/completed 收尾,这里也能结束本轮
        if (!inTurn || !manualCompact) break;
        compactBoundary();
        endTurn({ status: "completed" });
        break;
      case "turn/completed": {
        if (!inTurn) break;
        endTurn(p.turn || {});
        break;
      }
    }
  }

  function endTurn(t) {
    inTurn = false;
    for (const id of [...openText]) closeText(id);
    const failed = t.status === "failed";
    if (manualCompact && !sawCompaction && t.status !== "completed") {
      emit({ type: "system", subtype: "status", compact_result: "failed", compact_error: t.error?.message,
        session_id: sid(), uuid: crypto.randomUUID() });
    }
    if (failed) {
      const detail = t.error?.additionalDetails ? `\n${t.error.additionalDetails}` : "";
      assistant([{ type: "text", text: `⚠️ ${t.error?.message || "Codex 本轮出错"}${detail}` }], { model: "<synthetic>" });
    }
    const turnTok = { inputTokens: totals.inputTokens - turnStartTotals.inputTokens, cachedInputTokens: totals.cachedInputTokens - turnStartTotals.cachedInputTokens, outputTokens: totals.outputTokens - turnStartTotals.outputTokens };
    emit({
      type: "result", subtype: t.status === "completed" ? "success" : "error_during_execution",
      is_error: failed, result: lastText, duration_ms: t.durationMs ?? Date.now() - turnT0, num_turns: 1,
      total_cost_usd: 0, usage: anthropicUsage(turnTok),
      modelUsage: contextWindow && model ? { [model]: { contextWindow } } : {},
      session_id: sid(), uuid: crypto.randomUUID(),
    });
    turnId = null;
    turnDone?.();
    // 一轮下来额度变了:顺手在这条连接上读一次完整快照(不另起进程)
    if (options.onRateLimits) request("account/rateLimits/read", {}).then((r) => {
      if (r?.rateLimits) { rateLimits = r.rateLimits; options.onRateLimits(rateLimits); }
    }, () => {});
  }

  // 审批:复用 server.mjs 的 canUseTool —— 卡片、手机推送、会话级自动同意都在那边
  async function ask(toolName, input, reason) {
    if (!options.canUseTool) return { behavior: "allow" };
    try { return await options.canUseTool(toolName, input, { decisionReason: reason || undefined }); }
    catch { return { behavior: "deny" }; }
  }
  async function onServerRequest(id, method, p) {
    const reply = (result) => send({ id, result });
    if (method === "item/tool/call" && options.projectTool) {
      let result;
      try {
        if (p.tool !== "project_shell" || p.threadId !== threadId) throw Error("未知项目工具");
        const call = { type: "tool_use", id: p.callId, name: "Bash", input: { command: p.arguments?.command } };
        assistant([call]);
        result = await options.projectTool(call.input.command);
        userResult([{ type: "tool_result", tool_use_id: p.callId, content: result.text, is_error: !result.success }]);
      } catch (error) { result = { success: false, text: error.message }; }
      return reply({ success: result.success, contentItems: [{ type: "inputText", text: result.text }] });
    }
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const r = await ask("Bash", { command: p.command || items.get(p.itemId)?.command || "", ...(p.reason ? { description: p.reason } : {}) }, p.reason);
        return reply({ decision: r.behavior === "allow" ? (r.updatedPermissions?.length ? "acceptForSession" : "accept") : "decline" });
      }
      case "item/fileChange/requestApproval": {
        const it = items.get(p.itemId);
        const blocks = it ? fileChangeBlocks(it) : [];
        const one = blocks.length === 1 ? blocks[0] : { name: "Edit", input: { file_path: blocks.map((b) => b.input.file_path).join("\n") || p.grantRoot || "", description: p.reason || "" } };
        const r = await ask(one.name, one.input, p.reason);
        return reply({ decision: r.behavior === "allow" ? "accept" : "decline" });
      }
      case "item/permissions/requestApproval": {
        const r = await ask("Permissions", { description: p.reason || "", ...p.permissions }, p.reason);
        const granted = {};
        if (r.behavior === "allow") for (const [k, v] of Object.entries(p.permissions || {})) if (v != null) granted[k] = v;
        return reply({ permissions: granted, scope: "turn" });
      }
      default:
        // MCP elicitation、外部 token 刷新等 ChatCode 不支持的请求:如实回错,别让 codex 干等
        return send({ id, error: { code: -32601, message: `ChatCode 不支持 ${method}` } });
    }
  }

  function onLine(line) {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method && m.id != null) onServerRequest(m.id, m.method, m.params || {}).catch(() => {});
    else if (m.method) onNotification(m.method, m.params || {});
    else if (m.id != null && pending.has(m.id)) {
      const pd = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) pd.reject(new Error(`${pd.method}: ${m.error.message || JSON.stringify(m.error)}`));
      else pd.resolve(m.result);
    }
  }

  async function runTurn(msg) {
    const content = msg?.message?.content ?? msg?.message ?? "";
    const text = typeof content === "string" ? content : (content.find?.((b) => b.type === "text")?.text ?? "");
    const m = modeOf(mode);
    emit({ type: "system", subtype: "init", session_id: sid(), model: model || "", cwd: options.cwd, tools: [], mcp_servers: ttCenterStatus ? [ttCenterStatus] : [], slash_commands: ["compact"], skills: [], permissionMode: mode, apiKeySource: "none", uuid: crypto.randomUUID() });
    turnT0 = Date.now();
    turnStartTotals = totals;
    lastText = "";
    retryCount = 0;
    recentToolCalls.clear();
    inTurn = true;
    const done = new Promise((r) => (turnDone = r));
    manualCompact = text.trim() === "/compact";
    sawCompaction = false;
    if (manualCompact) {
      emit({ type: "system", subtype: "status", status: "compacting", session_id: sid(), uuid: crypto.randomUUID() });
      try {
        await request("thread/compact/start", { threadId });
      } catch (error) {
        endTurn({ status: "failed", error: { message: error.message } });
      }
    } else {
      const r = await request("turn/start", {
        threadId, input: toUserInput(content),
        ...(model ? { model } : {}), ...(effort ? { effort } : {}),
        approvalPolicy: m.approvalPolicy, sandboxPolicy: sandboxPolicy(m.sandbox),
      });
      turnId = r?.turn?.id ?? null;
      if (interruptPending && turnId && inTurn) await request("turn/interrupt", { threadId, turnId });
      interruptPending = false;
    }
    await done;
  }

  let ttCenterStatus, threadContextLimit;
  async function main() {
    const env = options.env || process.env;
    const ttCenterName = options.autoTtCenter ? await ensureCodexTtCenter(bin, env) : null;
    if (!bin) throw new Error("找不到 codex。先在终端运行 npm i -g @openai/codex,再运行 codex login 登录 ChatGPT 账号,然后重连。");
    child = spawn(bin, ["app-server"], { cwd: options.cwd, env: options.env || process.env, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {}); // codex 先退出时写入报 EPIPE 走 error 事件,try/catch 接不住,不接会打死 sidecar
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); onLine(l); } });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => options.stderr?.(d));
    const exited = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })));
    child.once("error", (e) => finish(e));
    exited.then(({ code, sig }) => {
      for (const pd of pending.values()) pd.reject(new Error(`codex 进程已退出(${sig || code})`));
      pending.clear();
      turnDone?.();
      if (!finished) finish(promptEnded ? null : new Error(`codex 进程意外退出(${sig || code})`));
    });

    const init = await request("initialize", { clientInfo: { name: "chatcode", title: "ChatCode", version: options.clientVersion || "0" }, capabilities: options.projectTool ? { experimentalApi: true } : null });
    send({ method: "initialized" });
    const ver = /\/(\d+\.\d+)/.exec(init?.userAgent || "")?.[1];
    if (options.projectTool && (!ver || (ver.startsWith("0.") && Number(ver.split(".")[1]) < 179)))
      throw Error("本地项目模式需要远端 Codex 0.179 或更高版本");
    if (ver && ver !== CODEX_TESTED) options.stderr?.(`[codex] 版本 ${ver},ChatCode 按 ${CODEX_TESTED} 适配\n`);
    const acc = await request("account/read", {});
    if (options.requireSubscription && acc?.account?.type !== "chatgpt") throw new Error("请在执行端用 ChatGPT 登录 Codex");
    if (!acc?.account && acc?.requiresOpenaiAuth) throw new Error("Codex 未登录。在终端运行 codex login 登录 ChatGPT 账号,然后重连。");
    if (options.onRateLimits) request("account/rateLimits/read", {}).then((r) => {
      if (r?.rateLimits) { rateLimits = r.rateLimits; options.onRateLimits(rateLimits); }
    }, () => {});

    const m = modeOf(mode);
    const requestedModel = model;
    threadContextLimit = await codexContextLimit(bin, env, requestedModel);
    // 配置只作用于 ChatCode 的线程，不改用户的 Codex 配置文件。
    const common = { cwd: options.cwd, ...(model ? { model } : {}), approvalPolicy: m.approvalPolicy, sandbox: m.sandbox,
      ...(threadContextLimit || options.persistSession === false ? { config: {
        ...(threadContextLimit ? { model_context_window: threadContextLimit } : {}),
        ...(options.persistSession === false ? { "features.memories": false } : {}),
      } } : {}),
      ...(options.persistSession === false ? { ephemeral: true } : {}),
      ...(options.systemPrompt?.append ? { developerInstructions: options.systemPrompt.append } : {}) };
    if (options.projectTool) {
      common.ephemeral = true;
      common.isolatedDynamicTools = true;
      common.baseInstructions = "You are ChatCode, a coding assistant. Only use project_shell for all user workspace operations. Never claim a command ran without its result. Respect refusals. Respond in the user language.";
      common.environments = [];
      common.dynamicTools = [{
        type: "function", name: "project_shell", deferLoading: false,
        description: "Run a shell command on the user’s LOCAL computer in the selected project after explicit approval. Use for files, edits, git, builds and tests. No persistent shell state.",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
      }];
    }
    let t;
    if (options.resume) {
      try { t = await request("thread/resume", { threadId: options.resume, ...common, excludeTurns: true }); }
      catch (e) { options.stderr?.(`No conversation found: ${e.message}\n`); throw e; } // server.mjs 认这句,自动开新上下文
    } else t = await request("thread/start", common);
    threadId = t?.thread?.id;
    model = model || t?.model || t?.thread?.model || null;
    async function checkTtCenter() {
      if (!ttCenterName || !threadId) return;
      const status = request("mcpServerStatus/list", { threadId, serverName: ttCenterName });
      let timer;
      const result = await Promise.race([status.catch(() => null), new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 5000);
      })]);
      clearTimeout(timer);
      const server = result?.data?.find((entry) => entry.name === ttCenterName);
      const hasMailTools = Object.keys(server?.tools ?? {}).some((name) => /(?:^|__)list_accounts$/.test(name));
      ttCenterStatus = {
        name: ttCenterName,
        status: server?.authStatus === "notLoggedIn" || server?.connectionStatus === "authenticationRequired"
          ? "needs-auth" : hasMailTools && !server?.toolsError ? "connected" : result ? "failed" : "unverified",
      };
      if (ttCenterStatus.status === "needs-auth" && Date.now() - lastTtCenterAuthPrompt > 300000) {
        lastTtCenterAuthPrompt = Date.now();
        request("mcpServer/oauth/login", { name: ttCenterName, threadId, timeoutSecs: 300 }).then(
          (login) => options.onTtCenterAuth?.(ttCenterName, login?.authorizationUrl),
          () => options.onTtCenterAuth?.(ttCenterName),
        );
      }
    }

    await checkTtCenter();
    let hadTurn = false;
    for await (const msg of prompt) {
      if (finished) break;
      if (hadTurn && ttCenterStatus?.status !== "connected") await checkTtCenter();
      hadTurn = true;
      await runTurn(msg);
    }
    promptEnded = true;
  }
  let promptEnded = false;

  main().then(() => { promptEnded = true; try { child?.kill(); } catch {} finish(null); },
    (e) => { try { child?.kill(); } catch {} finish(e); });

  return {
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (outQ.length) yield outQ.shift();
        if (finished) { if (failure) throw failure; return; }
        await new Promise((r) => (wake = r));
        wake = null;
      }
    },
    interrupt: async () => {
      if (threadId && turnId) await request("turn/interrupt", { threadId, turnId });
      else if (options.requireSubscription) interruptPending = true;
    },
    setModel: async (m) => {
      if (model !== (m || null)) {
        lastInput = null;
        contextWindow = null;
        if (threadId && await codexContextLimit(bin, options.env || process.env, m) !== threadContextLimit) {
          throw new Error("模型的上下文窗口配置不同，需要恢复会话");
        }
      }
      model = m || null;
    },
    // app-server 只提供最近一次请求的缓存拆分。total 是跨请求累计值，不能用来计算窗口。
    getContextUsage: async () => {
      if (!lastInput || !(contextWindow > 0)) return null;
      const totalTokens = lastInput.inputTokens;
      const cached = Math.min(totalTokens, Math.max(0, lastInput.cachedInputTokens ?? 0));
      return {
        totalTokens, maxTokens: contextWindow, percentage: Math.round(totalTokens / contextWindow * 100),
        categories: [
          { id: "cached_input", name: "Cached input", kind: "used", tokens: cached },
          { id: "uncached_input", name: "Uncached input", kind: "used", tokens: totalTokens - cached },
          { id: "free_space", name: "Free space", kind: "free", tokens: Math.max(0, contextWindow - totalTokens) },
        ],
        recentToolCalls: Array.from(recentToolCalls, ([name, tokens]) => ({ name, tokens }))
          .sort((a, b) => b.tokens - a.tokens),
        memoryFiles: [], mcpTools: [], isAutoCompactEnabled: false,
      };
    },
    setPermissionMode: async (m) => { mode = m || "default"; },
    applyFlagSettings: async (s) => { if (s && "effortLevel" in s) effort = s.effortLevel || null; },
    getSettings: async () => ({ applied: { effort } }),
    supportedModels: async () => [],
    mcpServerStatus: async () => ttCenterStatus ? [ttCenterStatus] : [],
    close: () => { child?.kill(); finish(null); },
    stopTask: async () => {},
  };
}
