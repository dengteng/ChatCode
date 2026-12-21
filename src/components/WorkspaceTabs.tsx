import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleAlert, GitBranch, GitBranchPlus, GitMerge, House, LoaderCircle, Plus, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useStore } from "../store";
import { remoteCall } from "../lib/remote";
import { btnPress } from "../lib/utils";
import type { Session } from "../types";
import { ConfirmDialog } from "./ConfirmDialog";
import { toast } from "./Toast";

export function WorkspaceTabs({ session, directoryBar }: { session: Session; directoryBar: HTMLDivElement | null}) {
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
  useEffect(() => { setDialog(null); }, [session.id]);
  useLayoutEffect(() => {
    const tab = selected.current;
    if (!tab) return;
    const list = tab.parentElement!;
    const edges = () => {
      list.toggleAttribute("data-start", list.scrollLeft > 1);
      list.toggleAttribute("data-end", list.scrollLeft + list.clientWidth < list.scrollWidth - 1);
    };
    const reveal = () => {
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
      edges();
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    for (const child of list.children) observer.observe(child);
    list.addEventListener("scroll", edges);
    return () => { observer.disconnect(); list.removeEventListener("scroll", edges); };
  }, [session.id, kids.length]);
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
  const tabs = [parent, ...kids];
  const mergeLabel = t("合入 {{branch}}", { branch: work?.base });
  const navigate = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex(e => e.id === session.id);
    const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (next == null || event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    if (index !== next) reopenSession(tabs[next].id);
  };
  const create = <button className="workspace-add" disabled={busy} aria-label={busy ? t("处理中…") : t("新建子会话")}
    title={t("新建隔离开发目录")} {...btnPress(() => setDialog("create"))}>
    {busy ? <LoaderCircle size={14} className="ico-spin"/> : kids.length ? <Plus size={16}/> : <GitBranchPlus size={14}/>}
    {!kids.length && <span>{busy ? t("处理中…") : t("新建子会话")}</span>}
  </button>;
  // 没有可切换的标签时，只在目录旁放新建入口。两种布局共用同一个操作弹窗。
  const bar = !kids.length ? directoryBar && createPortal(
    <div className="workspace-new">{create}</div>, directoryBar
  ) : (
    <div className="workspace-tabs">
      <div role="tablist" aria-label={t("会话标签")} className="workspace-list" onKeyDown={navigate}
        onWheel={e => { if (!e.deltaX && !e.ctrlKey) e.currentTarget.scrollLeft += e.deltaY; }}>
        {tabs.map(e => {
          const on = e.id === session.id;
          const status = state.sessions[e.id]?.status ?? e.status;
          const label = e === parent ? t("主会话") : e.title;
          const activity = status === "waiting" ? t("待确认") : status === "running" ? t("运行中") : "";
          return <button key={e.id} role="tab" aria-selected={on} ref={on ? selected : null} tabIndex={on ? 0 : -1}
            aria-label={activity ? label + " · " + activity : label}
            title={[e.title, activity, e.cwd].filter(Boolean).join(" · ")} {...btnPress(() => !on && reopenSession(e.id))}>
            {status === "waiting" ? <CircleAlert size={14} className="workspace-waiting"/> :
              status === "running" ? <LoaderCircle size={14} className="ico-spin"/> :
              e === parent ? <House size={14}/> : <GitBranch size={14}/>}
            <span>{label}</span>
          </button>;
        })}
      </div>
      {create}
      {work && <div className="workspace-tab-actions">
        <button disabled={busy} className="workspace-merge" aria-label={mergeLabel} title={mergeLabel} {...btnPress(() => setDialog("merge"))}>
          <GitMerge size={14}/><span>{mergeLabel}</span>
        </button>
        <button disabled={busy} className="workspace-close" aria-label={t("关闭开发目录")} title={t("关闭开发目录")} {...btnPress(() => setDialog("close"))}><X size={15}/></button>
      </div>}
    </div>
  );
  return <>
    {bar}
    {dialog && <ConfirmDialog title={dialog === "create" ? t("新建子会话") : dialog === "merge" ? mergeLabel : t("关闭开发目录")}
      danger={dialog === "close"} onCancel={() => setDialog(null)} onConfirm={act}
      body={dialog === "create" ? <>
        {t("从主会话当前分支的最新提交创建独立目录，不带入未提交的改动。")}
        <input className="task-field" autoFocus ref={name} maxLength={60} placeholder={t("任务名称（可选）")}
          onKeyDown={e => { if(e.nativeEvent.isComposing) return; if(e.key==="Enter") act(); if(e.key==="Escape") setDialog(null); }}/>
      </> : <>{dialog === "merge" ? t("请先提交改动。合入成功后移除临时目录和已合并分支，不推送到远端。") :
        t("移除干净的临时目录，未合入的提交会保留在分支 {{branch}}。",{branch:work?.head})} {t("临时目录内被 Git 忽略的文件也会移除。")}</>} />}
  </>;
}
