// 手机看会话工作目录里的文件、下载到手机(tt-center-app「工作目录文件」页)。
//   fs_list {reqId, sessionId, path} → 列一层目录
//   fs_send {reqId, sessionId, path} → 把文件 PUT 到 relay 的 /stash/<id>,回 id;手机再用自己的 JWT 从 relay 下载
// 同网时使用已绑定的加密 LAN 通道分块拉取，不经过 relay 或 stash。
//
// 只开放会话工作目录:按真实路径比,../ 和软链都出不去。密钥类文件(.env、*.pem、id_rsa…)不列、不发。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";

export const FS_MAX = 200 * 1024 * 1024; // relay 那头同一个上限
const HIDE = new Set([".git", ".DS_Store"]);
const SECRET = /^(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore|jks|mobileprovision)|id_(rsa|ed25519|ecdsa|dsa)(\.pub)?|credentials(\.json)?|\.netrc|\.npmrc|\.pypirc|settings\.local\.json)$/i;
export const isSecret = (name) => SECRET.test(name);

/** 工作目录下的相对路径 → 真实绝对路径;出了目录、碰到密钥文件或 .git 就抛错 */
export function resolveIn(root, rel) {
  const base = fs.realpathSync(root);
  const p = fs.realpathSync(path.resolve(base, String(rel || ".")));
  const inside = path.relative(base, p);
  if (inside === ".." || inside.startsWith(".." + path.sep) || path.isAbsolute(inside)) throw new Error("超出工作目录");
  if (inside && inside.split(path.sep).some((seg) => HIDE.has(seg) || isSecret(seg))) throw new Error("这个文件不开放");
  return { base, p, rel: inside };
}

/** 列一层:目录在前,各按名字排;隐藏 .git 和密钥文件。最多 2000 条 */
export function listDir(root, rel) {
  const { p, rel: r } = resolveIn(root, rel);
  const entries = [];
  for (const d of fs.readdirSync(p, { withFileTypes: true })) {
    if (HIDE.has(d.name) || isSecret(d.name)) continue;
    try {
      const st = fs.statSync(path.join(p, d.name)); // 跟软链:指到目录外的软链照样列,点进去时 resolveIn 会拦
      entries.push({ name: d.name, dir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: st.mtimeMs });
    } catch {} // 断掉的软链
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  return { path: r, entries: entries.slice(0, 2000), truncated: entries.length > 2000 };
}

/** 把文件传到 relay 中转区。relayUrl 是 sidecar 连 relay 用的 ws(s) 地址,换成 http(s) */
export function sendFile(root, rel, { relayUrl, hostToken }) {
  const { p } = resolveIn(root, rel);
  const st = fs.statSync(p);
  if (!st.isFile()) throw new Error("不是文件");
  if (st.size > FS_MAX) throw new Error("文件超过 200 MB");
  const id = crypto.randomBytes(16).toString("hex");
  const url = new URL(`/stash/${id}`, relayUrl.replace(/^ws/, "http"));
  const name = path.basename(p);
  return new Promise((ok, bad) => {
    const req = (url.protocol === "https:" ? https : http).request(url, {
      method: "PUT",
      headers: { authorization: `Bearer ${hostToken}`, "content-length": st.size, "x-name": encodeURIComponent(name) },
      timeout: 10 * 60_000,
    }, (res) => {
      res.resume();
      res.on("end", () => (res.statusCode === 200 ? ok({ id, name, size: st.size }) : bad(new Error(`中转失败(HTTP ${res.statusCode})`))));
    });
    req.on("timeout", () => req.destroy(new Error("上传超时")));
    req.on("error", bad);
    fs.createReadStream(p).on("error", (e) => req.destroy(e)).pipe(req);
  });
}

// One outstanding read per authenticated LAN link. The phone requests the next
// block only after writing the previous one. No file frames enter the relay queue.
export function lanFileSender(workRoot, send) {
  let current;
  function close() {
    if (!current) return;
    clearTimeout(current.timer);
    current.fd?.close().catch(() => {});
    current = undefined;
  }
  async function pull({ id, sessionId, path: rel, offset, cancel }) {
    if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) return;
    if (cancel) { if (current?.id === id) close(); return; }
    if (current && (current.id !== id || current.reading)) return send({ fileError: '已有传输进行中', id });
    const job = current ??= { id, offset: 0 };
    clearTimeout(job.timer);
    job.reading = true;
    try {
      if (offset !== job.offset) throw Error('文件分块顺序错误');
      if (!job.fd) {
        const root = workRoot(sessionId);
        if (!root) throw Error('会话不存在');
        const { p } = resolveIn(root, rel);
        const fd = await fs.promises.open(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        if (current !== job) return fd.close();
        job.fd = fd;
        job.stat = await fd.stat();
        if (!job.stat.isFile()) throw Error('不是文件');
        if (job.stat.size > FS_MAX) throw Error('文件超过 200 MB');
      }
      const { size, mtimeMs } = job.stat;
      // Encrypted plaintext: NUL (not JSON), request id, offset, total (u32 BE), bytes.
      const frame = Buffer.alloc(13 + Math.min(128 * 1024, size - offset));
      frame.writeUInt32BE(id, 1); frame.writeUInt32BE(offset, 5); frame.writeUInt32BE(size, 9);
      const { bytesRead } = await job.fd.read(frame, 13, frame.length - 13, offset);
      job.offset += bytesRead;
      if (!bytesRead && offset < size) throw Error('文件已变化，请刷新重试');
      if (job.offset === size) {
        const end = await job.fd.stat();
        if (end.size !== size || end.mtimeMs !== mtimeMs) throw Error('文件已变化，请刷新重试');
      }
      if (current !== job) return;
      job.reading = false;
      if (job.offset === size) close();
      else job.timer = setTimeout(close, 30000);
      send(frame.subarray(0, 13 + bytesRead));
    } catch (e) {
      if (current !== job) return;
      close();
      send({ id, fileError: e.code ? '文件不存在或无法读取' : e.message });
    }
  }
  return { pull, close };
}
