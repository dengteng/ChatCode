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
fs.writeFileSync(root + "/peer", "AAAA");
fs.writeFileSync(root + "/bin/ssh", '#!/bin/sh\necho "debug1: Server host key: ssh-ed25519 SHA256:$(cat ' + root + '/peer)" >&2\nexec /usr/bin/nc -U "' + root + '/worker/agent.sock"\n', {
  mode: 0o700,
});
fs.writeFileSync(
  root + "/settings.json",
  JSON.stringify({ sshHosts: [{ id: "test", label: "Sample", showModels: true, host: "test" }] }),
);
const route = "~" + Buffer.from("deepseek/deepseek-flash").toString("base64url");
const presets = ["plan", "ask", "all"];
let preset = presets.shift(), turns = 0;
let stopNext, stopped = false, asked = false;
const worker = createWorker(
  root,
  {},
  {
    discover: async () => ({ models: [{ model: "gpt-test", displayName: "GPT Test" },
      { model: route, raw: "deepseek-flash", channel: "DeepSeek", vision: false }] }),
    start({ options, prompt }) {
      assert([route, "gpt-test"].includes(options.model));
      return {
        applyFlagSettings: async () => {},
        async *[Symbol.asyncIterator]() {
          for await (const msg of prompt) {
            assert.equal(
              msg.message.content.some((b) => b.text === "TEST"),
              true,
            );
            yield { type: "system", subtype: "init", session_id: randomUUID(), model: "gpt-test", tools: [] };
            if (stopNext) {
              stopNext();
              stopNext = null;
              return;
            }
            const r = await options.projectTool("printf local >> check.txt");
            // Lose the result after a real side effect. Never replay this turn.
            if (preset === "all" && (turns === 3 || turns === 5)) {
              worker.disable(true);
              return;
            }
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
const launch = () => spawn(process.execPath, ["sidecar/server.mjs"], {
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
let server = launch(), ws;
const timer = setTimeout(() => ws?.terminate(), 25000);
try {
  await new Promise((r) => setTimeout(r, 1500));
  ws = new WebSocket("ws://127.0.0.1:" + port + "/?token=" + key);
  const out = (m) => ws.send(JSON.stringify(m));
  let revision, staleRejected = false, pendingResolved = false, pendingId;
  const toggle = on => out({ type: "set_project_auto_approve", sessionId: sid, model: "worker:test/" + route, revision, on });
  let sid,
    requests = 0, granted = false, revoked = false,
    selected = false,
    listed = false;
  const done = new Promise((resolve, reject) => {
    function listen() {
      ws.on("error", reject);
      ws.on("close", () => reject(Error("socket closed")));
      ws.on("message", receive);
    }
    async function receive(raw) {
      const m = JSON.parse(raw);
      if (m.type === "session_error") reject(Error(m.error));
      if (m.type === "mobile_project_models") {
        assert.equal(m.requestId, "menu");
        assert.equal(m.failed, 0);
        assert.equal(m.models[1].channelLabel, "远程 · Sample · DeepSeek");
        assert.equal(m.models[0].value, "worker:test/gpt-test");
        assert.equal(m.models[1].value, "worker:test/" + route);
        assert.equal(m.models[1].vision, false);
        assert.equal(m.models[1].model, "deepseek-flash");
        out({ type: "create_session", cwd, model: m.models[1].value, projectPreset: preset });
      }
      if (m.type === "session_created") {
        sid = m.sessionId;
        assert.equal(m.projectApproval, preset === "all" ? "worker:test/" + route : null);
        if (preset === "all") out({ type: "reopen_session", sessionId: sid, choice: "full" });
        out({ type: "get_models", sessionId: sid });
        if (preset === "ask") {
          // Desktop supplies the default preset when changing routes; explicit ask wins.
          out({ type: "set_model", sessionId: sid, model: "worker:test/gpt-test", projectPreset: "all" });
        }
        out({ type: "user_message", sessionId: sid, content: [{ type: "text", text: "TEST" }] });
      }
      if (!sid || m.sessionId !== sid) return;
      if (m.type === "models") listed ||= m.models.some((row) => row.channelLabel === "远程 · Sample · DeepSeek");
      if (m.type === "permission_request") {
        assert(m.input.localProject);
        if (preset === "ask") {
          asked = true;
          out({ type: "permission_response", sessionId: sid, requestId: m.requestId, behavior: "allow" });
          return;
        }
        assert.equal(preset, "all");
        requests++;
        assert([1, 2, 4].includes(turns), "unexpected approval request");
        if (turns === 2) {
          pendingId = m.requestId;
          assert(revision);
          toggle(true);
          return;
        }
        if (turns === 4) {
          out({ type: "allow_project_session", sessionId: sid, model: "worker:test/" + route });
          return;
        }
        out({ type: "permission_response", sessionId: sid, requestId: m.requestId, behavior: "allow" });
      }
      if (m.type === "sdk" && m.message.subtype === "init") selected = m.message.cwd === cwd;
      if (m.type === "project_approval_error") {
        assert.equal(turns, 1);
        staleRejected = true;
      }
      if (m.type === "permission_resolved" && pendingId && m.requestId === pendingId)
        pendingResolved = m.behavior === "allow";
      if (m.type === "project_approval") {
        revision = m.revision;
        if (m.model) { granted = true; revoked = false; }
        else if (granted) revoked = true;
      }
      if (m.type === "sdk" && m.message.type === "result") {
        if (preset !== "all") {
          assert.equal(fs.existsSync(cwd + "/check.txt"), preset === "ask");
          preset = presets.shift();
          out({ type: "create_session", cwd, model: "worker:test/" + route, projectPreset: preset });
          return;
        }
        if (m.message.aborted) {
          assert(!revoked, "stopping a turn must preserve session approval");
          stopped = true;
          out({ type: "user_message", sessionId: sid, content: [{ type: "text", text: "TEST" }] });
          return;
        }
        turns++;
        if (turns === 3) stopNext = () => out({ type: "interrupt", sessionId: sid });
        if (turns === 4 || turns === 6) {
          assert(m.message.is_error);
          assert(!revoked, "transport loss should not revoke approval");
          if (turns === 6) fs.writeFileSync(root + "/peer", "BBBB");
          await worker.enable();
        }
        if (turns === 7) {
          assert(m.message.is_error && revoked, "changed peer must revoke before sending");
          return resolve();
        }
        if (turns === 1 || turns === 4) {
          if (turns === 1) {
            assert(revision);
            toggle(false);
            toggle(true); // replay against old revision must not re-enable
          } else out({ type: "set_perm_mode", sessionId: sid, mode: "default" });
          // A stale confirmation for another model must not grant anything.
          out({ type: "allow_project_session", sessionId: sid, model: "worker:test/gpt-test" });
        }
        if (turns === 5) {
          ws.removeAllListeners("close");
          ws.terminate();
          server.kill();
          await once(server, "exit");
          server = launch();
          await new Promise(r => setTimeout(r, 1500));
          ws = new WebSocket("ws://127.0.0.1:" + port + "/?token=" + key);
          listen();
          await once(ws, "open");
          out({ type: "reopen_session", sessionId: sid, choice: "full" });
          out({ type: "set_model", sessionId: sid, model: "worker:test/gpt-test" });
        }
        out({ type: "user_message", sessionId: sid, content: [{ type: "text", text: "TEST" }] });
      }
    }
    listen();
  });
  ws.on("open", () => out({ type: "get_models", sessionId: "__home__", remoteRequest: "menu" }));
  await done;
  assert(granted && revoked && selected && stopped && asked);
  assert(staleRejected && pendingResolved);
  assert.equal(requests, 3);
  await new Promise((r) => setTimeout(r, 1000));
  assert(listed);
  assert.equal(fs.readFileSync(cwd + "/check.txt", "utf8"), "local".repeat(7));
  console.log("model discovery, plan/ask, session approval across sidecar restart and model change, per-command approval, session grant and verified reconnect / changed peer revocation OK");
} finally {
  clearTimeout(timer);
  ws?.terminate();
  server.kill();
  worker.disable();
  if (server.exitCode === null) await once(server, "exit");
  fs.rmSync(root, { recursive: true, force: true });
}
