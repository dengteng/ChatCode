import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetch } from "@tauri-apps/plugin-http";
import { openUrl } from "../native";
import { btnPress } from "../lib/utils";
import { useStore } from "../store";
import { SDK_VERSION } from "../version";
import type { AuthStatus } from "../types";

const PACKAGES = {
  claude: {
    name: "Claude Code CLI", npm: "@anthropic-ai/claude-code",
    url: "https://code.claude.com/docs/en/setup#update-claude-code",
  },
  sdk: {
    name: "Claude Agent SDK", npm: "@anthropic-ai/claude-agent-sdk",
    url: "https://github.com/dengteng/ChatCode/releases/latest",
  },
  codex: {
    name: "Codex CLI", npm: "@openai/codex",
    url: "https://learn.chatgpt.com/docs/codex/cli#install-codex",
  },
};

type Runtime = keyof typeof PACKAGES;
type Versions = Partial<Record<Runtime, string>>;
const REGISTRIES = ["https://registry.npmjs.org", "https://registry.npmmirror.com"];
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/;

function hasNewVersion(current: string, latest: string) {
  const a = VERSION.exec(current), b = VERSION.exec(latest);
  if (!a || !b || b[4]) return false;
  for (const i of [1, 2, 3]) {
    const difference = Number(b[i]) - Number(a[i]);
    if (difference) return difference > 0;
  }
  return !!a[4];
}

async function lookup(runtime: Runtime) {
  for (const registry of REGISTRIES) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const url = `${registry}/${encodeURIComponent(PACKAGES[runtime].npm)}/latest`;
      const response = await fetch(url, {
        signal: controller.signal, connectTimeout: 5000, credentials: "omit",
      });
      if (!response.ok) continue;
      const { version } = await response.json();
      if (typeof version === "string") {
        const parsed = VERSION.exec(version);
        if (parsed && !parsed[4]) return version;
      }
    } catch {
      // Try the next registry without blocking the model selector.
    } finally {
      clearTimeout(timeout);
    }
  }
}

const checks = new Map<Runtime, { expires: number; result: Promise<string | undefined> }>();

function latestVersion(runtime: Runtime) {
  const existing = checks.get(runtime);
  if (existing && existing.expires > Date.now()) return existing.result;
  const entry = {
    expires: Infinity,
    result: lookup(runtime).then((version) => {
      entry.expires = Date.now() + (version ? 6 * 60 * 60_000 : 5 * 60_000);
      return version;
    }),
  };
  checks.set(runtime, entry);
  return entry.result;
}

export function RuntimeUpdates({ auth, provider }: {
  auth: AuthStatus | null;
  provider?: "claude" | "codex";
}) {
  const { t } = useTranslation();
  const { state: { connected, cliUpdating }, updateCli } = useStore();
  const [latest, setLatest] = useState<Versions>({});
  const claude = provider !== "codex";
  const codex = provider !== "claude" && !!auth?.codex?.version;
  const cli = claude && !!auth?.claude.version;

  useEffect(() => {
    let active = true;
    const runtimes: Runtime[] = [];
    if (claude) runtimes.push("sdk");
    if (cli) runtimes.push("claude");
    if (codex) runtimes.push("codex");
    for (const runtime of runtimes) {
      latestVersion(runtime).then((version) => {
        if (active) setLatest((previous) => ({ ...previous, [runtime]: version }));
      });
    }
    return () => { active = false; };
  }, [claude, cli, codex]);

  const current: Versions = {
    claude: cli ? auth?.claude.version : undefined,
    sdk: claude ? SDK_VERSION : undefined,
    codex: codex ? auth?.codex?.version : undefined,
  };
  const updates = (Object.keys(current) as Runtime[]).flatMap((runtime) => {
    const from = current[runtime], to = latest[runtime];
    return from && to && hasNewVersion(from, to) ? [{ runtime, from, to }] : [];
  });
  if (!updates.length) return null;

  return (
    <div className="runtime-updates">
      {updates.map(({ runtime, from, to }) => {
        const pkg = PACKAGES[runtime];
        const canUpdate = runtime !== "sdk" && !!auth?.cliUpdate?.[runtime];
        const busy = cliUpdating === runtime;
        const action = runtime === "sdk" ? t("查看应用发布")
          : busy ? t("更新中…") : canUpdate ? t("更新") : t("更新指南");
        return (
          <div className="runtime-update" key={runtime}>
            <div>
              <b>{pkg.name}</b> <span className="muted">{from} → {to}</span>
              {runtime === "sdk" && <div className="muted">{t("上游有新版本，内置 SDK 随 ChatCode 发布更新。")}</div>}
            </div>
            <button type="button" aria-label={`${pkg.name} · ${action}`}
              disabled={canUpdate && (!connected || !!cliUpdating)}
              {...btnPress(() => {
                if (runtime !== "sdk" && canUpdate) updateCli(runtime);
                else openUrl(pkg.url);
              })}>
              {action}
            </button>
          </div>
        );
      })}
    </div>
  );
}
