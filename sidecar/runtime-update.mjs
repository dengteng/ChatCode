import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const packages = {
  claude: { bin: "claude", npm: "@anthropic-ai/claude-code", casks: ["claude-code", "claude-code@latest"] },
  codex: { bin: "codex", npm: "@openai/codex", casks: ["codex"] },
};

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}

export function cliUpdateCommand(runtime, launcher) {
  const pkg = Object.hasOwn(packages, runtime) ? packages[runtime] : null;
  if (!pkg || !launcher || !path.isAbsolute(launcher) || !executable(launcher)) return null;

  const home = os.homedir();
  const prefix = path.dirname(path.dirname(launcher));
  let target, realHome, realPrefix;
  try {
    target = fs.realpathSync(launcher);
    realHome = fs.realpathSync(home);
    realPrefix = fs.realpathSync(prefix);
  } catch { return null; }
  const native = path.join(realHome, ".local", "share", "claude", "versions");
  if (runtime === "claude" && launcher === path.join(home, ".local", "bin", "claude") &&
      path.dirname(target) === native) {
    return { bin: launcher, args: ["update"] };
  }

  if (launcher !== path.join(prefix, "bin", pkg.bin)) return null;
  const brew = path.join(prefix, "bin", "brew");
  const cask = pkg.casks.find((name) => target.startsWith(path.join(realPrefix, "Caskroom", name) + path.sep));
  if (cask && executable(brew)) {
    return { bin: brew, args: ["upgrade", "--cask", cask], env: { HOMEBREW_NO_AUTO_UPDATE: "1" } };
  }

  const npmPackage = path.join(realPrefix, "lib", "node_modules", pkg.npm);
  if (!target.startsWith(npmPackage + path.sep)) return null;
  const npmArgs = ["install", "--global", "--prefix", prefix, `${pkg.npm}@latest`];
  const bundled = path.join(path.dirname(process.argv[1] || ""), "npm", "bin", "npm-cli.js");
  if (prefix === path.join(home, ".ChatCode", "npm") && path.isAbsolute(bundled) && fs.existsSync(bundled)) {
    const search = [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter);
    return { bin: process.execPath, args: [bundled, ...npmArgs], env: { PATH: search } };
  }
  const npm = [path.join(prefix, "bin"), ...(process.env.PATH || "").split(path.delimiter)]
    .filter(path.isAbsolute).map((dir) => path.join(dir, "npm")).find(executable);
  return npm ? { bin: npm, args: npmArgs } : null;
}

export function cliVersion(output) {
  return output.match(/^\s*(?:codex-cli\s+)?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?=\s|$)/)?.[1] || "";
}

// 只终止本次安装的独立进程组。安装器输出可能含私有源凭据，不向 UI 转发。
export function runInstaller(command, env, signal, timeout = 300_000) {
  if (signal.aborted) return Promise.resolve({ error: "cancelled" });
  return new Promise((resolve) => {
    const child = spawn(command.bin, command.args, {
      cwd: os.homedir(), env, detached: true, stdio: "ignore",
    });
    let reason, force;
    const kill = (sig) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, sig); } catch { /* 已退出 */ }
    };
    const stop = (error) => {
      if (reason) return;
      reason = error;
      kill("SIGTERM");
      force = setTimeout(() => kill("SIGKILL"), 2000);
    };
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeout);
    signal.addEventListener("abort", cancel, { once: true });
    child.once("error", () => { reason ||= "command"; });
    child.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(force);
      signal.removeEventListener("abort", cancel);
      if (force) kill("SIGKILL"); // 父进程已退出，清理仍留在组里的子进程
      resolve(reason ? { error: reason } : code === 0 ? {} : { error: "command", code });
    });
  });
}

// 原生 Claude 启动链接变更时，下一轮会自动重建进程。其余常驻进程沿用旧版。
export function restartForCli(runtime, sessions, currentClaudePath) {
  return Array.from(sessions).some(s => s.q && s.cliRuntime === runtime &&
    !(runtime === "claude" && s.binReal && currentClaudePath && s.binReal !== currentClaudePath));
}
