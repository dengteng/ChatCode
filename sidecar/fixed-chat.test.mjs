import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFixedChatHistory, recentCutoff } from "./fixed-chat.mjs";

const record = (text, role = "user") => ({ message: { role, content: [{ type: "text", text }] } });
function fixture(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatcode-fixed-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, log: createFixedChatHistory(dir, options) };
}

test("昨天零点切分模型记忆，本地历史仍可读", (t) => {
  const { dir, log } = fixture(t);
  const now = new Date(2026, 11, 30, 0, 1);
  const cutoff = +new Date(2026, 11, 29);
  assert.equal(recentCutoff(now), cutoff);
  for (const [timestamp, text] of [[cutoff - 1, "旧消息"], [cutoff, "昨天"], [+now, "今天"]]) {
    fs.writeFileSync(path.join(dir, `${timestamp}.jsonl`), JSON.stringify({ ...record(text), timestamp: new Date(timestamp).toISOString() }) + "\n");
  }
  assert.deepEqual(log.recent(now).map(({ text }) => text), ["昨天", "今天"]);
  assert.equal(log.read().length, 3);
});

test("附件在配额内，超额按完整回合淘汰", (t) => {
  const old = record("旧的提问");
  const reply = record("旧的回答", "assistant");
  const newest = record("新问题");
  newest.message.content.push({ type: "image", source: { type: "base64", data: "a".repeat(100) } });
  const limit = Buffer.byteLength(JSON.stringify(newest) + "\n");
  const { dir, log } = fixture(t, { limit });
  log.append(old, true);
  log.append(reply, false);
  assert.deepEqual(log.read(), [old, reply]);
  log.append(newest, true);
  assert.deepEqual(log.read(), [newest]);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.equal(fs.statSync(path.join(dir, files[0])).size, limit);
  log.append(reply, false);
  assert.deepEqual(log.read(), []);
  log.append(old, true);
  assert.deepEqual(log.read(), [old]);
});

test("历史分页游标在淘汰最早回合后仍指向同一页", (t) => {
  const { dir, log } = fixture(t);
  const start = Date.now();
  for (let i = 0; i < 4; i++) {
    fs.writeFileSync(path.join(dir, `${start + i}.jsonl`), JSON.stringify(record(String(i))) + "\n");
  }
  const latest = log.page({ rounds: 1 });
  assert.equal(latest.more, 3);
  fs.unlinkSync(path.join(dir, `${start}.jsonl`));
  const previous = log.page({ before: latest.before, rounds: 1 });
  assert.deepEqual(previous.messages, [record("2")]);
  assert.equal(previous.more, 1);
});
