import { savedTheme } from "../types";
import { PageNotes, pickerScript } from "./PageNotes";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { rawHtml, ext, dataUrl, isImg, localRef, mdImageRefs, useMdImgComponents, IMG_RE } from "../lib/mdhtml";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView } from "@codemirror/view";
import type { EditorView as EV } from "@codemirror/view";
import { oneDark } from "@codemirror/theme-one-dark";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { css as cssLang } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { json } from "@codemirror/lang-json";
import { javascript } from "@codemirror/lang-javascript";
import { useTranslation } from "react-i18next";
import { remoteCall } from "../lib/remote";

// app 内可编辑的文本类型;md 额外支持实时渲染预览。CodeMirror 6 对无对应语言包的类型也能纯文本编辑,
// 所以这里放开到常见代码/文本文件,统一走同一套编辑体验。
const EDITABLE = new Set(["html", "css", "py", "json", "md", "js", "jsx", "ts", "tsx", "txt", "yml", "yaml", "toml", "sh"]);

// html 预览:同目录的样式表 / 脚本 / 图片全部读盘内联(见下面 htmlDoc 处的原因)。
// 三条正则各管一类;script 连闭合标签一起吃掉,否则替换完会剩个孤零零的 </script>。
const LINK_RE = /<link\b[^>]*>/gi;
const SCRIPT_RE = /<script\b[^>]*\bsrc\s*=\s*["'][^"']+["'][^>]*>\s*<\/script>/gi;
export const isEditable = (name: string) => EDITABLE.has(ext(name));

// ---------- 点击源码 → 预览定位 ----------
// 思路两边一致:渲染时把「这块内容来自源码第几行」写成属性,点击时取光标行号,
// 找最后一个行号 ≤ 光标的元素(嵌套时天然落到最深那层)滚过去并闪一下。

/** 给 html 每个开标签写上源码行号。script/style 的**内容**跳过 —— 里面的 `<div>` 是字符串,不是标签。 */
function tagLines(src: string): string {
  const starts: number[] = [];   // 每行起点偏移,二分反查行号(逐次 slice+split 是 O(n²),大文件会卡)
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  const lineAt = (off: number) => {
    let lo = 0, hi = starts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (starts[m] <= off) lo = m + 1; else hi = m; }
    return lo + 1;
  };
  const skip: [number, number][] = [];
  for (const m of src.matchAll(/<(script|style)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    skip.push([m.index! + m[0].indexOf(">") + 1, m.index! + m[0].length]);   // 只跳内容,开标签本身还要打行号
  }
  for (const m of src.matchAll(/<!--[\s\S]*?-->/g)) skip.push([m.index!, m.index! + m[0].length]);
  // 属性值里可能有 `>`,所以属性段要按「引号成对」吃,不能简单 [^>]*
  return src.replace(/<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g, (tag, name: string, attrs: string, off: number) => {
    if (skip.some(([s, e]) => off >= s && off < e)) return tag;
    if (/^(br|meta|base|title|html|head)$/i.test(name)) return tag;   // 不可见 / 滚不过去的,不占位
    const self = attrs.endsWith("/");   // <img … /> 的斜杠必须留在最后,不然属性名会粘上它
    return `<${name}${self ? attrs.slice(0, -1).trimEnd() : attrs} data-cc-line="${lineAt(off)}"${self ? " /" : ""}>`;
  });
}

/** 注进 iframe 的定位脚本。父页面 postMessage 行号过来 —— sandbox 无 allow-same-origin,
 *  iframe 处于不透明源,父页面碰不到它的 DOM,只能靠 postMessage 让它自己滚。
 *  y = 上一份预览的滚动位置:每次改源码 srcDoc 都换新、iframe 整页重载,不恢复就跳回顶部。
 *  DOMContentLoaded 先滚一次少闪一下,load 后(样式/图片到齐、页面撑满)再滚一次才准;
 *  load 之前不回报 —— 页面没撑满时 scrollTo 被夹小,会把父页面记的位置冲掉。
 *  ponytail: 只认 window 滚动,页面自己用 body/容器 overflow 滚的那类不管。 */
const scrollRuntime = (y: number) => `<script>
(function () {
  var y = ${y}, t;
  function restore() { if (y) scrollTo(0, y); }
  document.addEventListener("DOMContentLoaded", restore);
  addEventListener("load", function () {
    restore();
    addEventListener("scroll", function () {
      clearTimeout(t);
      t = setTimeout(function () { parent.postMessage({ ccScroll: scrollY }, "*"); }, 100);
    }, { passive: true });
  });
})();
addEventListener("message", function (e) {
  var line = e.data && e.data.ccLine; if (!line) return;
  var hit = null;
  document.querySelectorAll("[data-cc-line]").forEach(function (el) {
    if (+el.getAttribute("data-cc-line") <= line) hit = el;
  });
  if (!hit) return;
  hit.scrollIntoView({ block: "center", behavior: "smooth" });
  var old = hit.style.outline, off = hit.style.outlineOffset;
  hit.style.outline = "2px solid #4a9eff"; hit.style.outlineOffset = "2px";
  setTimeout(function () { hit.style.outline = old; hit.style.outlineOffset = off; }, 900);
});
</script>`;

/** 注进 iframe 的"可选中"兜底。iframe 是独立文档,宿主的 user-select 管不到它,默认本就能选;
 *  但被预览的页面自己常写 user-select:none(落地页防复制很常见),预览里就一个字都划不动。
 *  这里是看稿/抄文案的地方,不是真站点,一律放开。只放开"选":sandbox 下页面本就改不了源文件。 */
const SELECTABLE_STYLE = `<style>*{-webkit-user-select:text!important;user-select:text!important}</style>`;

/** md:把 remark 的行号透到 DOM 上。react-markdown 原样透传 data-*,不用逐个组件包一层。 */
const rehypeLine = () => (tree: any) => {
  const walk = (n: any) => {
    if (n.type === "element" && n.position) (n.properties ||= {})["data-cc-line"] = n.position.start.line;
    n.children?.forEach(walk);
  };
  walk(tree);
};

// 文件扩展名 → CodeMirror 语言扩展(语法高亮、括号匹配、缩进感知)。查不到的类型走纯文本。
function langOf(name: string) {
  switch (ext(name)) {
    case "html": return html();
    case "css": return cssLang();
    case "py": return python();
    case "json": return json();
    case "md": return markdown();
    case "js": case "jsx": return javascript({ jsx: true });
    case "ts": return javascript({ typescript: true });
    case "tsx": return javascript({ typescript: true, jsx: true });
    default: return null;
  }
}

// 当前主题(浅/深)。独立弹出窗口里 data-theme 挂在 .app 上,主窗口挂在 <html> 上;
// 但弹窗首帧渲染时 .app 还没进 DOM(querySelector 拿不到)、其 <html> 又不带 data-theme,
// 会误判成浅色 —— 所以最后兜底到两个窗口共享的主题键(ChatCode-theme,默认深色)。
const detectDark = () => {
  const attr = document.querySelector(".app")?.getAttribute("data-theme")
    ?? document.documentElement.getAttribute("data-theme");
  if (attr) return attr === "dark";
  return savedTheme().base === "dark";
};

/** 分栏比例夹到合法区间。size = 分栏轴上的可用像素(横向取宽、纵向取高)。
 *  两条约束同时管两边:谁也不能窄于 SPLIT_MIN_PX,谁也不能吃掉 90% 以上 ——
 *  面板窄于 500px 时 50px 比 10% 还大,那就是 50px 说了算。
 *  面板窄到 100px 以下两条约束会打架(下限反超上限),这种时候退回五五开,别乱夹。 */
type ViewMode = "src" | "prev" | "split";
const SPLIT_MIN_PX = 50;
export const clampFrac = (f: number, size: number) => {
  const lo = Math.max(0.1, SPLIT_MIN_PX / size), hi = Math.min(0.9, 1 - SPLIT_MIN_PX / size);
  return lo > hi ? 0.5 : Math.min(hi, Math.max(lo, f));
};

// 文件编辑器:左编辑(CodeMirror 6 语法高亮 + 行号)右预览(md)/纯编辑(其他)。⌘S 保存,点"关闭"按钮退出。
// windowed = 它自己就是一个独立的原生窗口(见 popout.tsx):铺满窗口、不要遮罩、不用自己实现拖动(交给系统标题栏)。
export function FileEditor({ path, name, onClose, windowed, remote, origin }: { origin?:string; path: string; name: string; onClose: () => void; windowed?: boolean; remote?: { sid: string; host: string } }) {
  const { t } = useTranslation();
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState("");   // 上次保存内容,判断 dirty
  const [err, setErr] = useState("");
  const [status, setStatus] = useState(""); // "已保存"/"保存中…"
  const isMd = ext(name) === "md";
  const isHtml = ext(name) === "html" || ext(name) === "htm";
  // 这类文件有没有预览可看:md 渲染 / html iframe 实时预览。服务器文件没有本地同目录资源可内联,不开预览
  const canPreview = !remote && (isMd || isHtml);
  // 服务器文件:realPath = 解析出的绝对路径(~ 和相对路径展开);sum = 读到时的 cksum,保存时据此发现"别人改过";
  // backedUp = 本窗口已备份过 .cc-bak(只在第一次保存时备份原样);conflict = 保存撞上服务器端已变化,等用户选
  const [realPath, setRealPath] = useState(path);
  const sum = useRef("");
  const backedUp = useRef(false);
  const [conflict, setConflict] = useState(false);
  // 查看模式:只看源码 / 只看预览 / 对比查看。记进 localStorage(同 vert),每开一个文件再切一次很烦。
  // 默认对比;旧版预览开关存过 "0"(关预览)的,迁成只看源码。
  const [viewMode, setViewModeState] = useState<ViewMode>(() => {
    const m = localStorage.getItem("ChatCode-feditor-mode");
    if (m === "src" || m === "prev" || m === "split") return m;
    return localStorage.getItem("ChatCode-feditor-preview") === "0" ? "src" : "split";
  });
  const setViewMode = (m: ViewMode) => { localStorage.setItem("ChatCode-feditor-mode", m); setViewModeState(m); };
  const preview = canPreview && viewMode !== "src";        // 预览栏在不在(资源读盘/预览渲染看它)
  const srcOnlyHidden = canPreview && viewMode === "prev"; // 只看预览:源码栏藏起来(不卸载,保住撤销历史)
  const splitView = preview && !srcOnlyHidden;             // 两栏并排(拖动条/方向切换/同步滚动看它)
  const [dark, setDark] = useState(detectDark);
  // 主题实时切换时跟着换 CodeMirror 配色(data-theme 变化用 MutationObserver 监听)
  useEffect(() => {
    setDark(detectDark()); // 挂载后 .app 已进 DOM,纠正首帧可能的误判
    const targets = [document.documentElement, document.querySelector(".app")].filter(Boolean) as Element[];
    const ob = new MutationObserver(() => setDark(detectDark()));
    targets.forEach((t) => ob.observe(t, { attributes: true, attributeFilter: ["data-theme"] }));
    return () => ob.disconnect();
  }, []);

  const lang = useMemo(() => langOf(name), [name]);
  // lineWrapping:软换行,和右侧预览的百分比同步滚动配合(源码不横向溢出,scrollTop 才有可比性)
  const extensions = useMemo(() => [EditorView.lineWrapping, ...(lang ? [lang] : [])], [lang]);

  // html 预览:iframe srcDoc 直接渲染当前缓冲区(实时,不必先保存)。
  // 同目录的样式表 / 脚本 / 图片全部读盘,内联进文档。原先是注入 <base href=convertFileSrc(目录)>
  // 让 iframe 自己去取,那条路是死的,两处都不通:① tauri.conf.json 的 security 里没开 assetProtocol,
  // asset:// 根本不响应;② convertFileSrc 把整个绝对路径百分号编码成**单个** path segment,相对路径
  // 按 <base> 解析出来是 asset://localhost/style.css,目录整段被当最后一段替换掉了。
  // 脚本也必须内联,不只是为了交互:现在的站点常在 <head> 里给 <html> 打个 js-anim 之类的标记,
  // 让入场元素先 opacity:0,再由外部脚本滚动时点亮 —— 脚本取不到,正文就永远停在透明,
  // 表现是"预览只剩背景"。sandbox 仅 allow-scripts:脚本能跑,但处于独立源,碰不到宿主。
  const dir = useMemo(() => path.replace(/[^/\\]*$/, ""), [path]);
  // 预览防抖:停手 800ms 才刷;输入法拼写中(拼音字母还在文档里)不刷,上屏后再算。
  // 每次刷新都是 iframe 整页重载(图片 base64 内联、页面自带 WebGL/视频),原先的 useDeferredValue
  // 只降优先级不合并,打中文每个拼音字母都重载一遍:输入卡、预览抖,还会闪出半截拼音。
  const [previewText, setPreviewText] = useState<string | null>(null);
  useEffect(() => {
    if (text === null || previewText === null) { setPreviewText(text); return; } // 刚打开:立刻出
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => { if (cmViewRef.current?.composing) timer = setTimeout(tick, 200); else setPreviewText(text); };
    timer = setTimeout(tick, 800);
    return () => clearTimeout(timer);
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
  const refs = useMemo(() => {
    // 关了预览就别扫了:下面那个 effect 会照着 refs 挨个读盘,内联上兆 base64 全是白干
    if (!preview || !previewText) return [] as string[];
    // md 只要图片:相对路径在 webview 里解析到 app 自己的 base,不内联就是一排破图。
    if (isMd) return mdImageRefs(previewText);
    if (!isHtml) return [] as string[];
    const out = [
      ...(previewText.match(LINK_RE) || []).filter((t) => /rel\s*=\s*["']?stylesheet/i.test(t)).map((t) => localRef(t, "href")),
      ...(previewText.match(SCRIPT_RE) || []).map((t) => localRef(t, "src")),
      ...(previewText.match(IMG_RE) || []).map((t) => localRef(t, "src")),
    ];
    return [...new Set(out.filter(Boolean) as string[])];
  }, [preview, isHtml, isMd, previewText]);
  const [assets, setAssets] = useState<Record<string, string>>({});
  // 依赖用 join 出来的字符串而不是 refs 本身:数组每次正文变化都是新引用,直接当依赖会变成每敲一键读一次盘。
  const refKey = refs.join("|");
  useEffect(() => {
    let alive = true;
    for (const r of refs) {
      invoke<string>(isImg(r) ? "read_file_b64" : "read_file", { path: dir + r })
        .then((c) => alive && setAssets((a) => (a[r] === c ? a : { ...a, [r]: c })))
        .catch(() => {}); // 资源缺失不算错:预览退化成没样式/没图,别弹错误条挡住编辑
    }
    return () => { alive = false; };
  }, [refKey, dir]);

  // html 预览最近一次的滚动位置(iframe 自己回报,见 scrollRuntime)。用 ref 不用 state:
  // 滚一下就重建 srcDoc 会整页重载。htmlDoc 重建时(改了源码)顺手读最新值带进新文档。
  const htmlScroll = useRef(0);
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source === frameRef.current?.contentWindow && typeof e.data?.ccScroll === "number") htmlScroll.current = e.data.ccScroll;
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, []);

  const htmlDoc = useMemo(() => {
    if (!preview || !isHtml || previewText === null) return "";
    const got = (tag: string, attr: "href" | "src") => {
      const r = localRef(tag, attr);
      return r && assets[r] !== undefined ? { r, data: assets[r] } : null;
    };
    // 行号必须先注入:后面几步会把外链换成内联内容,文本长度一变,偏移就对不上源码了
    return tagLines(previewText)
      .replace(LINK_RE, (tag) => {
        if (!/rel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
        const hit = got(tag, "href");
        return hit ? `<style>\n${hit.data}\n</style>` : tag;
      })
      // 内联脚本里出现字符串 "</script>" 会提前闭合整个标签,转义掉
      .replace(SCRIPT_RE, (tag) => {
        const hit = got(tag, "src");
        if (!hit) return tag;
        // 原属性留着,尤其 type="module" —— module 天生 defer,丢掉它内联成经典脚本,
        // <head> 里的入口就会在 <body> 之前跑,React 拿不到 #root,预览照样一片白。
        // src / crossorigin 是取远端才用的,内联后必须摘掉。
        const open = tag.match(/<script\b[^>]*>/i)![0]
          .replace(/\s+\bsrc\s*=\s*["'][^"']*["']/i, "")
          .replace(/\s+\bcrossorigin(\s*=\s*["'][^"']*["'])?/i, "");
        return `${open}\n${hit.data.replace(/<\/script/gi, "<\\/script")}\n</script>`;
      })
      .replace(IMG_RE, (tag) => {
        const hit = got(tag, "src");
        if (!hit) return tag;
        return tag.replace(/(\bsrc\s*=\s*["'])[^"']*(["'])/i, `$1${dataUrl(hit.r, hit.data)}$2`);
      }) + scrollRuntime(htmlScroll.current) + SELECTABLE_STYLE + (origin ? pickerScript : "");
  }, [preview, isHtml, previewText, assets]);

  // md 预览里的图片:相对路径换成读回来的 base64。html 那边是改字符串(见 htmlDoc),md 走的是
  // 组件树,只能在组件那层换 —— 上面的 refs/assets 已经把图读好了,复用现成的。
  const mdComponents = useMdImgComponents(assets);

  // 预览分栏方向。窄窗口写代码时左右挤,宽屏读长文时上下挤 —— 交给用户自己按内容切。
  // 记进 localStorage:同一个人的习惯基本不变,每开一个文件都要重切一次很烦。
  const [vert, setVert] = useState(() => localStorage.getItem("ChatCode-feditor-vert") === "1");
  const toggleLayout = () => setVert((v) => {
    localStorage.setItem("ChatCode-feditor-vert", v ? "0" : "1");
    return !v;
  });

  // 分栏比例(源码区占的份额)。和 vert 一样记进 localStorage —— 每开一个文件都要重拖一次太烦。
  const [split, setSplit] = useState(() => clampFrac(Number(localStorage.getItem("ChatCode-feditor-split")) || 0.5, Infinity));
  useEffect(() => { localStorage.setItem("ChatCode-feditor-split", String(split)); }, [split]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const startSplit = (e: React.MouseEvent) => {
    e.preventDefault();
    const el = bodyRef.current;
    if (!el) return;
    document.body.style.cursor = vert ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
    // html 预览是 iframe:鼠标划过去时 mousemove 归它自己的文档,外面收不到,拖动断在半路。
    // 拖的这一小会儿让它不收指针事件就行。
    document.body.classList.add("feditor-dragging");
    const move = (ev: MouseEvent) => {
      const r = el.getBoundingClientRect();
      const size = vert ? r.height : r.width;
      setSplit(clampFrac((vert ? ev.clientY - r.top : ev.clientX - r.left) / size, size));
    };
    const up = () => {
      document.body.style.cursor = ""; document.body.style.userSelect = "";
      document.body.classList.remove("feditor-dragging");
      window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };
  // 浮窗拖角缩放会改可用宽高,存着的比例可能把某一边压到 50px 以下 —— 跟着回夹一次
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !splitView) return;
    const ro = new ResizeObserver(() => setSplit((f) => clampFrac(f, vert ? el.clientHeight : el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [splitView, vert]);

  // 浮窗位置(初始居中);宽高交给 CSS resize 拖角缩放,不受控免打架
  const [pos, setPos] = useState(() => ({ x: Math.max(20, (window.innerWidth - 1100) / 2), y: Math.max(20, (window.innerHeight - 760) / 2) }));
  const onDragHead = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest("button")) return; // 点按钮不拖
    const sx = e.clientX, sy = e.clientY, ox = pos.x, oy = pos.y;
    const move = (ev: MouseEvent) => setPos({ x: Math.max(0, ox + ev.clientX - sx), y: Math.max(0, oy + ev.clientY - sy) });
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  };

  const load = (alive = () => true) =>
    (remote
      ? remoteCall<{ path: string; sum: string; content: string }>({ type: "ssh_file_read", sessionId: remote.sid, path }).then((r) => { if (alive()) { setRealPath(r.path); sum.current = r.sum; } return r.content; })
      : invoke<string>("read_file", { path }))
      .then((c) => { if (alive()) { setText(c); setSaved(c); setErr(""); setConflict(false); } })
      .catch((e) => alive() && setErr(String(e?.message ?? e)));
  useEffect(() => {
    let alive = true;
    load(() => alive);
    return () => { alive = false; };
  }, [path]);

  const dirty = text !== null && text !== saved;
  // save 要读到最新的 text/dirty,但 CodeMirror 的 ⌘S 快捷键扩展只在挂载时绑定一次 —— 用 ref 转发最新闭包
  const saveRef = useRef<() => void>(() => {});
  const save = async (force = false) => {
    if (text === null || !dirty) return;
    setStatus(t("保存中…"));
    try {
      if (remote) {
        const r = await remoteCall<{ sum: string }>({ type: "ssh_file_write", sessionId: remote.sid, path: realPath, content: text, expect: sum.current, backup: !backedUp.current, force });
        sum.current = r.sum; backedUp.current = true;
      } else await invoke("write_file", { path, content: text });
      setSaved(text); setStatus(remote ? t("已保存，原文件备份为 {{name}}", { name: realPath.split("/").pop() + ".cc-bak" }) : t("已保存")); setErr(""); setConflict(false);
      window.setTimeout(() => setStatus(""), remote ? 4000 : 1600);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg === "CHANGED") setConflict(true); else setErr(msg);
      setStatus("");
    }
  };
  saveRef.current = save;

  const onKey = (e: React.KeyboardEvent) => {
    // 只保留 ⌘S 保存。不再用 Esc 关闭:编辑代码时很容易误点 Esc 把整个弹窗关掉、丢失现场。
    // 关闭统一走右上角"关闭"按钮。
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveRef.current(); }
  };

  // 左右同步滚动(仅 md 双栏):按**源码行号**对齐,不按滚动进度百分比。
  // 百分比对齐早先够用,遇到表格/长代码块/图片就散架 —— 这类内容"源码几行、渲染几屏",
  // 两栏的总高比例完全不同,进度 50% 落到的根本不是同一段话(一份满是大表格的 README 能差出十几屏)。
  // 现在复用预览里本来就有的 data-cc-line 锚点(rehypeLine 给每个元素打的,原是给点击跳转用的):
  // 「行号 → 预览内偏移」建成对照表,两边都在这张表上线性插值,来回都走同一条映射,不会漂。
  const cmViewRef = useRef<EV | null>(null); // CodeMirror 实例,onCreateEditor 里拿到(滚动容器是它的 scrollDOM)
  const prevRef = useRef<HTMLDivElement>(null);
  // 谁在被滚:同步会给对面派发 scroll 事件,对面若也去同步回来,两边就会互相推着抖。
  // 以鼠标所在的那一栏为准 —— 滚轮事件本来就只发给指针底下的元素。
  const driver = useRef<"src" | "prev" | null>(null);
  // 对照表缓存。一次滚动要查一遍,每次都 querySelectorAll + 逐个量 rect 会掉帧。
  // 失效判据取 scrollHeight:改字、拖分栏、图片加载完都会让它变 —— 比挨个监听那些事件省事,也不会漏。
  const anchorsRef = useRef<{ h: number; pts: { line: number; top: number }[] } | null>(null);
  const anchors = (lastLine: number) => {
    const root = prevRef.current;
    if (!root) return [];
    if (anchorsRef.current?.h === root.scrollHeight) return anchorsRef.current.pts;
    const zero = root.getBoundingClientRect().top - root.scrollTop; // 内容坐标系的原点
    const pts = [{ line: 1, top: 0 }];
    root.querySelectorAll<HTMLElement>("[data-cc-line]").forEach((el) => {
      const line = +el.getAttribute("data-cc-line")!;
      const top = el.getBoundingClientRect().top - zero;
      // 只收行号和位置双双递增的点:嵌套元素(表格的 td、段落里的 code)会和父元素同起点甚至插队,
      // 混进来会让插值忽上忽下。父元素先到,子元素自然被这条判断挡掉。
      const last = pts[pts.length - 1];
      if (line > last.line && top > last.top) pts.push({ line, top });
    });
    pts.push({ line: lastLine + 1, top: root.scrollHeight }); // 末尾虚拟点:文末对文档底
    anchorsRef.current = { h: root.scrollHeight, pts };
    return pts;
  };
  // 对照表上的线性插值。from="line" 时按行号查偏移,from="top" 时反过来。
  const interp = (pts: { line: number; top: number }[], from: "line" | "top", v: number) => {
    const to = from === "line" ? "top" : "line";
    let i = 1;
    while (i < pts.length - 1 && pts[i][from] <= v) i++;
    const p = pts[i - 1], q = pts[i];
    const span = q[from] - p[from];
    const r = span > 0 ? Math.max(0, Math.min(1, (v - p[from]) / span)) : 0;
    return p[to] + r * (q[to] - p[to]);
  };
  // 编辑区顶边那一行(带小数:行只露出一半时算 .5,不然滚动会一格一格地跳)。
  // 用 CodeMirror 的高度模型而不是 scrollTop 比例 —— 软换行下一个源码行可能占好几行显示高度。
  const srcTopLine = (view: EV) => {
    const h = view.scrollDOM.getBoundingClientRect().top - view.documentTop; // 视口顶边在文档坐标系里的高度
    const b = view.lineBlockAtHeight(h);
    return view.state.doc.lineAt(b.from).number + (b.height > 0 ? Math.max(0, Math.min(1, (h - b.top) / b.height)) : 0);
  };
  // 反过来:把某一行(带小数)顶到编辑区顶边
  const scrollSrcToLine = (view: EV, line: number) => {
    const doc = view.state.doc;
    const n = Math.max(1, Math.min(doc.lines, Math.floor(line)));
    const b = view.lineBlockAt(doc.line(n).from);
    const h = b.top + (line - n) * b.height;
    view.scrollDOM.scrollTop += view.documentTop + h - view.scrollDOM.getBoundingClientRect().top;
  };
  const align = (side: "src" | "prev") => {
    if (!isMd || driver.current !== side) return;
    const view = cmViewRef.current, root = prevRef.current;
    if (!view || !root) return;
    const prevMax = root.scrollHeight - root.clientHeight;
    const srcMax = view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight;
    if (prevMax <= 0 || srcMax <= 0) return; // 有一边没得滚,别把它顶到 0
    const pts = anchors(view.state.doc.lines);
    if (side === "src") root.scrollTop = Math.max(0, Math.min(prevMax, interp(pts, "line", srcTopLine(view))));
    else scrollSrcToLine(view, interp(pts, "top", root.scrollTop));
  };
  // CodeMirror 的滚动发生在内部 .cm-scroller 上(scroll 事件不冒泡),React 的 onScroll 挂外层拿不到,
  // 所以挂载时直接给 scrollDOM 绑原生监听。
  // 点击源码某行 → 预览滚到那块内容。html 隔着不透明源,只能 postMessage 让 iframe 自己滚;
  // md 就在本文档里,直接算容器内偏移(不用 scrollIntoView —— 它会连带把外面的浮窗一起滚跑)。
  const frameRef = useRef<HTMLIFrameElement>(null);
  const jumpTo = (line: number) => {
    if (isHtml) { frameRef.current?.contentWindow?.postMessage({ ccLine: line }, "*"); return; }
    const root = prevRef.current;
    if (!isMd || !root) return;
    let hit: HTMLElement | null = null;
    root.querySelectorAll<HTMLElement>("[data-cc-line]").forEach((el) => {
      if (+el.getAttribute("data-cc-line")! <= line) hit = el;   // 文档序递增,最后一个命中的就是最深那层
    });
    if (!hit) return;
    const el = hit as HTMLElement;
    root.scrollTo({
      top: root.scrollTop + el.getBoundingClientRect().top - root.getBoundingClientRect().top - root.clientHeight / 3,
      behavior: "smooth",
    });
    el.style.outline = "2px solid var(--accent)"; el.style.outlineOffset = "2px";
    window.setTimeout(() => { el.style.outline = ""; el.style.outlineOffset = ""; }, 900);
  };
  // onCreate 只在挂载时跑一次,里面的闭包会锁住首帧的 jumpTo —— 用 ref 转发最新那个(和 saveRef 同一套)
  const jumpRef = useRef(jumpTo);
  jumpRef.current = jumpTo;

  const onCreate = (view: EV) => {
    cmViewRef.current = view;
    view.scrollDOM.addEventListener("scroll", () => align("src"));
    view.scrollDOM.addEventListener("mouseenter", () => (driver.current = "src"));
    // 打字把光标顶出可视区时浏览器会自己滚,那时鼠标可能正停在右栏 —— 键入也算"在滚左栏"
    view.dom.addEventListener("keydown", () => (driver.current = "src"), true);
    // 行号按鼠标坐标现算,不读 view.state.selection —— 简单点击时 CodeMirror 让浏览器原生落光标,
    // 再靠 selectionchange 异步读回,而那个事件排在 mouseup 之后:读 selection 会拿到上一次的位置,
    // 表现成"预览慢一拍,要再点一下才跟上"。precise=false 让行尾空白/边距也夹到最近位置,不会是 null。
    // 派 driver=src 是必须的:定位引起的预览滚动会触发对面的 align,不占住方向就会被它反推回来。
    view.dom.addEventListener("mouseup", (e) => {
      driver.current = "src";
      jumpRef.current(view.state.doc.lineAt(view.posAtCoords({ x: e.clientX, y: e.clientY }, false)).number);
    });
  };

  const panel = (
      <div className={`feditor ${windowed ? "windowed" : ""} ${remote ? "remote" : ""}`} style={windowed ? undefined : { left: pos.x, top: pos.y }} onKeyDown={onKey}>
        <div className="feditor-head" onMouseDown={windowed ? undefined : onDragHead}>
          {remote && <span className="feditor-badge">{t("服务器")}</span>}
          <span className="feditor-name">{name}{dirty ? " ●" : ""}</span>
          <span className="feditor-path" title={remote ? `${remote.host}:${realPath}` : path}>{remote ? `${remote.host}:${realPath}` : path}</span>
          <div className="feditor-actions">
            {status && <span className="muted">{status}</span>}
            {/* 查看模式:只在有预览可看的类型上出现(md/html) */}
            {canPreview && (
              <select className="perm-picker feditor-mode" value={viewMode}
                onMouseDown={(e) => e.stopPropagation()}
                onChange={(e) => setViewMode(e.target.value as ViewMode)}>
                <option value="src">{t("只看源码")}</option>
                <option value="prev">{t("只看预览")}</option>
                <option value="split">{t("对比查看")}</option>
              </select>
            )}
            {splitView && (
              <button className="ghost feditor-layout" title={vert ? t("切换为左右并列") : t("切换为上下并列")}
                onMouseDown={(e) => { if (e.button !== 0) return; e.preventDefault(); e.stopPropagation(); toggleLayout(); }}>
                <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4">
                  {vert
                    ? <><rect x="1" y="1" width="5" height="12" rx="1" /><rect x="8" y="1" width="5" height="12" rx="1" /></>
                    : <><rect x="1" y="1" width="12" height="5" rx="1" /><rect x="1" y="8" width="12" height="5" rx="1" /></>}
                </svg>
              </button>
            )}
            {/* onMouseDown 而非 onClick:按下先让 CodeMirror blur,状态行("已保存")随之增删把按钮挤走,
                click(mouseup)落在移位后的位置就丢了 → 要点两次。stopPropagation 是别把按下当成拖窗。 */}
            <button className="hi" disabled={!dirty} onMouseDown={(e) => { if (e.button !== 0) return; e.preventDefault(); e.stopPropagation(); save(); }}>{t("保存")}</button>
            <button className="ghost" onMouseDown={(e) => { if (e.button !== 0) return; e.preventDefault(); e.stopPropagation(); onClose(); }}>{t("关闭")}</button>
          </div>
        </div>
        {preview && isHtml && origin && text!==null && <PageNotes source={path} frame={frameRef} sid={origin}/>}
        {err && <div className="feditor-err">{err}</div>}
        {conflict && <div className="feditor-err">{t("你打开之后，服务器上的这个文件被改过了。")}
          <button className="hi" onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); save(true); } }}>{t("覆盖保存")}</button>
          <button className="ghost" onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); load(); } }}>{t("放弃我的修改，重新加载")}</button>
        </div>}
        {text === null && !err ? (
          <div className="feditor-body"><div className="muted" style={{ padding: 16 }}>{t("加载中…")}</div></div>
        ) : text !== null && (
          <div ref={bodyRef} className={`feditor-body ${splitView ? "split" : ""} ${splitView && vert ? "vert" : ""}`}>
            <div className="feditor-input-wrap" style={srcOnlyHidden ? { display: "none" } : splitView ? { flex: `0 0 ${split * 100}%` } : undefined}>
              <CodeMirror
                value={text}
                onChange={setText}
                onCreateEditor={onCreate}
                extensions={extensions}
                theme={dark ? oneDark : "light"}
                height="100%"
                autoFocus
                basicSetup={{ highlightActiveLine: true, foldGutter: true }}
                className="feditor-cm"
              />
            </div>
            {splitView && <div className="feditor-split-bar" onMouseDown={startSplit} title={t("拖动调节两栏比例")} />}
            {preview && isMd && (
              <div className="feditor-preview md" ref={prevRef}
                onMouseEnter={() => (driver.current = "prev")} onScroll={() => align("prev")}>
                {/* rawHtml = rehypeRaw + rehypeSanitize,见 lib/mdhtml(为什么必须成对)。
                    rehypeLine 只能排在它**后面**:sanitize 的白名单不认 data-*,放前面 data-cc-line 会被
                    当场剥掉,点源码跳转的定位就没了。 */}
                <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[...rawHtml, rehypeLine]}
                  components={mdComponents}>{text}</Markdown>
              </div>
            )}
            {preview && isHtml && <iframe ref={frameRef} className="feditor-preview-frame" title={t("HTML 预览")} sandbox="allow-scripts allow-forms allow-popups" srcDoc={htmlDoc} />}
          </div>
        )}
      </div>
  );
  return windowed ? panel : createPortal(<div className="feditor-overlay">{panel}</div>, document.body);
}
