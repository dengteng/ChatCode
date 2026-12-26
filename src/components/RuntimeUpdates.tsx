import { useEffect, useRef, useState } from "react";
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
  const { state: { connected, cliJob }, updateCli } = useStore();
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
        const busy = cliJob?.runtime === runtime && cliJob.stage !== "done";
        const action = runtime === "sdk" ? t("查看应用发布")
          : busy ? t("更新中…") : canUpdate ? t("更新") : t("更新指南");
        return (
          <div className="runtime-update" key={runtime}>
            <div>
              <b>{pkg.name}</b> <span className="muted">{from} → {to}</span>
              {runtime === "sdk" && <div className="muted">{t("上游有新版本，内置 SDK 随 ChatCode 发布更新。")}</div>}
            </div>
            <button type="button" aria-label={`${pkg.name} · ${action}`}
              disabled={canUpdate && (!connected || !!cliJob)}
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

// 挂在 App，模型菜单收起后仍能看到进度。安装器没有可靠的字节百分比。
export function CliUpdateDialog() {
  const { t } = useTranslation();
  const { state, cancelCliUpdate, dismissCliUpdate } = useStore();
  const job = state.cliJob;
  const ref = useRef<HTMLDialogElement>(null);
  const [seconds, setSeconds] = useState(0);
  const done = job?.stage === "done";
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [job?.id]);
  useEffect(() => {
    if (!job || done) return;
    const tick = () => setSeconds(Math.max(0, Math.floor((Date.now() - job.started) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [job?.started, done]);
  if (!job) return null;

  const { runtime, stage, error, version, before, code } = job;
  const name = PACKAGES[runtime].name;
  const steps = [t("检查版本"), t("安装更新"), t("核验版本")];
  const step = stage === "check" ? 0 : stage === "verify" ? 2 : 1;
  const busy = state.index.some(e => e.status === "running" || e.status === "waiting") ||
    Object.values(state.sessions).some(s => s.status === "running" || s.status === "waiting" || s.bgTasks?.length || s.bgWait);
  const reason = error === "unsupported" ? t("请按更新指南手动更新")
    : error === "version" ? t("无法读取已安装版本")
    : error === "timeout" ? t("更新命令超时")
    : code ? t("更新命令退出（{{code}}）", { code }) : t("更新命令执行失败");
  const result = error === "cancelled" ? t("已取消更新")
    : error ? t("{{name}} 更新失败：{{reason}}", { name, reason })
    : t(version !== before ? "{{name}} 已更新至 {{version}}" : "{{name}} 当前渠道暂无更新（{{version}}）", { name, version });
  const canCancel = state.connected && (stage === "check" || stage === "install");
  return (
    <dialog ref={ref} className="commit-modal cli-dialog" aria-labelledby="cli-title"
      onKeyDown={e => e.stopPropagation()}
      onCancel={e => { e.preventDefault(); if (done) dismissCliUpdate(); }}>
      <div className="commit-modal-title update-title" id="cli-title">
        {name} {before && <span className="muted">{before}{version && version !== before && " → " + version}</span>}
      </div>
      {!done && <div className="cli-steps" aria-hidden>
        {steps.map((label, i) => <span key={label} className={i <= step ? "active" : ""}>{label}</span>)}
      </div>}
      <div role="status">{done ? result : !state.connected ? t("正在重新连接…")
        : stage === "cancelling" ? t("正在取消更新…") : steps[step] + "…"}</div>
      {done && error && error !== "version" && before && !version && <div className="muted">{t("无法读取已安装版本")}</div>}
      {done && job.restart && <div className="muted">{!state.connected || busy
        ? t("新会话已使用新版。请等所有会话和后台任务结束后，再重启 ChatCode。")
        : t("新会话已使用新版。请重启 ChatCode，让已有会话也使用新版。")}</div>}
      {done && !error && version !== before && !job.restart && <div className="muted">{t("无需重启 ChatCode。")}</div>}
      <div className="commit-modal-actions">
        {done ? <button className="hi" onClick={dismissCliUpdate}>{t("关闭")}</button> : <>
          <span className="muted">{t("已用 {{n}} 秒", { n: seconds })}</span>
          <button disabled={!canCancel} onClick={cancelCliUpdate}>{t("取消更新")}</button>
        </>}
      </div>
    </dialog>
  );
}
