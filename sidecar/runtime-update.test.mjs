import test from "node:test";
import assert from "node:assert/strict";
import { runInstaller, restartForCli } from "./runtime-update.mjs";

const run = (script, signal = new AbortController().signal, timeout) =>
  runInstaller({ bin: process.execPath, args: ["-e", script] }, {}, signal, timeout);

test("安装完成与异常退出只返回状态，不传日志", async () => {
  assert.deepEqual(await run("console.log('private')"), {});
  assert.deepEqual(await run("process.exit(7)"), { error: "command", code: 7 });
});

test("支持启动前取消、运行中取消及超时", async () => {
  const c = new AbortController();
  const waiting = run("setInterval(()=>{},1000)", c.signal);
  setTimeout(() => c.abort(), 100);
  assert.deepEqual(await waiting, { error: "cancelled" });
  assert.deepEqual(await run("process.exit(1)", c.signal), { error: "cancelled" });
  assert.deepEqual(await run("setInterval(()=>{},1000)", undefined, 100), { error: "timeout" });
});

test("仅旧进程无法自动换版时提示重启", () => {
  const sessions = [{ q: {}, cliRuntime: "claude", binReal: "/old" }];
  assert.equal(restartForCli("claude", sessions, "/new"), false);
  assert.equal(restartForCli("claude", sessions, "/old"), true);
  assert.equal(restartForCli("codex", sessions), false);
  sessions.push({ q: {}, cliRuntime: "codex" });
  assert.equal(restartForCli("codex", sessions), true);
});
