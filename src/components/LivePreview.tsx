import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { ArrowLeft, ArrowRight, RotateCw, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { PageNotes } from "./PageNotes";

function bounds(el: HTMLElement) {
  const {x, y, width, height} = el.getBoundingClientRect();
  return [x, y, width, height].map(n => Math.max(0, Math.round(n)));
}

// The actual website is a sibling native view below these controls. Only this
// trusted webview knows the conversation ID or can send notes to the composer.
export function LivePreview({url, sid}: {url:string; sid:string}) {
  const {t} = useTranslation();
  const viewport = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [route, setRoute] = useState(url.split(/[?#]/)[0]);
  const [phase, setPhase] = useState<"loading"|"ready"|"slow"|"failed">("loading");
  const [blocked, setBlocked] = useState(false);
  const action = useCallback((action:string, rect?:number[]) =>
    invoke("preview_action", {action, rect}).catch(() => setPhase("failed")), []);
  const live = useMemo(() => ({
    messages: new EventTarget(),
    enable: (on:boolean) => { void action(on ? "pick" : "browse"); },
  }), [action]);

  useEffect(() => {
    if (phase !== "loading") return;
    const timeout = setTimeout(() => setPhase("slow"), 10000);
    return () => clearTimeout(timeout);
  }, [phase, attempt]);

  useEffect(() => {
    const area = viewport.current!;
    let alive = true;
    const observer = new ResizeObserver(() => { void action("bounds", bounds(area)); });
    // Defer mounting past React StrictMode's initial setup/cleanup pair.
    const start = requestAnimationFrame(() => {
      const events = new Channel<string>(msg => {
        if (!alive) return;
        if (msg === "loading" || msg === "ready" || msg === "failed") {
          setPhase(msg);
          setBlocked(false);
        } else if (msg === "blocked") {
          setBlocked(true);
        } else if (msg.startsWith("route:")) {
          try {
            const current = new URL(msg.slice(6));
            if (current.origin === new URL(url).origin) setRoute(current.origin + current.pathname + current.hash.split("?")[0]);
          } catch { /* Ignore malformed route hints from the site. */ }
        }
        live.messages.dispatchEvent(new CustomEvent("page", {detail:msg}));
      });
      invoke("mount_preview", {url, rect:bounds(area), events}).then(() => {
        if (alive) observer.observe(area);
      }).catch(() => { if (alive) setPhase("failed"); });
    });
    return () => {
      alive = false;
      cancelAnimationFrame(start);
      observer.disconnect();
    };
  }, [action, live, url, attempt]);

  const retry = () => {
    setBlocked(false);
    setPhase("loading");
    setAttempt(n => n + 1);
  };
  return <div className="live-preview">
    <div className="live-nav">
      <button className="ghost" title={t("后退")} onClick={() => action("back")}><ArrowLeft size={16}/></button>
      <button className="ghost" title={t("前进")} onClick={() => action("forward")}><ArrowRight size={16}/></button>
      <button className="ghost" title={t("刷新")} onClick={() => {
        if (phase === "failed" || phase === "slow") retry();
        else { setPhase("loading"); action("reload"); }
      }}>{phase === "loading" ? <Loader2 className="ico-spin" size={15}/> : <RotateCw size={15}/>}</button>
      <span className="live-address" title={route}>{route}</span>
    </div>
    {blocked && <div className="live-notice">{t("仅预览当前站点，已阻止跨站跳转。")}
      <button className="ghost" onClick={()=>setBlocked(false)}>{t("关闭")}</button></div>}
    {(phase === "slow" || phase === "failed") && <div role="alert" className="live-notice">
      {t("页面未能加载，请检查本地开发服务。")}
      <button className="ghost" onClick={retry}>{t("重试")}</button>
    </div>}
    <PageNotes source={route} sid={sid} live={live}/>
    <div ref={viewport} className="live-viewport" />
  </div>;
}
