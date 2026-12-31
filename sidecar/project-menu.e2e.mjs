// Two independent sidecars joined by a temporary SSH stand-in. No credentials.
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { createWorker } from "./remote-worker.mjs";

const root = fs.mkdtempSync("/tmp/cc-menu-");
const cwd = root + "/project";
fs.mkdirSync(cwd);
const key = randomUUID();
const port = 20000 + Math.floor(Math.random() * 20000);
fs.mkdirSync(root + "/bin");
fs.writeFileSync(root + "/bin/ssh", '#!/bin/sh\nexec /usr/bin/nc -U "' + root + '/worker/agent.sock"\n', {
  mode: 0o700,
});
fs.writeFileSync(
  root + "/settings.json",
  JSON.stringify({ sshHosts: [{ id: "test", label: "Sample", showModels: true, host: "test" }] }),
);
const route = "~" + Buffer.from("deepseek/deepseek-flash").toString("base64url");
const worker = createWorker(
  root,
  {},
  {
    discover: async () => ({ models: [{ model: "gpt-test", displayName: "GPT Test" },
      { model: route, raw: "deepseek-flash", channel: "DeepSeek", vision: false }] }),
    start({ options, prompt }) {
      assert.equal(options.model, route);
      return {
        applyFlagSettings: async () => {},
        async *[Symbol.asyncIterator]() {
          for await (const msg of prompt) {
            assert.equal(
              msg.message.content.some((b) => b.text === "TEST"),
              true,
            );
            yield { type: "system", subtype: "init", session_id: randomUUID(), model: "gpt-test", tools: [] };
            const r = await options.projectTool("printf local >> check.txt");
            yield {
              type: "result",
              subtype: "success",
              is_error: !r.success,
              usage: {},
              modelUsage: {},
              total_cost_usd: 0,
            };
          }
        },
      };
    },
  },
);
await worker.enable();
const server = spawn(process.execPath, ["sidecar/server.mjs"], {
  env: {
    ...process.env,
    HOME: root,
    PATH: root + "/bin:" + process.env.PATH,
    CHAT_CODE_TOKEN: key,
    CHAT_CODE_PORT: String(port),
    CHAT_CODE_DATA_DIR: root,
    DT_NOTIFY_URL: "",
  },
  stdio: ["ignore", "ignore", "inherit"],
});
let ws;
const timer = setTimeout(() => ws?.terminate(), 25000);
try {
  await new Promise((r) => setTimeout(r, 1500));
  ws = new WebSocket("ws://127.0.0.1:" + port + "/?token=" + key);
  const out = (m) => ws.send(JSON.stringify(m));
  let sid,
    turns = 0, requests = 0, granted = false, revoked = false,
    selected = false,
    listed = false;
  const done = new Promise((resolve, reject) => {
    ws.on("error", reject);
    ws.on("close", () => reject(Error("socket closed")));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.type === "session_error") reject(Error(m.error));
      if (m.reqId === "menu") {
        if (!m.ok) return reject(Error(m.error));
        assert.equal(m.models[0].value, "worker:test/gpt-test");
        assert.equal(m.models[1].value, "worker:test/" + route);
        assert.equal(m.models[1].vision, false);
        assert.equal(m.models[1].model, "deepseek-flash");
        out({ type: "create_session", cwd, model: m.models[1].value });
      }
      if (m.type === "session_created") {
        sid = m.sessionId;
        out({ type: "get_models", sessionId: sid });
        // A stale confirmation for another model must not grant anything.
        out({ type: "allow_project_session", sessionId: sid, model: "worker:test/gpt-test" });
        out({ type: "user_message", sessionId: sid, content: [{ type: "text", text: "TEST" }] });
      }
      if (!sid || m.sessionId !== sid) return;
      if (m.type === "models") listed = m.models.some((row) => row.channelLabel === "远程 · Sample · DeepSeek");
      if (m.type === "permission_request") {
        assert(m.input.localProject);
        requests++;
        assert.notEqual(turns, 2, "session grant should cover subsequent commands");
        if (turns === 1) {
          out({ type: "allow_project_session", sessionId: sid, model: "worker:test/" + route });
          return;
        }
        out({ type: "permission_response", sessionId: sid, requestId: m.requestId, behavior: "allow" });
      }
      if (m.type === "sdk" && m.message.subtype === "init") selected = m.message.cwd === cwd;
      if (m.type === "project_approval") {
        if (m.model) granted = true;
        else if (granted) revoked = true;
      }
      if (m.type === "sdk" && m.message.type === "result") {
        if (++turns === 4) return resolve();
        if (turns === 3) out({ type: "set_perm_mode", sessionId: sid, mode: "default" });
        out({ type: "user_message", sessionId: sid, content: [{ type: "text", text: "TEST" }] });
      }
    });
  });
  ws.on("open", () => out({ type: "project_models", reqId: "menu", hostId: "test" }));
  await done;
  assert(granted && revoked && selected);
  assert.equal(requests, 3);
  await new Promise((r) => setTimeout(r, 1000));
  assert(listed);
  assert.equal(fs.readFileSync(cwd + "/check.txt", "utf8"), "local".repeat(4));
  console.log("model discovery, per-command approval, session grant and revocation OK");
} finally {
  clearTimeout(timer);
  ws?.terminate();
  server.kill();
  worker.disable();
  if (server.exitCode === null) await once(server, "exit");
  fs.rmSync(root, { recursive: true, force: true });
}
