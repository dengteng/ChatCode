// Stand in for SSH with the same Unix-socket command used on the remote Mac.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { bridgeWorker, createWorker } from "./remote-worker.mjs";
import { runtimeFor } from "./agent-runtime.mjs";

const home = fs.mkdtempSync("/tmp/chatcode-worker-");
const data = path.join(home, ".ChatCode");
const env = { HOME: home, PATH: home + ":/usr/bin:/bin", CODEX_HOME: home };
process.env.CHAT_CODE_CODEX_BIN = path.join(home, "codex");
const worker = createWorker(data, env);
const timer = setTimeout(() => { throw new Error("worker test timed out"); }, 10000);
const peers = [];
function peer() {
  const ws = new EventEmitter();
  peers.push(ws);
  ws.readyState = 1;
  const queue = [];
  ws.send = line => { queue.push(JSON.parse(line)); ws.emit("data"); };
  ws.close = () => { ws.readyState = 3; ws.emit("close"); };
  ws.post = m => ws.emit("message", JSON.stringify(m));
  ws.take = async type => {
    while (true) {
      const index = queue.findIndex(m => [type, "offline", "error"].includes(m.type));
      if (index < 0) { await once(ws, "data"); continue; }
      const [msg] = queue.splice(index, 1);
      if (msg.type === type) return msg;
      throw new Error(JSON.stringify(msg));
    }
  };
  bridgeWorker(ws, { host: "test", port: "2222" }, env);
  return ws;
}

try {
  assert.equal(runtimeFor("codex/gpt-a").id, "codex");
  assert.equal(runtimeFor("default").id, "claude");
  fs.writeFileSync(path.join(home, "ssh"), '#!/bin/sh\nfor arg do cmd=$arg; done\nexec /bin/sh -c "$cmd"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(home, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${path.resolve("sidecar/codex-agent.test.mjs")}" --fake\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-a", max_context_window: 872000 }] }));
  await worker.enable();
  const first = peer();
  assert.equal((await first.take("ready")).models[0].model, "gpt-a");
  const id = randomUUID();
  const request = { type: "send", requestId: id, cwd: home, model: "gpt-a", text: "hello" };
  first.post(request);
  assert.equal((await first.take("snapshot")).record.status, "running");
  assert.equal((await first.take("delta")).text, "你");
  const { card } = await first.take("approval");
  first.close();
  assert.throws(() => worker.disable());
  const next = peer();
  assert.equal((await next.take("ready")).sessions[0].id, id);
  next.post({ type: "select", id });
  assert.equal((await next.take("snapshot")).approvals[0].id, card.id);
  next.post({ type: "answer", sessionId: id, id: card.id, allow: true });
  assert.equal((await next.take("snapshot")).record.status, "idle");
  next.post({ ...request, sessionId: id });
  assert.equal((await next.take("snapshot")).record.messages.filter(m => m.role === "user").length, 1);
  next.post({ ...request, sessionId: id, requestId: randomUUID(), text: "hang" });
  const running = await next.take("snapshot");
  next.post({ type: "interrupt", sessionId: id, turn: running.record.turn });
  assert.equal((await next.take("snapshot")).record.status, "interrupted");
  console.log("remote worker ok");
} finally {
  clearTimeout(timer);
  for (const client of peers) client.close();
  worker.disable();
  fs.rmSync(home, { recursive: true, force: true });
}
