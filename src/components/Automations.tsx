import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { CalendarClock, X } from "lucide-react";
import { useStore } from "../store";
import { remoteCall } from "../lib/remote";
import { ConfirmDialog } from "./ConfirmDialog";

type Draft = {id?:string; name:string; sessionId:string; prompt:string; frequency:string; time:string; day:number};
type Task = Draft & {id:string; enabled:boolean; next:number; history:{at:number;status:string}[]};

export function Automations() {
  const {t} = useTranslation();
  const {state,reopenSession} = useStore();
  const [open,setOpen]=useState(false);
  const [tasks,setTasks]=useState<Task[]>([]);
  const [draft,setDraft]=useState<Draft>();
  const [remove,setRemove]=useState<Task>();
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const pending=useRef(false);
  const entries=state.index.filter(e=>!e.casual && !e.inheritFrom && e.groupId!=="archive");
  const weekdays=Array.from({length:7},(_,i)=>new Date(2024,0,7+i).toLocaleDateString(undefined,{weekday:"short"}));
  const statuses:Record<string,string>={running:t("运行中"),failed:t("失败"),done:t("完成"),interrupted:t("已中断")};
  async function request(action:string,id?:string) {
    if(pending.current) return;
    pending.current=true; setBusy(true); setError("");
    try {
      const res=await remoteCall<{tasks:Task[]}>({type:"automation",action,id,draft:action==="save"?draft:undefined});
      setTasks(res.tasks);
      if(action==="save") setDraft(undefined);
      if(action==="delete") setRemove(undefined);
    } catch(e) {setError(String(e));setRemove(undefined);}
    finally {pending.current=false;setBusy(false);}
  }
  useEffect(()=>{
    if(!open) return;
    request("list");
    const escape=(e:KeyboardEvent)=>{if(e.key==="Escape" && !e.isComposing){ e.stopPropagation();setOpen(false); }};
    const sync=(event:Event)=>setTasks((event as CustomEvent<Task[]>).detail);
    window.addEventListener("cc-automation-tasks",sync);
    window.addEventListener("keydown",escape,true);
    return ()=>{
      window.removeEventListener("cc-automation-tasks",sync);
      window.removeEventListener("keydown",escape,true);
    };
  },[open]);
  return <>
    <button className="automation-link" title={t("自动化任务")} onClick={()=>{setDraft(undefined);setRemove(undefined);setOpen(true);}}>
      <CalendarClock size={14}/><span>{t("自动化任务")}</span>
    </button>
    {open && createPortal(<div className="commit-modal-overlay" onMouseDown={()=>setOpen(false)}>
      <div className="commit-modal automation-panel" role="dialog" aria-label={t("自动化任务")} onMouseDown={e=>e.stopPropagation()}>
        <header><strong>{t("自动化任务")}</strong><button className="ghost" onClick={()=>setOpen(false)} aria-label={t("关闭")}><X size={15}/></button></header>
        <p className="muted">{t("使用主会话的模型和权限。后台服务运行时按本机时间执行，忙时顺延，离线错过多次只补一次。")}</p>
        {error && <p role="alert">{error}</p>}
        {draft ? <form onSubmit={e=>{e.preventDefault();request("save",draft.id);}}>
          <label>{t("任务名称")}<input required className="task-field" autoFocus value={draft.name} maxLength={80} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
          <label>{t("主会话")}<select required className="task-field" value={draft.sessionId} onChange={e=>setDraft({...draft,sessionId:e.target.value})}>
            <option value="">{t("选择会话")}</option>
            {entries.map(x=><option key={x.id} value={x.id}>{x.title} · {x.cwd}</option>)}
          </select></label>
          <div className="automation-controls">
            <select className="task-field" value={draft.frequency} onChange={e=>setDraft({...draft,frequency:e.target.value})}>
              <option value="hourly">{t("每小时")}</option><option value="daily">{t("每天")}</option><option value="weekly">{t("每周")}</option>
            </select>
            {draft.frequency==="weekly" && <select className="task-field" value={draft.day} onChange={e=>setDraft({...draft,day:+e.target.value})}>
              {weekdays.map((d,i)=><option key={d} value={i}>{d}</option>)}</select>}
            {draft.frequency==="hourly" ? <select className="task-field" value={draft.time.slice(3)} onChange={e=>setDraft({...draft,time:"00:"+e.target.value})}>
              {Array.from({length:60},(_,i)=><option key={i} value={String(i).padStart(2,"0")}>{t("第 {{n}} 分钟",{n:i})}</option>)}</select> :
              <input className="task-field" type="time" required value={draft.time} onChange={e=>setDraft({...draft,time:e.target.value})}/>}
          </div>
          <label>{t("任务指令")}<textarea className="task-field" required rows={5} value={draft.prompt} onChange={e=>setDraft({...draft,prompt:e.target.value})}/></label>
          <div className="commit-modal-actions"><button type="button" onClick={()=>setDraft(undefined)}>{t("取消")}</button>
            <button className="hi" disabled={busy}>{t("保存")}</button></div>
        </form> : <>
          {tasks.map(task=>{
            const entry=entries.find(x=>x.id===task.sessionId);
            return <section key={task.id}>
              <header><b>{task.name}</b><span className="muted">{!task.enabled?t("已暂停"):t("下次执行")+" "+new Date(task.next).toLocaleString()}</span></header>
              <button className="ghost" disabled={!entry} onClick={()=>{setOpen(false);reopenSession(task.sessionId);}}>{entry?.title??t("会话不可用")} ↗</button>
              <p>{task.prompt}</p>
              <details><summary>{t("运行记录")} · {task.history.length}</summary>
                {task.history.map(h=><p key={h.at}>{new Date(h.at).toLocaleString()} · {statuses[h.status]}</p>)}</details>
              <div className="commit-modal-actions">
                <button disabled={busy} onClick={()=>setRemove(task)}>{t("删除")}</button>
                <button onClick={()=>setDraft(task)}>{t("编辑")}</button>
                <button disabled={busy} onClick={()=>request("toggle",task.id)}>{task.enabled?t("暂停"):t("恢复")}</button>
                <button disabled={!entry||busy} onClick={()=>request("run",task.id)}>{t("立即运行")}</button>
              </div>
            </section>;
          })}
          {!tasks.length && !busy && <p className="muted">{t("还没有自动化任务")}</p>}
          <div className="commit-modal-actions">
            <button disabled={busy} onClick={()=>request("list")}>{t("刷新")}</button>
            <button className="hi" disabled={!entries.length} onClick={()=>setDraft({name:"",prompt:"",sessionId:entries.find(x=>x.id===state.activeId)?.id??entries[0].id,frequency:"daily",time:"09:00",day:1})}>
              {entries.length?t("新建任务"):t("请先创建项目会话")}
            </button>
          </div>
        </>}
        {remove && <ConfirmDialog title={t("删除任务")} body={remove.name} onCancel={()=>setRemove(undefined)} onConfirm={()=>request("delete",remove.id)}/>}
      </div>
    </div>,document.body)}
  </>;
}
