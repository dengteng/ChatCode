import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { X } from "lucide-react";
import { SIDECAR_PORT } from "../store";
import type { SshHost } from "../types";
import { remoteCall } from "../lib/remote";
import "./remote-agent.css";

export function WorkerSetting() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState<boolean>();
  const [detail, setDetail] = useState("");
  const [busy, setBusy] = useState(false);
  async function update(enabled?: boolean) {
    setBusy(true);
    try {
      const result = await remoteCall<{enabled: boolean; detail: string}>({ type: "worker_settings", enabled });
      setEnabled(result.enabled);
      setDetail(result.detail);
    } catch (error) { setDetail(String(error)); }
    finally { setBusy(false); }
  }
  useEffect(() => { void update(); }, []);
  return <section>
    <label className="worker-toggle">
      <input type="checkbox" checked={!!enabled} disabled={busy || enabled === undefined}
        onChange={e => void update(e.target.checked)} />
      {t("允许通过 SSH 在本机运行 Codex")}
    </label>
    <p className="settings-note">{t("保持 ChatCode 运行。能 SSH 登录此用户的设备可使用本机订阅、访问项目和查看远程会话。")}</p>
    {detail && <p role="alert">{detail}</p>}
  </section>;
}

type Item = { role: string; text: string; id?: string };
type Session = { id: string; turn: string; cwd: string; model: string; messages: Item[]; status: string };
type Approval = { id: string; tool: string; input: unknown };
type NodeInfo = { models: { model: string; displayName: string }[]; method: string; sessions: { id: string; label: string }[] };

export function RemoteAgent({ host, close }: { host: SshHost; close: () => void }) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const stream = useRef<HTMLDivElement>(null);
  const socket = useRef<WebSocket>();
  const selected = useRef("");
  const [attempt, retry] = useState(0);
  const [info, setInfo] = useState<NodeInfo>();
  const [session, setSession] = useState<Session>();
  const [model, setModel] = useState("");
  const [cwd, setCwd] = useState("");
  const [partial, setPartial] = useState("");
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [offline, setOffline] = useState(false);
  const submitted = useRef("");
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    let disposed = false;
    let reconnect: number | undefined;
    let connected = false;
    setInfo(undefined);
    setOffline(false);
    setError("");
    invoke<string>("sidecar_token").catch(() => "").then(token => {
      if (disposed) return;
      const params = new URLSearchParams({ token, host: host.id! });
      const ws = new WebSocket(`ws://127.0.0.1:${SIDECAR_PORT}/worker?${params}`);
      socket.current = ws;
      const timer = window.setTimeout(() => ws.close(), 35000);
      ws.onclose = () => {
        clearTimeout(timer);
        if (disposed) return;
        setOffline(true);
        setPending(false);
        // Reattach once after an established link drops. Never resend a turn.
        if (connected) reconnect = window.setTimeout(() => retry(n => n + 1), 2500);
      };
      ws.onmessage = event => {
        if (disposed) return;
        let m;
        try { m = JSON.parse(event.data); } catch { return; }
        switch (m.type) {
          case "ready":
            clearTimeout(timer);
            if (m.version !== 1) { setError(t("请更新两端 ChatCode")); ws.close(); return; }
            connected = true;
            if (!selected.current && submitted.current && m.sessions.some((s: {id: string}) => s.id === submitted.current)) {
              selected.current = submitted.current;
            }
            setInfo(m);
            setModel(prev => m.models.some((row: {model: string}) => row.model === prev) ? prev : m.models[0].model);
            if (selected.current && !m.sessions.some((s: {id: string}) => s.id === selected.current)) {
              setError(t("远程会话不存在"));
              selected.current = "";
              setSession(undefined);
              setPartial("");
              setApprovals([]);
            }
            if (selected.current) {
              setPending(true);
              ws.send(JSON.stringify({ type: "select", id: selected.current }));
            }
            break;
          case "snapshot": {
            const record: Session = m.record;
            selected.current = record.id;
            setSession(record);
            setPartial(m.partial);
            setApprovals(m.approvals);
            setPending(false);
            if (record.messages.some(item => item.id === submitted.current)) {
              setDraft("");
              submitted.current = "";
            }
            setInfo(prev => !prev || prev.sessions.some(s => s.id === record.id) ? prev : {
              ...prev, sessions: [{ id: record.id, label: record.messages[0].text.slice(0, 45) }, ...prev.sessions],
            });
            break;
          }
          case "item":
            setSession(prev => prev && { ...prev, messages: [...prev.messages, m.item] });
            if (m.item.role === "agent") setPartial("");
            break;
          case "delta": setPartial(prev => prev + m.text); break;
          case "approval": setApprovals(prev => [...prev, m.card]); break;
          case "resolved": setApprovals(prev => prev.filter(a => a.id !== m.id)); break;
          case "offline":
          case "error":
            if (m.error) setError(m.error);
            setPending(false);
            break;
        }
      };
    });
    return () => {
      disposed = true;
      window.clearTimeout(reconnect);
      socket.current?.close();
    };
  }, [attempt, host.id, t]);
  useEffect(() => {
    const el = stream.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [session, partial, approvals]);

  function send(message: object) {
    if (socket.current?.readyState !== WebSocket.OPEN) {
      setPending(false);
      setOffline(true);
      return;
    }
    setError("");
    socket.current.send(JSON.stringify({ ...message, sessionId: session?.id }));
  }
  const busy = session?.status === "running";
  function submit() {
    if (!draft.trim() || !info || offline || busy || pending || (!session && !cwd.trim())) return;
    submitted.current ||= crypto.randomUUID();
    setPending(true);
    send({ type: "send", text: draft, model, cwd, requestId: submitted.current });
  }
  return <dialog className="remote-agent" ref={dialog} onCancel={close}>
    <header>
      <strong>{t("远程 Agent")} · {host.label || host.host}</strong>
      <span className="muted">{info?.method}</span>
      <button aria-label={t("关闭")} onClick={close}><X size={18} /></button>
    </header>
    {offline ? <div>
      {t("连接已断开，请检查 SSH 和远端 Worker。重连后请核对会话。")}
      <button onClick={() => retry(n => n + 1)}>{t("重新连接")}</button>
    </div> : !info ? <p>{t("连接中…")}</p> :
      <div className="remote-fields">
        <select value={session?.id || ""} disabled={pending} aria-label={t("远程会话")}
          onChange={e => {
            selected.current = e.target.value;
            setDraft("");
            submitted.current = "";
            if (selected.current) {
              setPending(true);
              send({ type: "select", id: selected.current });
            } else {
              setSession(undefined);
              setApprovals([]);
              setPartial("");
              retry(n => n + 1);
            }
          }}>
          <option value="">{t("新会话")}</option>
          {info.sessions.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
        {session ? <span>{session.model} · {session.cwd}</span> : <>
          <select value={model} disabled={pending} onChange={e => setModel(e.target.value)} aria-label={t("模型")}>
            {info.models.map(m => <option key={m.model} value={m.model}>{m.displayName}</option>)}
          </select>
          <input placeholder={t("远端项目目录，例如 ~/projects/app")} value={cwd} disabled={pending} onChange={e => setCwd(e.target.value)} />
        </>}
      </div>}
    {error && <div role="alert">{error}</div>}
    <div className="remote-stream" ref={stream}>
      {session?.messages.map((item, i) => <div key={i} className={item.role}>
        {item.role === "agent" ? <Markdown remarkPlugins={[remarkGfm]} components={{
          img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span>,
        }}>{item.text}</Markdown> : item.text}
      </div>)}
      {partial && <div>{partial}</div>}
      {session?.status === "unknown" && <p>{t("执行端已重启，请核对上一轮结果")}</p>}
      {session?.status === "interrupted" && <p>{t("已中断")}</p>}
      {busy && !offline && <p>{t("执行中…")}</p>}
    </div>
    {approvals.map(a => <div key={a.id} className="remote-approval">
      <b>{a.tool}</b><pre>{JSON.stringify(a.input, null, 2)}</pre>
      {[false, true].map(allow => <button key={String(allow)} disabled={offline || !info}
        onClick={() => send({ type: "answer", id: a.id, allow })}>{allow ? t("允许一次") : t("拒绝")}</button>)}
    </div>)}
    <footer>
      <textarea placeholder={t("输入消息")} value={draft} disabled={pending}
        onChange={e => { submitted.current = ""; setDraft(e.target.value); }}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
        }} />
      {busy ? <button disabled={!info || offline} onClick={() => send({ type: "interrupt", turn: session?.turn })}>{t("中断")}</button>
        : <button className="primary" disabled={!info || offline || pending || !draft.trim() || (!session && !cwd.trim())}
          onClick={submit}>{t("发送")}</button>}
    </footer>
  </dialog>;
}
