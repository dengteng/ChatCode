import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { MousePointer2, X } from "lucide-react";
import { createPortal } from "react-dom";
import { remoteCall } from "../lib/remote";

import picker from "../lib/preview-picker.js?raw";

export const pickerScript = "<script>" + picker.replace(/<\/script/gi,"<\\/script") + "</script>";

export function PageNotes({frame,source,sid,live}: {
  frame?:RefObject<HTMLIFrameElement>; source:string; sid:string;
  live?: { messages:EventTarget; enable:(on:boolean)=>void };
}) {
  const {t}=useTranslation();
  const [picking,pick]=useState(false);
  const [element,select]=useState("");
  const [text,write]=useState("");
  const [notes,setNotes]=useState<string[]>([]);
  const [status,report]=useState("");
  const [sending,setSending]=useState(false);
  function reset(on:boolean) {
    select(""); write(""); pick(on);
    live?.enable(on);
    frame?.current?.contentWindow?.postMessage({ccPick:on},"*");
  }
  useEffect(()=>{
    if (live) {
      const receive = (e:Event) => {
        const msg = (e as CustomEvent<string>).detail;
        if (msg === "ready") live.enable(picking);
        if (msg === "cancel" && !element) reset(false);
        if (picking && !element && msg.startsWith("pick:")) select(msg.slice(5,1305));
      };
      live.messages.addEventListener("page", receive);
      return () => live.messages.removeEventListener("page", receive);
    }
    const iframe=frame?.current;
    const load=()=>iframe?.contentWindow?.postMessage({ccPick:picking},"*");
    const receive=(e:MessageEvent)=>{
      if (!iframe || e.source !== iframe.contentWindow || !picking) return;
      if (e.data?.ccCancel && !element) reset(false);
      if (!element && typeof e.data?.ccElement==="string")
        select(e.data.ccElement.slice(0,700));
    };
    iframe?.addEventListener("load",load);
    window.addEventListener("message",receive);
    return ()=>{ iframe?.removeEventListener("load",load);window.removeEventListener("message",receive); };
  },[frame,live,picking,element]);
  function transfer() {
    if (sending) return;
    setSending(true);
    const channel=new BroadcastChannel("cc-page-"+sid);
    const id=crypto.randomUUID();
    const timer=setTimeout(()=>{setSending(false);report(t("请切回原会话后重试"));channel.close();},1800);
    channel.onmessage=e=>{
      if(e.data?.ack!==id) return;
      clearTimeout(timer);channel.close();setSending(false);report(t("已添加到输入框"));setNotes([]);reset(false);
    };
    channel.postMessage({id,text:(live ? "" : source+"\n")+notes.map((n,i)=>(i+1)+". "+n).join("\n")});
  }
  return <div className="page-notes">
    <div className="notes-row">
      <button className="ghost" aria-pressed={picking} onClick={()=>{report("");reset(!picking);}}><MousePointer2 size={14}/>{picking?t("退出点选"):t("点选修改")}</button>
      {picking&&!element&&<span className="muted">{t("点击预览中的元素，添加修改意见")}</span>}
      {status}
      {notes.length>0 && <button className="ghost" disabled={sending||!!element} onClick={transfer}>{t("加入输入框")} ({notes.length})</button>}
    </div>
    {element&&<form onSubmit={e=>{e.preventDefault();if(text.trim()){setNotes([...notes,element+"\n"+text.trim()]);reset(true);}}}>
      <div className="notes-hint" title={element}>{element.split("\n").at(-1)}</div>
      <div className="notes-row"><input autoFocus className="task-field" placeholder={t("希望怎么改？")} value={text} onChange={e=>write(e.target.value)}/>
        <button className="ghost" type="button" onClick={()=>reset(true)}>{t("取消")}</button>
        <button className="ghost" disabled={!text.trim()}>{t("添加")}</button></div>
    </form>}
    {notes.map((n,i)=><div key={i} className="notes-row"><span className="notes-hint" title={n}>{i+1}. {n.split("\n").at(-1)}</span>
      <button className="ghost" title={t("删除")} onClick={()=>setNotes(notes.filter((_,j)=>i!==j))}><X size={12}/></button></div>)}
  </div>;
}

export function LocalPreview({url,sid,close}:{url:string;sid:string;close:()=>void}) {
  const {t}=useTranslation();
  const frame=useRef<HTMLIFrameElement>(null);
  const [html,setHtml]=useState("");
  const [error,setError]=useState("");
  const [version,reload]=useState(0);
  useEffect(()=>{
    let live=true;
    setError("");
    remoteCall<{html:string}>({type:"design_snapshot",url}).then(r=>{if(live)setHtml(r.html+pickerScript);},
      e=>{if(live)setError(String(e));});
    return ()=>{live=false;};
  },[url,version]);
  return createPortal(<div className="commit-modal-overlay">
    <div className="local-preview">
      <div className="notes-row"><b className="notes-hint">{t("页面快照")} · {url}</b>
        <button className="ghost" onClick={()=>reload(v=>v+1)}>{t("刷新")}</button>
        <button className="ghost" onClick={close} aria-label={t("关闭")}><X size={16}/></button></div>
      {error || (!html && t("加载中…"))}
      {html && <><PageNotes source={url} frame={frame} sid={sid}/>
        <iframe ref={frame} className="feditor-preview-frame" title={url} sandbox="allow-scripts" srcDoc={html}/></>}
    </div>
  </div>,document.body);
}
