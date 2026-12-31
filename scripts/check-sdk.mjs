import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const sdk = "@anthropic-ai/claude-agent-sdk";
const installed = `node_modules/${sdk}`;
const pending = "src-tauri/target/sdk-smoke.pending";

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function versions() {
  const lock = readJson("package-lock.json").packages;
  return {
    declared: readJson("package.json").dependencies[sdk],
    root: lock[""].dependencies[sdk],
    locked: lock[installed]?.version,
    local: fs.existsSync(`${installed}/package.json`) ? readJson(`${installed}/package.json`).version : null,
  };
}

function verify(expected) {
  for (const [source, version] of Object.entries(versions())) {
    if (!expected || version !== expected) {
      throw new Error(`SDK 版本不一致，${source}=${version}，期望 ${expected}`);
    }
  }
}

function prepare() {
  // 直接读取官方标签，断网时禁止回退到 npm 的旧缓存。
  const latest = JSON.parse(execFileSync("curl", [
    "-q", "-fsS", "--max-time", "30", `https://registry.npmjs.org/${sdk}/latest`,
  ], { encoding: "utf8" }));
  if (latest.name !== sdk || !/^\d+\.\d+\.\d+$/.test(latest.version)) {
    throw new Error("无法确认 Claude Agent SDK 最新正式版");
  }
  const target = latest.version;
  const { declared, root, locked, local } = versions();
  const update = [declared, root, locked].some(version => version !== target);
  console.log(`Claude Agent SDK 本机 ${local}，npm latest ${target}`);
  if (update || local !== target) {
    // 安装或冒烟中断后，下次构建继续验证。
    fs.mkdirSync("src-tauri/target", { recursive: true });
    fs.writeFileSync(pending, target);
    const args = update ? ["install", "--save-exact", `${sdk}@${target}`] : ["ci"];
    execFileSync("npm", [...args, "--no-audit", "--no-fund"], { stdio: "inherit" });
  }
  verify(target);
  if (fs.existsSync(pending)) {
    execFileSync(process.execPath, ["sidecar/providers.e2e.mjs"], { stdio: "inherit" });
    fs.unlinkSync(pending);
  }
}

export function checkBundledSdk(file) {
  const expected = versions().locked;
  verify(expected);
  const source = fs.readFileSync(file, "utf8");
  const matches = [...source.matchAll(/\bCLAUDE_AGENT_SDK_VERSION\s*=\s*["']([^"']+)["']/g)];
  if (!matches.length || matches.some(match => match[1] !== expected)) {
    throw new Error(`无法确认 ${file} 内置的 Claude Agent SDK 为 ${expected}`);
  }
  console.log(`内置 Claude Agent SDK ${expected} 校验通过`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    prepare();
  } catch (error) {
    console.error("SDK 打包校验失败", error.message);
    process.exitCode = 1;
  }
}
