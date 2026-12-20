import { LivePreview } from "./components/LivePreview";
import { useEffect, useState } from "react";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { FileEditor } from "./components/FileEditor";
import { toast } from "./components/Toast";
import i18n from "./i18n";

// 大图 / 代码编辑器开成独立的原生窗口:可以拖到主窗口外面、和聊天并排看,不再被 app 框住。
// 窗口内容靠 URL hash 路由(index.html#/editor?…),入口在 main.tsx 分流,不加载聊天那一套。
let seq = 0;
const label = (kind: string) => `${kind}-${Date.now()}-${++seq}`;

// WebviewWindow 的构造错误不会抛,只派发 tauri://error —— 不监听就成了"点了没反应"。统一冒泡成 toast。
function watchWindow(w: WebviewWindow) {
  w.once("tauri://error", (e) => {
    console.error("popout window error", e);
    toast(i18n.t("打开窗口失败"), "error");
  });
  w.once("tauri://created", () => { w.setFocus().catch(() => {}); }); // 确保新窗口到前台,别开在主窗口后面
}

export function openLivePreview(url: string, sid: string) {
  let host: string;
  try { host = new URL(url).host; }
  catch { toast(i18n.t("打开窗口失败"), "error"); return; }
  const params = new URLSearchParams({url, sid});
  watchWindow(new WebviewWindow(label("preview"), {
    url: "index.html#/preview?" + params,
    title: i18n.t("实时预览") + " · " + host,
    width: 1100, height: 760, minWidth: 420, minHeight: 320,
    dragDropEnabled: false, focus: true, acceptFirstMouse: true,
  }));
}

// remote:服务器上的文件(经该会话的 SSH 连接读写),path 是服务器上的路径
export function openEditorWindow(path: string, name: string, remote?: { sid: string; host: string }) {
  const origin = document.querySelector<HTMLElement>(".timeline[data-sid]")?.dataset.sid || "";
  const r = remote ? `&sid=${encodeURIComponent(remote.sid)}&host=${encodeURIComponent(remote.host)}` : "";
  watchWindow(new WebviewWindow(label("editor"), {
    url: `index.html#/editor?path=${encodeURIComponent(path)}&name=${encodeURIComponent(name)}&origin=${encodeURIComponent(origin)}${r}`,
    title: remote ? `[${i18n.t("服务器")}] ${remote.host}:${path}` : name, width: 1100, height: 760, minWidth: 420, minHeight: 260, focus: true,
  }));
}

// 图片是 data: URL(几百 KB ~ 数 MB),塞不进窗口 URL —— 存起来按 key 传(同源,新窗口读得到)。
// 用 IndexedDB 而非 localStorage:自定义背景图本身就是 MB 级 dataURL 占着 localStorage,再往里写整张图会
// 撑爆 ~5MB 配额,setItem 抛 QuotaExceededError,开窗直接中断 —— 表现就是"点图片没反应"。IndexedDB 配额是
// 上百 MB 且同样同源共享,读取后即删,不留垃圾。
const DB_NAME = "cc-popout", STORE = "img";
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbPut(k: string, v: string) {
  const db = await idb();
  await new Promise((res, rej) => { const tx = db.transaction(STORE, "readwrite"); tx.objectStore(STORE).put(v, k); tx.oncomplete = () => res(null); tx.onerror = () => rej(tx.error); });
}
async function idbTake(k: string): Promise<string | null> {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, "readwrite"); const store = tx.objectStore(STORE); const g = store.get(k);
    g.onsuccess = () => { store.delete(k); res((g.result as string) ?? null); }; g.onerror = () => rej(g.error);
  });
}
export async function openImageWindow(src: string, title: string) {
  const key = `img-${Date.now()}-${++seq}`;
  try { await idbPut(key, src); }
  catch { toast(i18n.t("打开图片失败"), "error"); return; }
  watchWindow(new WebviewWindow(label("image"), {
    url: `index.html#/image?k=${encodeURIComponent(key)}`,
    title, width: 900, height: 700, focus: true,
  }));
}

// 独立窗口路由:#/editor?path=…&name=… / #/image?k=…;不匹配就是主窗口,照常渲染 App
export function popoutRoute(): { kind: "editor" | "image" | "preview"; params: URLSearchParams } | null {
  const m = window.location.hash.match(/^#\/(editor|image|preview)\?(.*)$/);
  return m ? { kind: m[1] as "editor" | "image" | "preview", params: new URLSearchParams(m[2]) } : null;
}

export function Popout({ kind, params }: { kind: "editor" | "image" | "preview"; params: URLSearchParams }) {
  // 主题跟主窗口走(同源共享 localStorage);独立窗口有原生标题栏,不留 overlay 的顶部内边距
  const theme = localStorage.getItem("ChatCode-theme") === "light" ? "light" : "dark";
  // 关窗前把焦点还给主窗口:否则 macOS 下主窗口失焦,回去点图片标签的第一下只会激活窗口、被吞掉(看着像没反应)。
  // close() 只发起关闭;「先 hide 再销毁」那套绕开 WebKit DisplayLink 竞态的动作在 Rust 侧
  // (src-tauri/src/main.rs 的 on_window_event),这里不再拦。
  //
  // 曾经是在这儿用 onCloseRequested + preventDefault 做两步关闭,结果踩到:Tauri v2 只要注册了这个监听,
  // Rust 侧就不自己关窗了,改成等页面调 destroy()。浮窗 webview 一卡死,红点 / Esc / ⌘W 全失效 ——
  // 窗口彻底关不掉,而兜底代码正躺在死掉的那个进程里。移到 Rust 后与页面死活无关。
  const close = () => {
    WebviewWindow.getByLabel("main").then((w) => w?.setFocus()).catch(() => {});
    getCurrentWindow().close();
  };
  useEffect(() => {
    // Esc 关窗只给图片预览用。编辑器窗口不绑:编辑代码时很容易误点 Esc 把整个窗口关掉、丢失现场。
    // 全屏时 Esc 先退出全屏(和浏览器、预览 app 一致),不全屏才关窗。
    if (kind !== "image") return;
    const onKey = async (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const win = getCurrentWindow();
      if (await win.isFullscreen().catch(() => false)) win.setFullscreen(false).catch(() => {});
      else close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [kind]);
  return (
    <div className="app popout" data-theme={theme}>
      {kind === "preview"
        ? <LivePreview url={params.get("url") || ""} sid={params.get("sid") || ""} />
        : kind === "editor"
        ? <FileEditor windowed origin={params.get("origin") || ""} path={params.get("path") || ""} name={params.get("name") || ""} onClose={close}
            remote={params.get("sid") ? { sid: params.get("sid")!, host: params.get("host") || "" } : undefined} />
        : <ImageView srcKey={params.get("k") || ""} />}
    </div>
  );
}

function ImageView({ srcKey }: { srcKey: string }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined); // undefined=读取中
  useEffect(() => { idbTake(srcKey).then(setSrc).catch(() => setSrc(null)); }, [srcKey]);
  if (src === undefined) return <div className="img-window muted">加载中…</div>;
  if (!src) return <div className="img-window muted">图片已失效</div>;
  return <div className="img-window"><img src={src} /></div>;
}
