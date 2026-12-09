// 从别的 app 点回 ChatCode 时窗口会自己挪一段:那一下点在拖拽区(侧栏/顶栏空白)上,
// Tauri 的 drag.js 在 mousedown 就发 start_dragging。IPC 是异步的,Rust 端(tao drag_window)
// 拿 NSApp.currentEvent 当拖动起点 —— 激活窗口那一刻 currentEvent 常常已不是这次按下,窗口就被拽偏。
// 对策:激活后紧跟的那次按下不让 drag.js 立刻开拖;按住真的移动了才开拖,那时 currentEvent 就是这次拖动。
// 已激活窗口上的点击不受影响,仍走 drag.js 原逻辑。
import { getCurrentWindow } from "@tauri-apps/api/window";

const ATTR = "data-tauri-drag-region";
const CLICKABLE = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY"]);
const ROLES = new Set(["button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option"]);

// 照抄 tauri 2.11 drag.js 的 isDragRegion,判定和它一致才不会误拦会话行、按钮上的点击
function isDragRegion(path: EventTarget[]): boolean {
  for (const el of path) {
    if (!(el instanceof HTMLElement)) continue;
    const attr = el.getAttribute(ATTR);
    const clickable = CLICKABLE.has(el.tagName)
      || (el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false")
      || (el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1")
      || ROLES.has(el.getAttribute("role") ?? "");
    if (clickable && attr === null) return false;
    if (attr === null) continue;
    if (attr === "false") return false;
    if (attr === "deep") return true;
    if (attr === "" || attr === "true") return el === path[0];
  }
  return false;
}

export function installActivationDragFix() {
  if (!("__TAURI_INTERNALS__" in window)) return;
  let focusAt = -1e9;
  window.addEventListener("focus", () => { focusAt = performance.now(); }, true);

  let pending: { x: number; y: number } | null = null;
  // capture 阶段先于 drag.js(document 冒泡)。只拦「激活点击 + 拖拽区」,别的点击原样放行
  window.addEventListener("mousedown", (e) => {
    pending = null;
    if (e.button !== 0 || e.detail !== 1) return;
    const activating = !document.hasFocus() || performance.now() - focusAt < 500;
    if (!activating || !isDragRegion(e.composedPath())) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    pending = { x: e.screenX, y: e.screenY };
  }, true);
  window.addEventListener("mousemove", (e) => {
    if (!pending) return;
    if (!(e.buttons & 1)) { pending = null; return; }
    if (Math.hypot(e.screenX - pending.x, e.screenY - pending.y) < 3) return;
    pending = null;
    getCurrentWindow().startDragging().catch(() => {});
  }, true);
  window.addEventListener("mouseup", () => { pending = null; }, true);
}
