// node sidecar/workfiles.test.mjs
// 这步坏了的表现:手机能翻到工作目录外面(../、软链)、能下走 .env 和私钥,或者下到的文件和电脑上不一样。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { listDir, resolveIn, sendFile, isSecret, lanFileSender } from "./workfiles.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-"));
const root = path.join(tmp, "proj"), out = path.join(tmp, "outside");
fs.mkdirSync(path.join(root, "src/deep"), { recursive: true });
fs.mkdirSync(path.join(root, ".git"));
fs.mkdirSync(out);
fs.writeFileSync(path.join(root, "README.md"), "hi");
fs.writeFileSync(path.join(root, "src/a.ts"), "x".repeat(10));
fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
fs.writeFileSync(path.join(root, "server.pem"), "k");
fs.writeFileSync(path.join(out, "x.txt"), "outside");
fs.symlinkSync(out, path.join(root, "link-out"));

// 列目录:目录在前,.git 和密钥文件不出现
const top = listDir(root, "");
assert.deepEqual(top.entries.map((e) => [e.name, e.dir]), [["link-out", true], ["src", true], ["README.md", false]]);
assert.equal(listDir(root, "src").entries[1].size, 10);
assert.equal(listDir(root, "src").path, "src");

// 出不去、碰不到
assert.throws(() => resolveIn(root, ".."), /超出工作目录/);
assert.throws(() => resolveIn(root, "src/../../outside/x.txt"), /超出工作目录/);
assert.throws(() => resolveIn(root, "link-out/x.txt"), /超出工作目录/);
assert.throws(() => resolveIn(root, "/etc/hosts"), /超出工作目录/);
assert.throws(() => resolveIn(root, ".env"), /不开放/);
assert.throws(() => resolveIn(root, ".git"), /不开放/);
for (const n of [".env.local", "id_rsa", "id_ed25519.pub", "a.key", "credentials.json", "settings.local.json"]) assert.ok(isSecret(n), n);
for (const n of ["env.ts", "keys.md", "README.md", "app.json"]) assert.ok(!isSecret(n), n);

// 上传:假 relay 收到原样字节、带密钥和文件名;非 200 报错
const got = [];
const relay = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => {
    got.push({ url: req.url, auth: req.headers.authorization, name: decodeURIComponent(req.headers["x-name"]), body: Buffer.concat(chunks).toString() });
    res.writeHead(req.headers.authorization === "Bearer hk" ? 200 : 401); res.end();
  });
});
await new Promise((r) => relay.listen(0, r));
const relayUrl = `ws://127.0.0.1:${relay.address().port}`;
const r = await sendFile(root, "src/a.ts", { relayUrl, hostToken: "hk" });
assert.equal(r.name, "a.ts"); assert.equal(r.size, 10); assert.match(r.id, /^[a-f0-9]{32}$/);
assert.deepEqual(got[0], { url: `/stash/${r.id}`, auth: "Bearer hk", name: "a.ts", body: "x".repeat(10) });
await assert.rejects(sendFile(root, "README.md", { relayUrl, hostToken: "bad" }), /HTTP 401/);
assert.throws(() => sendFile(root, "src", { relayUrl, hostToken: "hk" }), /不是文件/);
relay.close();

// LAN: bounded, sequential blocks; no file data for invalid sessions or paths.
let reply;
const sender = lanFileSender(id => id === 'session' && root, data => { reply = data; });
const pull = (path, offset = 0, sessionId = 'session') => sender.pull({ id: 1, path, offset, sessionId });
for (const file of ['.env', 'link-out/x.txt', '../outside/x.txt', 'src']) {
  await pull(file);
  assert.ok(reply.fileError);
}
await pull('README.md', 0, 'unknown');
assert.match(reply.fileError, /会话不存在/);
const binary = Buffer.alloc(300001, 0xff);
fs.writeFileSync(path.join(root, 'a b.apk'), binary);
let pos = 0;
while (pos < binary.length) {
  await pull('a b.apk', pos);
  assert.equal(reply[0], 0);
  assert.equal(reply.readUInt32BE(1), 1);
  assert.equal(reply.readUInt32BE(5), pos);
  assert.equal(reply.readUInt32BE(9), binary.length);
  assert.ok(reply.length > 13 && reply.length <= 13 + 128 * 1024);
  assert.deepEqual(reply.subarray(13), binary.subarray(pos, pos + reply.length - 13));
  pos += reply.length - 13;
}
await pull('a b.apk');
await pull('a b.apk', 1);
assert.match(reply.fileError, /顺序/);
await pull('a b.apk');
await sender.pull({ id: 1, cancel: true });
fs.writeFileSync(path.join(root, 'empty'), '');
await pull('empty');
assert.equal(reply.length, 13);
sender.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log("workfiles ok");
