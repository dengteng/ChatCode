// 收藏夹:气泡下方点星标,把这条消息存一份到本机 localStorage。设置 →「收藏夹」查看/复制/删除/跳回原消息。
// 真身在 localStorage;每次变动(和连上 sidecar 时)整份抄一份给 sidecar 存 ~/.ChatCode/favorites.json,
// 手机端经 relay 读那份副本;手机长按收藏/取消发 fav_set,sidecar 转成 fav_changed 回到这里落进 localStorage。
// 见 store.tsx 的 favorites_sync / fav_changed。
// ponytail: 只存本机,不做云同步;要跨电脑时再挪到 ~/.ChatCode 或同步盘。
import { useEffect, useState } from "react";

import type { ContentBlock } from "../types";
import type { Quote } from "./quote";

type ImageSource = Extract<ContentBlock, { type: "image" }>["source"];
export type FavoriteMessage = {
  msgTs: number;
  sender: string;
  text: string;
  quote?: Quote;
  images?: { key: string; mediaType: string }[];
};

// Match sidecar/blobs.mjs so inline screenshots and history use the same local files.
export async function favoriteImage(source: ImageSource) {
  if (source.type === "cc_blob") return { key: source.key, mediaType: source.media_type };
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(source.data));
  const key = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  return { key, mediaType: source.media_type };
}

export type Favorite = {
  id: string;      // 会话 id + 消息时间戳,用来去重
  sessionId?: string; // 原消息所在会话;老数据没有,从 id 里拆(favSessionId)
  msgTs: number;   // 消息时间戳,跳回原消息时按它定位
  savedAt: number; // 收藏时间
  session: string; // 会话名称
  cwd: string;     // 工作目录
  sender: string;  // 消息发送人
  text: string;    // 手机端也能直接读取整段对话
  messages?: FavoriteMessage[];
};

const KEY = "ChatCode-favorites";
export const FAV_EVT = "cc-favorites-changed";

export function loadFavorites(): Favorite[] {
  try { return JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { return []; }
}

// 存完广播一下:气泡上的星标(实心/空心)跟着变
const save = (list: Favorite[]) => { localStorage.setItem(KEY, JSON.stringify(list)); window.dispatchEvent(new Event(FAV_EVT)); };

export const favId = (sessionId: string, msgTs: number) => `${sessionId}:${msgTs}`;
export const favSessionId = (f: Favorite) => f.sessionId ?? f.id.slice(0, f.id.lastIndexOf(":"));

// 已收藏过返回 false,不重复存
export function addFavorite(f: Omit<Favorite, "id" | "savedAt" | "sessionId">, sessionId: string): boolean {
  const id = f.messages?.length
    ? sessionId + ":group:" + f.messages.map(m => m.msgTs).join(",")
    : favId(sessionId, f.msgTs);
  const list = loadFavorites();
  if (list.some((x) => x.id === id)) return false;
  save([{ ...f, id, sessionId, savedAt: Date.now() }, ...list]);
  return true;
}

export function removeFavorite(id: string): Favorite[] {
  const list = loadFavorites().filter((x) => x.id !== id);
  save(list);
  return list;
}

// 手机端改的收藏(sidecar 转来的 fav_changed):整条照收,id/savedAt 用手机那边给的
export function applyRemoteFavorite(fav: Favorite | undefined, id: string, on: boolean) {
  const list = loadFavorites().filter((x) => x.id !== id);
  save(on && fav ? [fav, ...list] : list);
}

// 已收藏的 id 集合,收藏/取消后自动刷新
export function useFavoriteIds(): Set<string> {
  const read = () => new Set(loadFavorites().map((f) => f.id));
  const [ids, setIds] = useState(read);
  useEffect(() => {
    const on = () => setIds(read());
    window.addEventListener(FAV_EVT, on);
    return () => window.removeEventListener(FAV_EVT, on);
  }, []);
  return ids;
}

// 卡片摘要:去掉 Markdown 记号和多余空白,只留一段纯文本
export function favPreview(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_`~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function saveSelection(session: { id: string; title: string; cwd: string }, selected: FavoriteMessage[]) {
  const messages = [...selected].sort((a, b) => a.msgTs - b.msgTs);
  const first = messages[0];
  if (!first) return false;
  const group = messages.length > 1;
  const text = group ? messages.map(m => {
    const quote = m.quote ? "> " + m.quote.from + "\n" + m.quote.text + "\n" : "";
    return m.sender + " · " + new Date(m.msgTs).toLocaleString() + "\n" + quote + m.text;
  }).join("\n\n") : first.text;
  return addFavorite({
    session: session.title, cwd: session.cwd, msgTs: first.msgTs, sender: first.sender, text,
    messages: group ? messages : undefined,
  }, session.id);
}
