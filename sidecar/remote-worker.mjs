import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { projectMemoryContext } from "./project-memory.mjs";
import { workerRuntime } from "./agent-runtime.mjs";

const version = 1;
const write = (socket, message) => {
  if (!socket.destroyed) socket.write(JSON.stringify(message) + "\n");
};

// The owning sidecar outlives SSH. A new connection receives a snapshot,
// never a resubmission of the last prompt.
export function createWorker(dataDir, env, runtime = workerRuntime) {
  const dir = path.join(dataDir, "worker");
  const endpoint = path.join(dir, "agent.sock");
  const clients = new Set();
  const jobs = new Map();
  const file = id => path.join(dir, id + ".json");
  let listener;
  function save(record) {
    const tmp = file(record.id) + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tmp, file(record.id));
  }
  function publish(job, event) {
    for (const client of clients) {
      if (client.session === job.record.id) write(client, event);
    }
  }
  function snapshot(job) {
    return { type: "snapshot", record: job.record, partial: job.partial,
      approvals: [...job.pending.values()].map(p => p.card) };
  }
  function approve(job, id, allow) {
    const request = job.pending.get(id);
    if (!request) throw new Error("审批已过期");
    clearTimeout(request.timer);
    job.pending.delete(id);
    request.resolve(allow ? { behavior: "allow", updatedInput: request.card.input } : { behavior: "deny" });
    publish(job, { type: "resolved", id });
  }
  function ask(job, tool, input) {
    return new Promise(resolve => {
      const id = randomUUID();
      const card = { id, tool, input };
      const timer = setTimeout(() => approve(job, id, false), 300000);
      job.pending.set(id, { card, resolve, timer });
      publish(job, { type: "approval", card });
    });
  }
  async function run(job, text) {
    const r = job.record;
    try {
      const memory = text === "/compact" ? "" : projectMemoryContext(r.cwd);
      const content = memory ? [memory, text].map(text => ({ type: "text", text })) : text;
      job.query = runtime.start({
        prompt: [{ message: { content } }],
        options: { cwd: r.cwd, env, model: r.model, resume: r.thread, permissionMode: "default",
          requireSubscription: true, canUseTool: (tool, input) => ask(job, tool, input) },
      });
      let completed = false;
      for await (const msg of job.query) {
        if (msg.type === "system" && msg.subtype === "init") {
          r.thread = msg.session_id;
          save(r);
        } else if (msg.type === "stream_event" && msg.event.delta?.type === "text_delta") {
          job.partial += msg.event.delta.text;
          publish(job, { type: "delta", text: msg.event.delta.text });
        } else if (msg.type === "assistant") {
          for (const block of msg.message.content) {
            const item = block.type === "text" ? { role: "agent", text: block.text }
              : block.type === "tool_use" ? { role: "tool", text: block.name } : null;
            if (!item) continue;
            if (item.role === "agent") job.partial = "";
            r.messages.push(item);
            publish(job, { type: "item", item });
          }
        } else if (msg.type === "result") {
          completed = true;
          r.status = msg.is_error ? "failed" : msg.subtype === "success" ? "idle" : "interrupted";
        }
      }
      if (!completed) throw new Error("执行进程已退出，请核对执行结果");
    } catch (error) {
      r.status = "failed";
      r.messages.push({ role: "error", text: error.message });
    } finally {
      job.query = null;
      for (const id of job.pending.keys()) approve(job, id, false);
      if (job.partial) r.messages.push({ role: "agent", text: job.partial });
      job.partial = "";
      try { save(r); } catch (error) { r.messages.push({ role: "error", text: error.message }); }
      publish(job, snapshot(job));
    }
  }
  function handle(client, m, info) {
    if (m.type === "select") {
      if (!jobs.has(m.id)) throw new Error("远程会话不存在");
      client.session = m.id;
      return write(client, snapshot(jobs.get(m.id)));
    }
    if ((m.sessionId || undefined) !== client.session) throw new Error("请重新连接并核对远程会话");
    let job = jobs.get(client.session);
    if (m.type === "send") {
      if (typeof m.text !== "string" || !m.text.trim() || m.text.length > 200000) throw new Error("消息为空或过长");
      if (typeof m.requestId !== "string" || !/^[a-f0-9-]{36}$/.test(m.requestId)) throw new Error("无效请求");
      if (!job) {
        if (!info.models.some(row => row.model === m.model)) throw new Error("远程模型不可用");
        const raw = String(m.cwd || "").trim();
        const cwd = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
        if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error("请选择远端已有目录");
        const record = { id: m.requestId, model: m.model, cwd: fs.realpathSync(cwd), messages: [] };
        if (jobs.has(record.id)) throw new Error("请求已接收，请打开已有会话");
        job = { record, pending: new Map(), partial: "" };
      }
      const r = job.record;
      if (!fs.statSync(r.cwd).isDirectory() || fs.realpathSync(r.cwd) !== r.cwd) throw new Error("远端目录已变化");
      if (r.messages.some(item => item.id === m.requestId)) return write(client, snapshot(job));
      if (job.query) throw new Error("远程任务正在执行");
      const next = { ...r, turn: m.requestId, status: "running", messages: [...r.messages, { role: "user", text: m.text, id: m.requestId }] };
      save(next);
      job.record = next;
      jobs.set(next.id, job);
      client.session = next.id;
      publish(job, snapshot(job));
      void run(job, m.text);
    } else if (m.type === "answer" && job) {
      approve(job, m.id, m.allow === true);
    } else if (m.type === "interrupt" && job?.query) {
      if (job.record.turn !== m.turn) throw new Error("任务已切换，请刷新会话");
      for (const id of job.pending.keys()) approve(job, id, false);
      job.query.interrupt().catch(error => write(client, { type: "error", error: error.message }));
    }
  }
  async function connect(client) {
    client.on("error", () => client.destroy());
    clients.add(client);
    client.once("close", () => clients.delete(client));
    try {
      const info = await runtime.discover(env);
      if (client.destroyed) return;
      write(client, { type: "ready", version, ...info, sessions: [...jobs.values()].reverse().map(({ record }) =>
        ({ id: record.id, label: record.messages[0].text.slice(0, 45) })) });
      for await (const line of createInterface({ input: client })) {
        try { handle(client, JSON.parse(line), info); }
        catch (error) { write(client, { type: "error", error: error.message }); }
      }
    } catch (error) {
      write(client, { type: "error", error: error.message });
      client.end();
    }
  }
  return {
    get enabled() { return !!listener?.listening; },
    async enable() {
      if (listener) throw new Error("Worker 已启动或正在启动");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      jobs.clear();
      for (const name of fs.readdirSync(dir).filter(n => /^[a-f0-9-]{36}\.json$/.test(n))) {
        const record = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
        if (name !== record.id + ".json" || !record.messages?.length) continue;
        if (record.status === "running") record.status = "unknown";
        jobs.set(record.id, { record, pending: new Map(), partial: "" });
      }
      // A killed sidecar can leave its socket behind. Never unlink a live listener.
      listener = net.createServer(connect);
      try {
        if (fs.existsSync(endpoint) && fs.lstatSync(endpoint).isSocket()) {
          await new Promise((resolve, reject) => {
            const probe = net.connect(endpoint);
            probe.once("connect", () => {
              probe.destroy();
              reject(new Error("已有 Worker 正在运行"));
            });
            probe.once("error", error => {
              if (error.code === "ECONNREFUSED") resolve();
              else reject(error);
            });
          });
          fs.unlinkSync(endpoint);
        }
        await new Promise((resolve, reject) => {
          listener.on("error", reject);
          listener.listen(endpoint, resolve);
        });
      } catch (error) { listener = null; throw error; }
    },
    disable() {
      if ([...jobs.values()].some(job => job.query)) throw new Error("请先停止运行中的远程任务");
      for (const client of clients) client.destroy();
      listener?.close();
      listener = null;
    },
  };
}

// Only the saved SSH destination is selectable. No user input enters the shell command.
export function bridgeWorker(ws, host, env) {
  const target = host?.username ? host.username + "@" + host.host : host?.host;
  if (!target || target.startsWith("-") || /\s/.test(target)) throw new Error("无效 SSH 主机");
  const args = ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3"];
  if (host.port) args.push("-p", String(host.port));
  if (host.keyPath) args.push("-i", host.keyPath.replace(/^~/, os.homedir()), "-o", "IdentitiesOnly=yes");
  args.push("--", target, 'exec /usr/bin/nc -U "$HOME/.ChatCode/worker/agent.sock"');
  const child = spawn("ssh", args, { env });
  let detail = "";
  child.stderr.on("data", data => { detail = (detail + data).slice(-1500); });
  child.stdin.on("error", () => child.kill());
  child.on("error", error => { detail = error.message; });
  createInterface({ input: child.stdout }).on("line", line => {
    if (ws.readyState === 1) ws.send(line);
  });
  child.on("close", () => {
    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: "offline", error: detail.trim() }));
    ws.close();
  });
  ws.once("close", () => child.kill());
  ws.on("message", raw => {
    try { child.stdin.write(JSON.stringify(JSON.parse(raw)) + "\n"); } catch { ws.close(); }
  });
}
