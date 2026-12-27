import assert from "node:assert/strict";
import { runCompactBacklog } from "./compact-backlog.mjs";

const sessions = new Map([["active", {}]]);
const started = [], closed = [];
const index = ["old", "small", "active", "offline", "next", "second", "recent"]
  .map((id, lastAt) => ({ id, lastAt, sdkSessionId: id }));
let peak = 0;
const opts = {
  enabled: () => true,
  loadIndex: () => index,
  sessions,
  eligible: ({id}) => id !== "small",
  start({id}) {
    started.push(id);
    if (id === "offline") return;
    sessions.set(id, { q: {}, quietTurn: true, running: true, generation: 1 });
  },
  release(id) { closed.push(id); sessions.delete(id); },
  async sleep(ms) {
    if (!ms) return;
    peak = Math.max(peak, [...sessions.values()].filter(s => s.bgCompact).length);
    await Promise.resolve();
    const recent = sessions.get("recent");
    recent.bgCompact = false; // 前台接管，保持运行，不应关闭
    for (const s of sessions.values()) {
      if (!s.bgCompact) continue;
      if (s.running) s.running = false; // 先来空 result
      else s.compacting = false; // 后来压缩完成
    }
  },
};
await runCompactBacklog({ ...opts, enabled: () => false });
assert.deepEqual(started, []);
await runCompactBacklog(opts);
assert.equal(peak, 2);
assert.deepEqual(started, ["recent", "second", "next", "offline", "old"]);
assert.deepEqual(closed.sort(), ["next", "old", "second"]);
assert.ok(sessions.get("recent").running);
assert.ok(sessions.has("active"));
console.log("后台压缩：前台接管、并发上限、最近优先、跳过不可用会话通过");
