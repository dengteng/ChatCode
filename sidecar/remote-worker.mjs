import { serveProject, capability } from "./project-runtime.mjs";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { workerRuntime } from "./agent-runtime.mjs";

const version = 1;
const write = (socket, message) => {
  if (!socket.destroyed) socket.write(JSON.stringify(message) + "\n");
};

export function createWorker(dataDir, env, runtime = workerRuntime) {
  const dir = path.join(dataDir, "worker");
  const endpoint = path.join(dir, "agent.sock");
  const clients = new Set();
  let listener;
  async function connect(client) {
    client.on("error", () => client.destroy());
    clients.add(client);
    client.once("close", () => clients.delete(client));
    try {
      const info = await runtime.discover(env);
      if (client.destroyed) return;
      write(client, { type: "ready", version, ...info, capabilities: [capability] });
      const project = serveProject(client, runtime, env, info, dir);
      for await (const line of createInterface({ input: client })) {
        try {
          await project(JSON.parse(line));
        } catch (error) {
          write(client, { type: "error", error: error.message });
        }
      }
    } catch (error) {
      write(client, { type: "error", error: error.message });
      client.end();
    }
  }
  return {
    get enabled() {
      return !!listener?.listening;
    },
    async enable() {
      if (listener) throw new Error("Worker 已启动或正在启动");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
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
            probe.once("error", (error) => {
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
      } catch (error) {
        listener = null;
        throw error;
      }
    },
    disable(force = false) {
      if (!force && [...clients].some((client) => client.projectBusy)) throw new Error("请先停止运行中的远程任务");
      for (const client of clients) client.destroy();
      listener?.close();
      listener = null;
    },
  };
}

// Only the saved SSH destination is selectable. No user input enters the shell command.
export function sshArgs(host) {
  const target = host?.username ? host.username + "@" + host.host : host?.host;
  if (!target || target.startsWith("-") || /\s/.test(target)) throw new Error("无效 SSH 主机");
  const args = [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=3",
  ];
  if (host.port) args.push("-p", String(host.port));
  if (host.keyPath) args.push("-i", host.keyPath.replace(/^~/, os.homedir()), "-o", "IdentitiesOnly=yes");
  return [...args, "--", target];
}
export function workerTransport(host, env, reportHostKey = false) {
  const args = sshArgs(host);
  // Only session transports need the negotiated key. Never forward debug output.
  if (reportHostKey) args.unshift("-v", "-o", "FingerprintHash=sha256");
  args.push('exec /usr/bin/nc -U "$HOME/.ChatCode/worker/agent.sock"');
  return spawn("ssh", args, { env });
}
