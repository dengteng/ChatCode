import { useEffect, useRef, useState } from "react";
import { GitMerge, Plus, X, GitFork } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useStore } from "../store";
import { remoteCall } from "../lib/remote";
import type { Session } from "../types";
import { ConfirmDialog } from "./ConfirmDialog";
import { toast } from "./Toast";

export function WorkspaceTabs({session}: {session: Session}) {
  const { t } = useTranslation();
  const { state, reopenSession, requestGitInfo } = useStore();
  const [dialog, setDialog] = useState<"create"|"merge"|"close"|null>(null);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState("");
  const active = useRef(session.id);
  active.current = session.id;
  const name = useRef<HTMLInputElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const current = state.index.find(e => e.id === session.id);
  const parent = state.index.find(e => e.id === session.inheritFrom) ?? current;
  const kids = state.index.filter(e => e.inheritFrom === parent?.id);
  useEffect(() => { setDialog(null); selected.current?.scrollIntoView({block:"nearest",inline:"nearest"}); },[session.id]);
  useEffect(() => {
    if (target && state.index.some(e => e.id === target)) { setTarget(""); reopenSession(target); }
  },[target,state.index]);
  if (!parent || !current) return null;
  if (!kids.length && (state.git[parent.id]?.isRepo === false || session.ssh?.status === "connected")) return null;
  const work = current.workspace;
  const act = async () => {
    if (!dialog || busy) return;
    const title = name.current?.value.trim() || t("开发任务 {{n}}",{n:kids.length+1});
    setBusy(true); setDialog(null);
    try {
      if (dialog !== "create" && [session.id,parent.id].some(id => state.sessions[id]?.pending?.length))
        throw Error(t("请先处理待发消息"));
      const result = await remoteCall<{id?:string; kept?:string}>({type:"workspace_action",action:dialog,
        sessionId:dialog === "create" ? parent.id : session.id,title});
      if (result.id) { if (active.current === session.id) setTarget(result.id); }
      else {
        requestGitInfo(parent.id);
        toast(result.kept ? t("已保留分支 {{branch}}",{branch:result.kept}) : dialog === "merge" ? t("已合入主会话") : t("已关闭开发目录"));
      }
    } catch(e) { toast(String(e), "error"); }
    finally { setBusy(false); }
  };
  return <div className="workspace-tabs">
    <div role="tablist" className="workspace-list">
      {[parent,...kids].map(e => {
        const on = e.id === session.id;
        const status = state.sessions[e.id]?.status ?? e.status;
        return <button key={e.id} role="tab" aria-selected={on} ref={on ? selected : null}
          title={e.title+" · "+e.cwd} onClick={() => !on && reopenSession(e.id)}>
          {e !== parent && <GitFork size={12}/>}
          <span>{e === parent ? t("主会话") : e.title}</span>
          {status === "waiting" ? "!" : status === "running" ? "…" : ""}
        </button>;
      })}
    </div>
    <button disabled={busy} onClick={() => setDialog("create")} title={t("新建隔离开发目录")}><Plus size={14}/>{!kids.length && t("新建子会话")}</button>
    {busy && <span className="muted">{t("处理中…")}</span>}
    {work && <>
      <button disabled={busy} className="workspace-merge" onClick={() => setDialog("merge")}><GitMerge size={13}/>{t("合入 {{branch}}",{branch:work.base})}</button>
      <button disabled={busy} title={t("关闭开发目录")} onClick={() => setDialog("close")}><X size={14}/></button>
    </>}
    {dialog && <ConfirmDialog title={dialog === "create" ? t("新建子会话") : dialog === "merge" ? t("合入 {{branch}}",{branch:work?.base}) : t("关闭开发目录")}
      danger={dialog === "close"} onCancel={() => setDialog(null)} onConfirm={act}
      body={dialog === "create" ? <>
        {t("从主会话当前分支的最新提交创建独立目录，不带入未提交的改动。")}
        <input className="task-field" autoFocus ref={name} maxLength={60} placeholder={t("任务名称（可选）")}
          onKeyDown={e => { if(e.nativeEvent.isComposing) return; if(e.key==="Enter") act(); if(e.key==="Escape") setDialog(null); }}/>
      </> : <>{dialog === "merge" ? t("请先提交改动。合入成功后移除临时目录和已合并分支，不推送到远端。") :
        t("移除干净的临时目录，未合入的提交会保留在分支 {{branch}}。",{branch:work?.head})} {t("临时目录内被 Git 忽略的文件也会移除。")}</>} />}
  </div>;
}
