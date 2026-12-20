import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { snapdom } from "@zumer/snapdom";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { btnPress } from "../lib/utils";
import { rawHtml } from "../lib/mdhtml";
import { toast } from "./Toast";
import { copyText } from "./Chat";

export interface ShareItem { role: "user" | "agent"; name: string; time: string; text: string }

// ponytail: 卡片超过这个高度(约 12 屏)不出图,降级成 Markdown —— 图太大既糊又难传;嫌早/嫌晚改这个数
const MAX_CARD_H = 9000;

const blobB64 = (blob: Blob) => new Promise<string>((ok, no) => {
  const fr = new FileReader();
  fr.onload = () => ok(String(fr.result).split(",")[1] ?? "");
  fr.onerror = () => no(fr.error);
  fr.readAsDataURL(blob);
});

// 降级用的 Markdown:用户指令整段引用(>),agent 回复原样,靠标题行的发送者 + 引用块区分
function toMarkdown(title: string, items: ShareItem[]) {
  const body = items.map((m) => {
    const text = m.role === "user" ? m.text.split("\n").map((l) => `> ${l}`).join("\n") : m.text;
    return `### ${m.name} · ${m.time}\n\n${text}`;
  });
  return [`# ${title}`, ...body].join("\n\n---\n\n") + "\n";
}

const stamp = () => {
  const d = new Date(), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

// 分享图:把消息排成一张固定宽度、浅色的卡片(和 app 当前主题无关),snapdom 截成 PNG 放进弹窗,
// 可复制到剪贴板 / 存到本地。卡片在屏幕外渲染,弹窗里只显示截好的图 —— 所见即所得,复制保存的就是这张。
// 用户指令和 agent 回复靠不同底色 + 发送者标签区分。内容过长时改为分享 Markdown 文本。
export function ShareDialog({ title, items, onClose }: { title: string; items: ShareItem[]; onClose: () => void }) {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);
  const [img, setImg] = useState<{ url: string; b64: string } | null>(null);
  const [md, setMd] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    let url = "";
    (async () => {
      try {
        await document.fonts.ready;
        const el = cardRef.current!;
        const r = el.getBoundingClientRect();
        if (r.height > MAX_CARD_H) { setMd(toMarkdown(title, items)); return; }
        // WebKit canvas 面积上限约 1677 万像素,超了出白图;按比例压清晰度兜住
        const scale = Math.min(2, Math.sqrt(16e6 / (r.width * r.height)));
        const blob = await (await snapdom(el, { scale, backgroundColor: "#ffffff" })).toBlob({ format: "png" });
        const b64 = await blobB64(blob);
        url = URL.createObjectURL(blob);
        setImg({ url, b64 });
      } catch (e) { setErr(String(e)); }
    })();
    return () => { if (url) URL.revokeObjectURL(url); };
  }, []);
  const ready = !!(img || md);
  const copied = () => toast(t("已复制到剪贴板"), "success");
  const copyFail = (e: unknown) => toast(t("复制失败：{{error}}", { error: String(e) }), "error");
  const copy = () => {
    if (md) copyText(md).then((ok) => (ok ? copied() : copyFail("clipboard")));
    else if (img) invoke("copy_png", { b64: img.b64 }).then(copied, copyFail);
  };
  const save = async () => {
    if (!ready) return;
    const b64 = md ? await blobB64(new Blob([md], { type: "text/markdown" })) : img!.b64;
    invoke<string | null>("save_share", { b64, name: `ChatCode-${stamp()}.${md ? "md" : "png"}` })
      .then((path) => path && toast(t("已保存到 {{path}}", { path }), "success"), (e) => toast(t("保存失败：{{error}}", { error: String(e) }), "error"));
  };
  const today = new Date().toLocaleDateString();
  return createPortal(<>
    <div className="share-stage" aria-hidden>
      <div className="share-card" ref={cardRef}>
        <div className="share-head"><b>{title}</b><span>{today}</span></div>
        {items.map((m, i) => (
          <div key={i} className={`share-msg ${m.role}`}>
            <div className="share-who"><b>{m.name}</b><span>{m.time}</span></div>
            {m.role === "user" ? <div className="share-text">{m.text}</div>
              : <div className="share-md"><Markdown remarkPlugins={[remarkGfm]} rehypePlugins={rawHtml}>{m.text}</Markdown></div>}
          </div>
        ))}
        <div className="share-foot">ChatCode</div>
      </div>
    </div>
    <div className="wtdiff-shade">
      <div className="wtdiff-modal share-modal">
        <div className="wtdiff-head"><b title={md ? t("内容过长，已改为 Markdown 文本") : undefined}>{md ? t("分享 · Markdown") : t("分享")}</b><button className="ghost" title={t("关闭")} {...btnPress(onClose)}><X size={15} /></button></div>
        <div className="share-preview">
          {img ? <img src={img.url} alt="" /> : md ? <pre className="share-mdtext">{md}</pre> : <div className="muted">{err ? t("生成失败：{{error}}", { error: err }) : t("生成中…")}</div>}
        </div>
        <div className="share-actions">
          <button disabled={!ready} {...btnPress(copy)}>{t("复制")}</button>
          <button className="primary" disabled={!ready} {...btnPress(save)}>{t("保存")}</button>
          <button className="ghost" {...btnPress(onClose)}>{t("关闭")}</button>
        </div>
      </div>
    </div>
  </>, document.body);
}
