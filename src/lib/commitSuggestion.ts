export type CommitReply = { rid: string; draft?: boolean; ok?: boolean; message: string; error?: string; merge?: boolean; fallback?: boolean };
export type CommitWaiters = Map<string, { receive: (reply: CommitReply) => void; disconnect: () => void }>;
export type CommitOptions = {
  manual: boolean;
  signal: AbortSignal;
  update: (message: string, ai: boolean) => void;
};

// 自动汇总和后续 AI 共用一个截止时间。每次发包换 rid,迟到的旧包不能结束新请求。
export function requestCommit(waiters: CommitWaiters, send: (packet: object) => boolean, sessionId: string,
  { manual, signal, update }: CommitOptions, errors: { offline: string; timeout: string; failed: string }) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return resolve();
    let rid: string;
    const timer = setTimeout(() => finish(errors.timeout), manual ? 120000 : 15000);
    const cancel = () => finish();
    function finish(error?: string) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      waiters.delete(rid);
      if (error) reject(new Error(error)); else resolve();
    }
    function start(ai: boolean, hints?: string) {
      rid = crypto.randomUUID();
      waiters.set(rid, {
        disconnect: () => finish(errors.offline),
        receive(m) {
          if (m.draft) return update(m.message, false);
          waiters.delete(rid);
          if (!m.ok) return finish(m.error || errors.failed);
          const refine = !ai && !!(m.merge || m.fallback);
          update(m.message, refine);
          if (refine && !signal.aborted) start(true, m.merge ? m.message : undefined);
          else finish();
        },
      });
      try {
        if (!send({ type: "commit_suggest", sessionId, rid, ai, hints })) finish(errors.offline);
      } catch { finish(errors.offline); }
    }
    signal.addEventListener("abort", cancel);
    start(manual);
  });
}
