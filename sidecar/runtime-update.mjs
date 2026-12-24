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
