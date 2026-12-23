import { memo, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RotateCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ContextUsage } from "../types";
import { useApi } from "../store";
import { btnPress } from "../lib/utils";
import { contextPercent, contextRows } from "../lib/contextUsage";

type MeterProps = { sid: string; tokens: number; windowSize: number; status: string; usagePending?: boolean; compactPending?: boolean; onCompact: () => void };
type Snapshot = { version: string; data?: ContextUsage; error?: string };

// 用量条和浮层共用同一份快照。SDK 的压缩窗口可能小于模型列表里的标称容量。
export const ContextMeter = memo(function ContextMeter({ sid, tokens, windowSize, status, usagePending, compactPending, onCompact }: MeterProps) {
  const { t } = useTranslation();
  const { contextUsage } = useApi();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const timer = useRef<number>();
  const [mode, setMode] = useState<"preview" | "detail" | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [revision, refresh] = useState(0);
  const version = [tokens, windowSize, status, revision].join("/");
  const current = snapshot?.version === version ? snapshot : undefined;
  const detail = mode === "detail";
  const open = mode !== null;
  const data = current?.data;
  const total = data?.totalTokens ?? tokens;
  // 同一模型进入新一轮时保留已确认的窗口大小，分类和用量仍随新请求更新。
  const capacity = snapshot?.data?.rawMaxTokens || snapshot?.data?.maxTokens || windowSize;
  const pct = capacity > 0 ? total / capacity * 100 : 0;
  const measured = !usagePending || !!data;
  const percent = measured ? `${Math.round(pct)}%` : "—";
  const amount = measured ? fmt(total) : "—";

  const cancelTimer = () => window.clearTimeout(timer.current);
  const close = () => {
    cancelTimer();
    setMode(null);
    setSnapshot(prev => prev?.error ? undefined : prev);
  };
  const enter = () => {
    cancelTimer();
    if (!open) timer.current = window.setTimeout(() => setMode("preview"), 180);
  };
  const leave = () => {
    cancelTimer();
    if (!detail) timer.current = window.setTimeout(close, 160);
  };
  const toggle = () => {
    cancelTimer();
    if (current?.error) setSnapshot(undefined);
    setMode(detail ? null : "detail");
  };
  useEffect(() => cancelTimer, []);
  // 同一轮来回悬停、预览转详情都复用请求；换会话或模型由外层 key 重置。
  const request = useRef<{ version: string; promise: Promise<ContextUsage> }>();
  useEffect(() => {
    if (!open || current) return;
    if (request.current?.version !== version) {
      request.current = { version, promise: contextUsage(sid, !detail) };
    }
    const pending = request.current;
    let live = true;
    pending.promise.then(
      data => { if (live) setSnapshot({ version, data }); },
      e => {
        if (request.current === pending) request.current = undefined;
        if (live) setSnapshot({ version, error: String(e?.message || e) });
      },
    );
    return () => { live = false; };
  }, [open, current, version, contextUsage, sid, detail]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!trigger.current?.contains(e.target as Node) && !panel.current?.contains(e.target as Node)) close();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (panel.current?.contains(document.activeElement)) trigger.current?.focus();
      close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);
  useEffect(() => {
    if (detail && document.activeElement === trigger.current) panel.current?.focus();
  }, [detail]);

  const anchor = open && trigger.current?.getBoundingClientRect();
  return <>
    <button className="meter meter-click" ref={trigger} aria-expanded={open} aria-controls={open ? id : undefined}
      aria-label={`${t("上下文构成")} ${amount} / ${fmt(capacity)} · ${percent}`}
      onMouseEnter={enter} onMouseLeave={leave} onFocus={enter} onBlur={cancelTimer} {...btnPress(toggle)}>
      <span className="meter-label">{t("上下文({{w}})", { w: fmt(capacity) })}</span>
      <span className="meter-track"><span className={`meter-fill ${pct > 80 ? "warn" : ""}`} style={{ width: `${Math.min(100, pct)}%` }} /></span>
      <span className="meter-label"><span className="meter-detail">{percent}</span></span>
    </button>
    {anchor && createPortal(
      <div id={id} className="ctxp" ref={panel} tabIndex={-1}
        role="dialog" aria-label={t("上下文构成")}
        style={{ left: Math.max(8, Math.min(anchor.left, window.innerWidth - 352 - 8)),
          bottom: window.innerHeight - anchor.top + 7, maxHeight: Math.max(0, anchor.top - 15) }}
        onMouseEnter={cancelTimer} onMouseLeave={leave}>
        <div className="ctxp-content">
          <div className="ctxp-head">
            <b>{t("上下文构成")}</b>
            <span className="muted">{amount} / {fmt(capacity)} ({percent})</span>
            <button className="ghost" disabled={!current} aria-label={t("刷新")} title={t("刷新")}
              {...btnPress(() => refresh(v => v + 1))}><RotateCw size={13} /></button>
          </div>
          <div className="ctxp-bar"><span style={{ width: `${Math.min(100, pct)}%` }} /></div>
          {data ? <Breakdown data={data} capacity={capacity} /> :
            <div className="muted ctxp-empty">{current?.error || t("加载中…")}</div>}
        </div>
        {measured && pct > 20 && <div className="ctxp-actions">
          <button type="button" className="ghost" disabled={compactPending}
            onClick={() => { trigger.current?.focus(); close(); onCompact(); }}>{t("压缩")}</button>
        </div>}
      </div>, document.body)}
  </>;
});

function Breakdown({ data, capacity }: { data: ContextUsage; capacity: number }) {
  const { t, i18n } = useTranslation();
  const { rows, deferred } = contextRows(data);
  const zh = i18n.language.startsWith("zh");
  return <>
    <div className="ctxp-rows">
      {rows.map(c => <div key={c.id ?? c.name} className="ctxp-row">
        <span>{zh ? c.zh : c.name}</span>
        <span className="ctxp-num">{fmt(c.tokens)}</span>
        <span className="ctxp-pct">{contextPercent(c.tokens, capacity)}</span>
      </div>)}
    </div>
    {!!deferred.length && <Section title={t("按需加载，不计入已用总量")}
      rows={deferred.map(c => [zh ? c.zh : c.name, c.tokens])} />}
    <Details data={data} />
  </>;
}

function Details({ data: d }: { data: ContextUsage }) {
  const { t } = useTranslation();
  const servers = new Map<string, number>();
  for (const x of d.mcpTools ?? []) {
    if (x.isLoaded !== false) servers.set(x.serverName, (servers.get(x.serverName) ?? 0) + x.tokens);
  }
  const mcp = [...servers].sort((a, b) => b[1] - a[1]);
  const tools = [...(d.messageBreakdown?.toolCallsByType ?? [])].sort((a, b) => b.callTokens + b.resultTokens - a.callTokens - a.resultTokens).slice(0, 5);
  const messages = d.messageBreakdown;
  const messageRows: [string, number][] = [
    [t("用户消息"), messages?.userMessageTokens ?? 0],
    [t("助手消息"), messages?.assistantMessageTokens ?? 0],
    [t("工具调用"), messages?.toolCallTokens ?? 0],
    [t("工具结果"), messages?.toolResultTokens ?? 0],
    [t("对话附件"), messages?.attachmentTokens ?? 0],
    [t("转入的上下文"), messages?.redirectedContextTokens ?? 0],
    [t("未归类"), messages?.unattributedTokens ?? 0],
  ];
  const messageDetails = messageRows.filter(([, tokens]) => tokens > 0).sort((a, b) => b[1] - a[1]);
  const skills = [...(d.skills?.skillFrontmatter ?? [])].sort((a, b) => b.tokens - a.tokens).slice(0, 5);
  return <>
    <div className="muted ctxp-note">{t(d.categories.some(c => c.id === "cached_input")
      ? "Codex 仅提供合计与缓存用量，逐项上下文占用不可用"
      : "各项用量根据最近一次请求估算")}</div>
    {d.isAutoCompactEnabled && !!d.autoCompactThreshold && <div className="muted ctxp-note">{t("到 {{n}} 自动压缩", { n: fmt(d.autoCompactThreshold) })}</div>}
    {!!messageDetails.length && <Section title={t("对话消息")} rows={messageDetails} />}
    {!!d.systemPromptSections?.length && <Section title={t("系统提示")} rows={d.systemPromptSections.map(x => [x.name, x.tokens])} />}
    {!!d.systemTools?.length && <Section title={t("内置工具")} rows={d.systemTools.map(x => [x.name, x.tokens])} />}
    {!!d.mcpInstructions?.length && <Section title={t("MCP 服务说明")} rows={d.mcpInstructions.map(x => [x.serverName, x.tokens])} />}
    {!!d.agents?.length && <Section title={t("自定义智能体")} rows={d.agents.map(x => [x.agentType, x.tokens])} />}
    {!!d.memoryFiles?.length && <Section title={t("记忆文件")} rows={[...d.memoryFiles].sort((a, b) => b.tokens - a.tokens).map((f) => [f.path.replace(/^\/Users\/[^/]+/, "~"), f.tokens])} />}
    {!!mcp.length && <Section title={t("MCP 工具(按服务)")} rows={mcp} />}
    {!!skills.length && <Section title={t("Skills 说明 · 共 {{n}} 个", { n: d.skills!.includedSkills })} rows={skills.map((s) => [s.name, s.tokens])} />}
    {!!d.recentToolCalls?.length && <Section title={t("最近一轮工具调用与结果（估算）")}
      rows={d.recentToolCalls.map(x => [x.name, x.tokens])} />}
    {!!tools.length && <Section title={t("对话里的工具调用")} rows={tools.map((x) => [x.name, x.callTokens + x.resultTokens])} />}
    {!!d.messageBreakdown?.attachmentsByType?.length && <Section title={t("对话附件")}
      rows={d.messageBreakdown.attachmentsByType.map(x => [x.name, x.tokens])} />}
  </>;
}

function Section({ title, rows }: { title: string; rows: [string, number][] }) {
  return <div className="ctxp-sec">
    <div className="ctxp-sec-h">{title}</div>
    {rows.map(([k, v], i) => <div key={i} className="ctxp-row"><span title={k}>{k}</span><span className="ctxp-num">{fmt(v)}</span></div>)}
  </div>;
}

function fmt(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  return n >= 1000 ? `${Number((n / 1000).toFixed(1))}k` : String(n);
}
