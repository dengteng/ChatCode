import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { sshArgs } from "./remote-worker.mjs";

const run = promisify(execFile);
const home = os.homedir();
const dir = path.join(home, "Library/Application Support/PersonalSocks");
const agents = path.join(home, "Library/LaunchAgents");
const domain = "gui/" + process.getuid?.();
const definitions = { socks: ["local.personal-socks", 10808], http: ["local.personal-webproxy", 10809] };
const ctl = (...args) => run("/bin/launchctl", args, { timeout: 5000 });
const plistFor = (label) => path.join(agents, label + ".plist");
const secret = path.join(dir, "password");
const valid = (key) => /^[a-f0-9]{48}$/.test(key);
function readKey() {
  const stat = fs.lstatSync(secret);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077) throw Error("代理密码文件权限异常");
  const key = fs.readFileSync(secret, "utf8").trim();
  if (!valid(key)) throw Error("代理密码格式异常");
  return key;
}
export function mappings(host) {
  const out = {};
  for (const kind of Object.keys(definitions)) {
    const p = host[kind + "Port"];
    if (!p) continue;
    if (!/^\d{1,5}$/.test(p) || +p < 1 || +p > 65535 || +p === +host.port || Object.values(out).includes(+p))
      throw Error("映射端口应为 1–65535 且不能重复");
    out[kind] = +p;
  }
  return out;
}
// No password goes to unverified local listeners. Check for the expected authentication challenge.
export function probe(kind, port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    const finish = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    let data = "";
    sock.setTimeout(3500, () => finish(false));
    sock.on("connect", () =>
      sock.write(
        kind === "socks"
          ? Buffer.from([5, 1, 2])
          : "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n",
      ),
    );
    sock.on("data", (buf) => {
      data += buf.toString("latin1");
      if (kind === "socks" && data.length >= 2) finish(data.startsWith("\x05\x02"));
      if (kind === "http" && data.includes("\r\n")) finish(/^HTTP\/1\.[01] 407 /.test(data));
      if (data.length > 4096) finish(false);
    });
    sock.on("error", () => finish(false));
    sock.on("close", () => resolve(false));
  });
}
export async function diagnose(host) {
  const result = {};
  await Promise.all(
    Object.entries(mappings(host)).map(async ([kind, p]) => {
      result[kind] = await probe(kind, p);
    }),
  );
  return result;
}
async function state(kind) {
  const [label, port] = definitions[kind];
  const loaded = await ctl("print", domain + "/" + label).then(
    () => true,
    () => false,
  );
  return { installed: fs.existsSync(plistFor(label)), loaded, running: loaded && (await probe(kind, port)) };
}
export async function shared() {
  if (process.platform !== "darwin") throw Error("代理共享需要 macOS");
  const [socks, http] = await Promise.all([state("socks"), state("http")]);
  return { socks, http };
}
function install(kind) {
  const [label] = definitions[kind];
  fs.mkdirSync(agents, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077) throw Error("代理服务目录权限异常");
  if (!fs.existsSync(secret))
    fs.writeFileSync(secret, randomBytes(24).toString("hex") + "\n", { mode: 0o600, flag: "wx" });
  readKey();
  const file = plistFor(label);
  if (fs.existsSync(file)) return; // Preserve earlier standalone installations verbatim.
  const script = path.join(dir, kind + ".cjs");
  const tmp = script + "." + randomBytes(8).toString("hex");
  fs.copyFileSync(path.join(import.meta.dirname, "device-proxy.cjs"), tmp, fs.constants.COPYFILE_EXCL);
  fs.renameSync(tmp, script);
  const args = [process.execPath, script, kind]
    .map(
      (arg) =>
        "<string>" + arg.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</string>",
    )
    .join("");
  fs.writeFileSync(
    file,
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>' +
      label +
      "</string><key>ProgramArguments</key><array>" +
      args +
      "</array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>10</integer></dict></plist>",
    { flag: "wx", mode: 0o600 },
  );
}
let changing = false;
export async function toggle(kind, on) {
  if (process.platform !== "darwin" || !Object.hasOwn(definitions, kind) || typeof on !== "boolean")
    throw Error("无效的共享设置");
  if (changing) throw Error("正在更新服务");
  changing = true;
  try {
    const [label, port] = definitions[kind],
      target = domain + "/" + label;
    const before = await state(kind);
    if (on) {
      if (before.running) return shared();
      if (!before.loaded)
        await new Promise((resolve, reject) => {
          const s = net.createServer();
          s.once("error", () => reject(Error("端口已占用 " + port)));
          s.listen(port, "127.0.0.1", () => s.close(resolve));
        });
      install(kind);
      await ctl("enable", target);
      try {
        if (before.loaded) await ctl("kickstart", target);
        else await ctl("bootstrap", domain, plistFor(label));
        for (let i = 0; i < 12; i++) {
          await delay(200);
          if (await probe(kind, port)) return shared();
        }
        throw Error("服务启动失败，请检查登录项及端口");
      } catch (e) {
        if (!before.loaded) {
          await ctl("disable", target);
          await ctl("bootout", target).catch(() => {});
        }
        throw e;
      }
    } else {
      await ctl("disable", target);
      if (before.loaded) await ctl("bootout", target);
    }
    return shared();
  } finally {
    changing = false;
  }
}
export function clash(host, key) {
  if (!valid(key)) throw Error("未找到有效的代理凭据");
  const proxies = Object.entries(mappings(host)).map(([kind, port]) => ({
    name: kind === "socks" ? "Mac SOCKS5" : "Mac HTTP",
    type: kind === "socks" ? "socks5" : "http",
    server: "127.0.0.1",
    port,
    username: "proxy",
    password: key,
    udp: false,
  }));
  if (!proxies.length) throw Error("请先配置本机映射端口");
  return {
    mode: "rule",
    "allow-lan": false,
    ipv6: false,
    proxies,
    "proxy-groups": [{ name: "PROXY", type: "select", proxies: [...proxies.map((p) => p.name), "DIRECT"] }],
    rules: [
      "DOMAIN,localhost,DIRECT",
      "DOMAIN-SUFFIX,local,DIRECT",
      "IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
      "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
      "IP-CIDR,172.16.0.0/12,DIRECT,no-resolve",
      "IP-CIDR,192.168.0.0/16,DIRECT,no-resolve",
      "DOMAIN-SUFFIX,cn,DIRECT",
      "GEOSITE,cn,DIRECT",
      "GEOIP,CN,DIRECT,no-resolve",
      "MATCH,PROXY",
    ],
  };
}
export async function exportClash(host, env) {
  const result = await run(
    "/usr/bin/ssh",
    [...sshArgs(host), 'cat "$HOME/Library/Application Support/PersonalSocks/password"'],
    { env, timeout: 15000, maxBuffer: 1024 },
  ).catch(() => {
    throw Error("无法通过 SSH 读取代理凭据，请检查 SSH 和远端共享设置");
  });
  const config = clash(host, result.stdout.trim());
  const name = (host.label || "ChatCode").replace(/[^\p{L}\p{N} _-]/gu, "_").slice(0, 48);
  const file = path.join(home, "Downloads", name + "-" + Date.now() + ".yaml");
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  return file;
}
export async function testSSH(host, env) {
  const args = sshArgs(host).map((arg) =>
    arg === "StrictHostKeyChecking=yes" ? "StrictHostKeyChecking=accept-new" : arg,
  );
  const result = await run("ssh", [...args, "echo ok"], { env, timeout: 15000 }).catch((e) => {
    throw Error(e.stderr?.trim().slice(-360) || "SSH 连接失败");
  });
  if (!result.stdout.trim().endsWith("ok")) throw Error("SSH 验证失败");
  return {};
}
