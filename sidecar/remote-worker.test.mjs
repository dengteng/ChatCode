import fs from "node:fs";
import net from "node:net";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { createWorker } from "./remote-worker.mjs";
const dir = fs.mkdtempSync("/tmp/cc-no-remote-");
const worker = createWorker(
  dir,
  {},
  {
    discover: async () => ({ models: [{ model: "test" }] }),
    start() {
      throw Error("unexpected runtime startup");
    },
  },
);
try {
  await worker.enable();
  const conn = net.connect(dir + "/worker/agent.sock");
  const lines = createInterface({ input: conn })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const info = await next();
  assert.deepEqual(info.capabilities, ["local-project-v1"]);
  assert(!info.sessions);
  for (const type of ["send", "select", "answer"]) {
    conn.write(JSON.stringify({ type, cwd: dir, model: "test", text: "hi" }) + "\n");
    assert.equal((await next()).type, "error");
  }
  assert.deepEqual(fs.readdirSync(dir + "/worker"), ["agent.sock"]);
  conn.destroy();
  console.log("remote directory requests disabled");
} finally {
  worker.disable();
  fs.rmSync(dir, { recursive: true, force: true });
}
