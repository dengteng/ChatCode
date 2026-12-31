import fs from "node:fs";
import { checkBundledSdk } from "./check-sdk.mjs";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { pathToFileURL } from "node:url";

const forbidden = /(?:^|\/)(?:\.env(?:\..*)?|\.ssh|\.claude|\.codex|\.chat-?code|\.git|\.DS_Store|authorized_keys|known_hosts|id_(?:rsa|ed25519|ecdsa).*|(?:settings(?:\.local)?|auth|credentials|ssh-hosts|sessions)\.json|MEMORY\.md|docs\/memory|sessions|.*\.(?:pem|p12|pfx|key|jsonl|sqlite|log))(?:\/|$)/i;
const patterns = [
  ["个人目录", /\/(?:Users|home)\/[\w.-]+\//],
  ["私钥", /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----\s*[A-Za-z0-9+/]{16,}/],
  ["访问凭据", /\b(?:sk-|gh[pousr]_|github_pat_|AIza|xox[baprs]-)[\w-]{24,}|\bAKIA[A-Z0-9]{16}\b|\beyJ[\w-]{16,}\.eyJ[\w-]{12,}\.[\w-]{12,}/],
  ["硬编码密钥", /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|_authToken)["']?\s*[:=]\s*["'][^"'\s]{10,}["']/i],
  ["个人 SSH 配置", /["']sshHosts["']\s*:\s*\[\s*\{|["']keyPath["']\s*:\s*["'](?:~|\/)/],
  ["SSH 公钥", /(?:ssh-ed25519|ssh-rsa) AAAA[\w+/]{24,}/],
  ["项目记忆", /^---\r?\nname:[^\n]+\r?\ndescription:[^\n]+\r?\ntype: (?:feedback|project|user|reference)\r?\n---/m],
];
// Never include matching contents in errors or CI logs.
export function inspect(name, bytes) {
  const fail = reason => { throw new Error('隐私检查未通过 (' + reason + ') ' + name); };
  if (forbidden.test(name) || (name.endsWith(".map") && !name.includes("resources/npm/node_modules/"))) fail("禁止分发的文件");
  if (name.endsWith(".npmrc") && bytes.length) fail("npm 配置");
  let text = bytes.toString("latin1");
  if (bytes.includes(Buffer.from("[ChatCode 共享项目记忆]\n项目目录：\"/"))) fail("共享记忆内容");
  if (name.endsWith("resources/node")) text = text.replaceAll("/Users/admin/", "/node-build/");
  // Known examples in upstream npm docs and the bundled Claude SDK.
  if (name.includes("resources/npm/") || name.endsWith("resources/sidecar.mjs"))
    text = text.replaceAll("/home/user/", "/example/");
  if (name.includes("resources/npm/node_modules/") && name.endsWith(".md"))
    text = text.replace(/\/Users\/(?:claudiahdz|isaacs)\/|\/home\/knight\//g, "/example/")
      .replaceAll("deadbeefcafebad", "").replaceAll("bm90IG15IHJlYWwgcGFzc3dvcmQ=", "");
  for (const [label, regex] of patterns) if (regex.test(text)) fail(label);
  // Detect custom mail domains in first-party text too, except Git SSH examples.
  if (/\.(?:m?js|html|css|json|txt|md|ts|tsx|svg)$/i.test(name) && !name.includes("resources/npm/") &&
      /[\w.+-]@(?![23]x\.(?:png|webp|jpg)\b)[\w.-]+\.[a-z]{2,}\b/i.test(text.replaceAll("git@github.com:", ""))) fail("邮箱");
  // Node and npm contain upstream authors' emails. Do not exempt their keys or paths.
  if (!/(?:^|\/)resources\/(?:node$|npm\/)/.test(name) &&
      /[\w.+-]@(?:gmail|icloud|outlook|hotmail|qq|163|yahoo)\.com\b/i.test(text)) fail("个人邮箱");
}

export function scan(root, name = path.basename(root)) {
  const st = fs.lstatSync(root);
  if (st.isSymbolicLink()) throw new Error("禁止打包符号链接 " + name);
  if (st.isFile()) return inspect(name, fs.readFileSync(root));
  if (!st.isDirectory()) throw new Error("禁止打包特殊文件 " + name);
  for (const file of fs.readdirSync(root)) scan(path.join(root, file), name + "/" + file);
}

function embedded(binary) {
  // Only inspect codegen blobs actually linked into this executable, ignoring stale builds.
  const exe = fs.readFileSync(binary);
  const found = new Set();
  for (const target of fs.readdirSync("src-tauri/target")) {
    const builds = path.join("src-tauri/target", target, "release/build");
    if (!fs.existsSync(builds)) continue;
    for (const crate of fs.readdirSync(builds).filter(n => n.startsWith("ChatCode-"))) {
      const dir = path.join(builds, crate, "out/tauri-codegen-assets");
      if (!fs.existsSync(dir)) continue;
      for (const asset of fs.readdirSync(dir)) {
        const ext = path.extname(asset);
        if (![".html", ".js", ".css"].includes(ext)) continue;
        const data = fs.readFileSync(path.join(dir, asset));
        if (!exe.includes(data)) continue;
        inspect("embedded/" + asset, brotliDecompressSync(data));
        found.add(ext);
      }
    }
  }
  if (found.size !== 3) throw new Error("无法核对内嵌前端资源，请从本次构建目录检查");
}

function check(stage, app) {
  if (stage === "pre") {
    const config = JSON.parse(fs.readFileSync("src-tauri/tauri.conf.json"));
    if (config.build.frontendDist !== "../dist" || config.bundle.externalBin ||
        JSON.stringify(config.bundle.resources) !== JSON.stringify(["resources/sidecar.mjs","resources/device-proxy.cjs","resources/gateway.py","resources/ssh_mux.py","resources/node","resources/npm"]))
      throw new Error("打包资源清单变化，请先审核隐私检查范围");
    scan("sidecar/device-proxy.cjs");
    scan("scripts/tt-vpn/gateway.py");
    scan("scripts/tt-vpn/ssh_mux.py");
    scan("public");
    scan("index.html");
    scan("src-tauri/tauri.conf.json");
  } else if (stage === "inputs") {
    checkBundledSdk("src-tauri/resources/sidecar.mjs");
    scan("dist");
    scan("src-tauri/resources");
  } else if (stage === "binary") {
    const target = process.env.TAURI_ENV_TARGET_TRIPLE || "";
    const binary = path.join("src-tauri/target", target, "release/ChatCode");
    scan(binary);
    embedded(binary);
  } else if (stage === "app" && app) {
    checkBundledSdk(path.join(app, "Contents/Resources/resources/sidecar.mjs"));
    scan(app);
    embedded(path.join(app, "Contents/MacOS/ChatCode"));
  } else throw new Error("privacy-check.mjs pre | inputs | binary | app <ChatCode.app>");
  console.log("隐私检查通过", stage);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  try { check(...process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
