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

export function gitEnv(config, base = process.env) {
  if (!config?.url) return {};
  let parsed;
  try { parsed = gitProxyConfig(config.url, config.ssh); }
  catch { return {}; } // Malformed on-disk settings must not crash the sidecar.
  const {url, ssh} = parsed;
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
