// 两个后台名额共用同一份列表。每次启动前重读条目，避免恢复已删除或已被前台打开的会话。
export async function runCompactBacklog({ enabled, loadIndex, sessions, eligible, start, release,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  if (!enabled()) return;
  const pending = loadIndex().slice().sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).values();
  async function worker() {
    while (enabled()) {
      const next = pending.next();
      if (next.done) return;
      const { id } = next.value;
      try {
        const entry = loadIndex().find((e) => e.id === id);
        if (!entry?.sdkSessionId || sessions.has(id) || !eligible(entry)) continue;
        start(entry);
        const s = sessions.get(id);
        if (!s?.q || !s.quietTurn) continue;
        const generation = s.generation;
        s.bgCompact = true;
        // Claude 可能先返回空 result，再发压缩开始事件。预置状态覆盖这段间隙。
        s.compacting = true;
        const deadline = Date.now() + 15 * 60_000;
        while (sessions.get(id) === s && s.generation === generation && s.bgCompact && s.quietTurn) {
          if (!s.running && !s.compacting) { release(id, s); break; }
          if (Date.now() >= deadline) {
            // 未收到结束事件时交还普通空闲回收，不能一直占着后台名额。
            if (!s.running) s.compacting = false;
            break;
          }
          await sleep(500);
        }
        s.bgCompact = false;
      } catch (error) {
        console.error("[sidecar] 后台压缩跳过", id, error);
      } finally {
        // 扫描大型日志之间给前台消息让出事件循环。
        await sleep(0);
      }
    }
  }
  await Promise.all([worker(), worker()]);
}
