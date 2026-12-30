// node sidecar/codex-agent.test.mjs
// 用假的 app-server(就是本文件带 --fake 参数再跑一遍)走一轮完整对话:流式文本、命令审批、改文件、计划、用量、收尾。
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (process.argv[2] === "--fake") {
  // ---- 假 app-server:按 0.177 协议回话 ----
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const T = "thread-1", U = "turn-1";
  const SNAP = { primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 4102444800 }, secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 4103049600 } };
  let buf = "", approvalId = 900;
  const waits = new Map();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (m.id != null && !m.method) { waits.get(m.id)?.(m.result); continue; }
      if (m.method === "initialize") out({ id: m.id, result: { userAgent: "chatcode/0.177.4 (test)" } });
      else if (m.method === "account/read") out({ id: m.id, result: { account: { type: "chatgpt", email: "a@b.c", planType: "plus" }, requiresOpenaiAuth: true } });
      else if (m.method === "thread/start" || m.method === "thread/resume") {
        if (m.method === "thread/resume") assert.equal(m.params.threadId, T);
        assert.equal(m.params.config?.model_context_window, 872000);
        out({ id: m.id, result: { thread: { id: T, model: "gpt-x" }, model: "gpt-x" } });
      }
      else if (m.method === "model/list") out({ id: m.id, result: { data: [{ id: "gpt-a", displayName: "GPT-A", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }] }, { id: "gpt-h", hidden: true }] } });
      else if (m.method === "account/rateLimits/read") out({ id: m.id, result: { rateLimits: SNAP } });
      else if (m.method === "turn/interrupt") { out({ id: m.id, result: {} }); out({ method: "turn/completed", params: { threadId: T, turn: { id: U, status: "interrupted" } } }); }
      else if (m.method === "turn/start") {
        out({ id: m.id, result: { turn: { id: U, status: "inProgress" } } });
        if (m.params.input[0].text === "hang") continue; // 留给打断测试
        (async () => {
          out({ method: "item/agentMessage/delta", params: { threadId: T, turnId: U, itemId: "a1", delta: "你" } });
          out({ method: "item/agentMessage/delta", params: { threadId: T, turnId: U, itemId: "a1", delta: "好" } });
          out({ method: "item/completed", params: { threadId: T, turnId: U, item: { type: "agentMessage", id: "a1", text: "你好" } } });
          out({ method: "item/started", params: { threadId: T, turnId: U, item: { type: "commandExecution", id: "c1", command: "ls", status: "inProgress" } } });
          const id = ++approvalId;
          const r = await new Promise((res) => { waits.set(id, res); out({ id, method: "item/commandExecution/requestApproval", params: { threadId: T, turnId: U, itemId: "c1", command: "ls" } }); });
          out({ method: "item/completed", params: { threadId: T, turnId: U, item: { type: "commandExecution", id: "c1", command: "ls", status: r.decision === "accept" ? "completed" : "declined", aggregatedOutput: "a.txt", exitCode: 0 } } });
          out({ method: "item/started", params: { threadId: T, turnId: U, item: { type: "fileChange", id: "f1", status: "inProgress", changes: [{ path: "/w/a.txt", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new" }] } } });
          out({ method: "item/completed", params: { threadId: T, turnId: U, item: { type: "fileChange", id: "f1", status: "completed", changes: [{ path: "/w/a.txt", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new" }] } } });
          out({ method: "turn/plan/updated", params: { threadId: T, turnId: U, plan: [{ step: "读代码", status: "completed" }, { step: "改代码", status: "inProgress" }] } });
          out({ method: "item/agentMessage/delta", params: { threadId: "other-thread", turnId: "x", itemId: "z", delta: "子线程不该出现" } });
          out({ method: "thread/tokenUsage/updated", params: { threadId: T, turnId: U, tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 7 }, last: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 7 }, modelContextWindow: 272000 } } });
          out({ method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: 4102444800 } } } });
          out({ method: "turn/completed", params: { threadId: T, turn: { id: U, status: "completed", durationMs: 12 } } });
        })();
      }
    }
  });
} else {
  const { codexQuery, diffToEdit, toUserInput, toCodexUsage, mergeRateLimits, readCodexRateLimits, readCodexAccount } = await import("./codex-agent.mjs");

  // 纯函数
  assert.deepEqual(diffToEdit("--- a\n+++ b\n@@ -1,2 +1,2 @@\n keep\n-old\n+new"), { old_string: "keep\nold", new_string: "keep\nnew" });
  assert.deepEqual(toUserInput([{ type: "text", text: "hi" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QQ==" } }]),
    [{ type: "text", text: "hi", text_elements: [] }, { type: "image", url: "data:image/png;base64,QQ==" }]);

  // 额度窗口:按长度认 5h / 周,不管 primary/secondary 谁先;过去的重置时刻丢掉;秒转毫秒
  const future = Math.floor(Date.now() / 1000) + 3600;
  assert.deepEqual(toCodexUsage({ primary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: future }, secondary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1 } }),
    { session: { usedPct: 30, resetAt: null, windowMins: 300 }, weekly: { usedPct: 9, resetAt: future * 1000, windowMins: 10080 } });
  // Pro 没有 5h 窗:那格标 absent,用量条不画
  assert.deepEqual(toCodexUsage({ primary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: null }, secondary: null }).session, { usedPct: null, resetAt: null, absent: true });
  // Free 只有一个 30 天窗:落在长窗那格,带上时长给前端出「月」
  assert.deepEqual(toCodexUsage({ primary: { usedPercent: 3, windowDurationMins: 43200, resetsAt: null }, secondary: null }),
    { session: { usedPct: null, resetAt: null, absent: true }, weekly: { usedPct: 3, resetAt: null, windowMins: 43200 } });
  // 窗口长度缺失:按先后
  assert.equal(toCodexUsage({ primary: { usedPercent: 1 }, secondary: { usedPercent: 2 } }).weekly.usedPct, 2);
  // 稀疏更新:没带的窗口沿用
  assert.deepEqual(mergeRateLimits({ primary: 1, secondary: 2 }, { primary: 3, secondary: null }), { primary: 3, secondary: 2 });

  // 假 codex = 一个调本文件 --fake 的 shell 脚本
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-fake-"));
  const bin = path.join(dir, "codex");
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(import.meta.url)}" --fake\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-x", max_context_window: 872000 },
    { slug: "gpt-y", max_context_window: 872000 },
    { slug: "gpt-z", max_context_window: 400000 },
  ] }));

  const inputs = [];
  let push;
  const prompt = { async *[Symbol.asyncIterator]() { while (true) { if (inputs.length) { const v = inputs.shift(); if (v === null) return; yield v; } else await new Promise((r) => (push = r)); } } };
  const send = (v) => { inputs.push(v); push?.(); };
  const asks = [], limits = [];
  const q = codexQuery({ prompt, options: { codexBin: bin, cwd: dir, model: "gpt-x", env: { ...process.env, CODEX_HOME: dir }, onRateLimits: (r) => limits.push(r), canUseTool: async (name, input) => { asks.push([name, input]); return { behavior: "allow", updatedInput: input }; } } });

  const got = [];
  const it = q[Symbol.asyncIterator]();
  const until = async (pred) => { while (true) { const { value, done } = await it.next(); assert.ok(!done, "提前结束"); got.push(value); if (pred(value)) return value; } };

  send({ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
  const res = await until((m) => m.type === "result");
  assert.equal(got[0].type, "system"); assert.equal(got[0].subtype, "init"); assert.equal(got[0].session_id, "thread-1");
  const deltas = got.filter((m) => m.type === "stream_event" && m.event.type === "content_block_delta").map((m) => m.event.delta.text).join("");
  assert.equal(deltas, "你好", "子线程的增量不能混进来");
  assert.deepEqual(asks[0], ["Bash", { command: "ls" }]);
  const tools = got.filter((m) => m.type === "assistant").flatMap((m) => m.message.content).filter((b) => b.type === "tool_use");
  assert.deepEqual(tools.map((b) => b.name), ["Bash", "Edit", "TodoWrite"]);
  assert.deepEqual(tools[1].input, { file_path: "/w/a.txt", old_string: "old", new_string: "new" });
  assert.deepEqual(tools[2].input.todos.map((t) => t.status), ["completed", "in_progress"]);
  const results = got.filter((m) => m.type === "user").flatMap((m) => m.message.content);
  assert.deepEqual(results.map((b) => b.tool_use_id), ["c1", "f1:0", tools[2].id], "每张工具卡都有结果");
  assert.equal(results[0].content, "a.txt");
  assert.equal(res.subtype, "success");
  assert.deepEqual(res.usage, { input_tokens: 60, cache_read_input_tokens: 40, cache_creation_input_tokens: 0, output_tokens: 7 });
  assert.equal(res.modelUsage["gpt-x"].contextWindow, 272000);
  const ctx = await q.getContextUsage();
  assert.equal(ctx.totalTokens, 100);
  assert.deepEqual(ctx.categories.map(c => [c.id, c.tokens]), [["cached_input", 40], ["uncached_input", 60], ["free_space", 271900]]);
  await q.setModel("gpt-y");
  assert.equal(await q.getContextUsage(), null);
  await assert.rejects(q.setModel("gpt-z"), /需要恢复会话/);
  await new Promise((r) => setTimeout(r, 100)); // 收尾后那次 rateLimits/read 是异步的
  assert.ok(limits.length >= 3, `启动读一次 + 滚动推送 + 收尾读一次,实际 ${limits.length}`);
  assert.equal(limits.find((l) => l.primary?.usedPercent === 50)?.secondary?.usedPercent, 7, "滚动更新合并进上一份快照");
  assert.equal(limits.at(-1).primary.usedPercent, 42);

  // 打断:turn/interrupt 之后要收到一条非成功的 result
  send({ type: "user", message: { role: "user", content: "hang" } });
  await until((m) => m.type === "system" && m.subtype === "init");
  await new Promise((r) => setTimeout(r, 100)); // 等 turn/start 回包拿到 turnId
  await q.interrupt();
  const r2 = await until((m) => m.type === "result");
  assert.equal(r2.subtype, "error_during_execution");
  assert.equal(r2.is_error, false);

  // 输入流结束 → 进程收掉、迭代正常结束
  send(null);
  assert.equal((await it.next()).done, true);
  // 一次性读额度
  assert.equal((await readCodexRateLimits({ codexBin: bin })).primary.usedPercent, 42);
  assert.equal(await readCodexRateLimits({ codexBin: path.join(dir, "nope") }), null);
  // 设置页登录状态:套餐名、版本号从 userAgent 里抠
  assert.deepEqual(await readCodexAccount({ codexBin: bin }), { installed: true, loggedIn: true, method: "ChatGPT Plus", account: "a@b.c", version: "0.177.4", subscription: true,
    models: [{ value: "codex/gpt-a", model: "gpt-a", displayName: "GPT-A", description: "gpt-a · ChatGPT 订阅", provider: "codex", supportedEffortLevels: ["low"] }] }); // 隐藏模型不进菜单
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("codex-agent ok");
}
