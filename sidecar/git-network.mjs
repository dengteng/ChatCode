import { execFileSync } from "node:child_process";

// Accept only loopback listeners. In particular no authentication or shell
// fragments can enter the SSH command. No global or repository config writes.
export function gitProxyConfig(url = "", ssh = false) {
  if (typeof url !== "string") throw Error("Invalid Git proxy");
  if (!url.trim()) return {url:"", ssh:false};
  const match = /^(http|socks5h?):\/\/(127\.0\.0\.1|localhost):(\d{1,5})\/?$/.exec(url.trim());
  if (!match || !+match[3] || +match[3] > 65535) throw Error("Invalid Git proxy");
  const protocol = match[1] === "http" ? "http" : "socks5h";
  return {url: protocol + "://" + match[2] + ":" + Number(match[3]), ssh: ssh === true};
}

// Only the global dictionary applies here. Scoped VPN entries may use
// identical keys and must not override the active network's proxy.
export function parseSystemProxy(output) {
  const fields = new Map();
  let depth = 0;
  for (const line of output.split("\n")) {
    const text = line.trim();
    if (text === "}") depth--;
    else if (text.endsWith("{")) depth++;
    else if (depth === 1) {
      const pair = /^(HTTPS?|SOCKS)(Enable|Proxy|Port)\s*:\s*(\S+)$/.exec(text);
      if (pair) fields.set(pair[1] + pair[2], pair[3]);
    }
  }
  for (const kind of ["HTTPS", "HTTP", "SOCKS"]) {
    if (fields.get(kind + "Enable") !== "1") continue;
    const host = fields.get(kind + "Proxy");
    const port = fields.get(kind + "Port");
    if (!["127.0.0.1", "localhost"].includes(host) || !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) continue;
    return (kind === "SOCKS" ? "socks5h" : "http") + "://" + host + ":" + Number(port);
  }
  return "";
}

export function systemGitProxy() {
  if (process.platform !== "darwin") return "";
  try {
    return parseSystemProxy(execFileSync("/usr/sbin/scutil", ["--proxy"], {
      encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"],
    }));
  } catch { return ""; }
}

export function gitProxySettings({url = "", ssh, mode} = {}) {
  // Retain manual URLs saved by earlier releases, including when toggling modes.
  const parsed = gitProxyConfig(url);
  const choice = mode ?? (parsed.url ? "manual" : "system");
  if (!["manual", "system", "off"].includes(choice) || (choice === "manual" && !parsed.url))
    throw Error("Invalid Git proxy mode");
  return {mode: choice, url: parsed.url, ssh: choice !== "off" && ssh === true};
}

export function gitEnv(config, base = process.env, detect = systemGitProxy) {
  let parsed;
  try { parsed = gitProxySettings(config ?? {}); }
  catch { return {}; } // Malformed on-disk settings must not crash the sidecar.
  const {mode, ssh} = parsed;
  const url = mode === "system" ? detect() : mode === "manual" ? parsed.url : "";
  // System without a supported proxy leaves the user's Git settings intact.
  // Explicit off overrides http.proxy (including curl's environment fallback).
  if (!url && mode !== "off") return {};
  const env = {};
  let n = Number(base.GIT_CONFIG_COUNT || 0);
  const add = (key, value) => {
    env["GIT_CONFIG_KEY_" + n] = key;
    env["GIT_CONFIG_VALUE_" + n++] = value;
  };
  add("http.proxy", url);
  if (ssh) {
    const proxy = url.split("://")[1];
    const type = url.startsWith("http:") ? "connect" : "5";
    add("core.sshCommand", `ssh -o 'ProxyCommand=/usr/bin/nc -X ${type} -x ${proxy} %h %p'`);
  }
  env.GIT_CONFIG_COUNT = String(n);
  return env;
}

export function gitNetworkCommand(command) {
  return /\bgit\s+(?:(?:-[Cc]|--git-dir|--work-tree)\s+(?:"[^"]*"|'[^']*'|\S+)\s+|--[\w-]+(?:=\S+)?\s+)*(?:pull|push|fetch|clone|ls-remote|submodule\s+update|remote\s+update)\b/.test(command);
}
