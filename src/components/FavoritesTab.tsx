import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Copy, LocateFixed, Trash2 } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useApi, useStore } from "../store";
import type { Session } from "../types";
import { loadFavorites, removeFavorite, favSessionId, favPreview, FAV_EVT, type Favorite } from "../lib/favorites";
import { btnPress } from "../lib/utils";
import { ImgTag, copyText, focusMessage, makeMdComponents, mdRehype, SshCtx } from "./Chat";
import { toast } from "./Toast";

// 收藏夹:气泡下方星标收进来的消息,只存本机(lib/favorites.ts)。新收藏的排最前。
// 一条一张横向卡片,只露两行摘要;点卡片弹窗看全文,点定位图标关掉设置、跳回原消息。
// 看全文不依赖原会话:/clear 之后原消息没了,收藏里存的这份照样能看。
export function FavoritesTab({ onClose, project }: { onClose: () => void; project?: Session }) {
  const { t } = useTranslation();
  const { state, dispatch } = useStore();
  const { reopenSession, restoreSession, favExists } = useApi();
  const [list, setList] = useState(loadFavorites);
  // 手机端长按收藏/取消也会改 localStorage,开着这页时跟着刷新
  useEffect(() => { const on = () => setList(loadFavorites()); window.addEventListener(FAV_EVT, on); return () => window.removeEventListener(FAV_EVT, on); }, []);
  const visible = project ? list.filter((f) => {
    const id = favSessionId(f);
    if (id === project.id) return true;
    if (!project.cwd || project.casual || f.cwd !== project.cwd) return false;
    const source = state.sessions[id] ?? state.index.find((entry) => entry.id === id) ?? state.closed.find((entry) => entry.id === id);
    return !source?.casual && (source?.ssh?.host ?? null) === (project.ssh?.host ?? null);
  }) : list;
  const [viewing, setViewing] = useState<Favorite | null>(null);
  // 和聊天区同一套渲染:路径、链接点得开。原会话连着服务器时,路径也要按服务器判,别误开本机同名文件
  const md = useMemo(() => makeMdComponents(viewing?.cwd ?? ""), [viewing?.cwd]);
  const sid = viewing ? favSessionId(viewing) : "";
  const ssh = state.sessions[sid]?.ssh;
  const sshCtx = ssh?.status === "connected" ? { sid, host: ssh.host } : null;
  const heading = (f: Favorite) => f.messages?.length
    ? <b className="fav-count">{t("{{n}} 条消息", { n: f.messages.length })}</b>
    : <b>{f.sender}</b>;
  const fmt = (ts: number) => new Date(ts).toLocaleString();
  // 会话已打开 → 切过去;在列表里没打开 → reopen;已关闭(首页「最近历史」)→ 先恢复回列表再打开。
  // 定位交给 focusMessage:会话换上来之后 Chat 自己按 msgTs 滚过去,历史不够会往前补。
  const jump = async (f: Favorite) => {
    const id = favSessionId(f);
    const known = state.sessions[id] || state.index.some((e) => e.id === id) || state.closed.some((e) => e.id === id);
    if (known && !(await favExists(id, f.messages?.[0]?.text ?? f.text))) { toast(t("原消息已被删除"), "error"); return; }
    if (state.sessions[id]) dispatch({ type: "activate", id });
    else if (state.index.some((e) => e.id === id)) reopenSession(id);
    else if (state.closed.some((e) => e.id === id)) restoreSession(id);
    else { toast(t("原会话已经删除，没法跳回原消息"), "error"); return; }
    focusMessage(id, f.msgTs);
    onClose();
  };
  return (
    <section className={project ? "info-scroll project-favorites" : "settings-section"}>
      {!project && <h4>{t("收藏夹")}</h4>}
      {visible.length === 0 && <p className="muted">{t("还没有收藏。在已完成的消息下方点星标即可收藏。")}</p>}
      <div className="fav-list">
        {visible.map((f) => (
          <div className="fav-card" key={f.id} role="button" tabIndex={0} {...btnPress(() => setViewing(f))}>
            <div className="fav-main">
              <div className="fav-head">
                {heading(f)}
                <span className="muted" title={f.cwd}>· {f.session || t("未命名会话")}</span>
                <span className="fav-time muted" title={t("消息时间 {{a}} · 收藏于 {{b}}", { a: fmt(f.msgTs), b: fmt(f.savedAt) })}>{t("收藏于 {{b}}", { b: fmt(f.savedAt) })}</span>
              </div>
              <div className="fav-text">{f.messages?.map(m => m.sender + " · " + (favPreview(m.text) || m.text)).join("　") ?? favPreview(f.text)}</div>
            </div>
            {/* 按钮自己吃掉按下事件,别冒泡成「看全文」 */}
            <div className="fav-actions" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
              <button className="ghost" title={t("跳回原消息")} {...btnPress(() => jump(f))}><LocateFixed size={13} /></button>
              <button className="ghost" title={t("复制内容")} {...btnPress(() => copyText(f.text).then((ok) => ok && toast(t("已复制"), "success")))}><Copy size={13} /></button>
              <button className="ghost danger" title={t("取消收藏")} {...btnPress(() => setList(removeFavorite(f.id)))}><Trash2 size={13} /></button>
            </div>
          </div>
        ))}
      </div>
      {!project && <p className="settings-note">{t("收藏只存在本机,暂不跨电脑同步。")}</p>}
      {viewing && createPortal(
        <div className="commit-modal-overlay" onMouseDown={() => setViewing(null)}>
          <div className="commit-modal fav-view" onMouseDown={(e) => e.stopPropagation()}>
            <div className="fav-head">
              {heading(viewing)}
              <span className="muted" title={viewing.cwd}>· {viewing.session || t("未命名会话")}</span>
              <span className="fav-time muted">{fmt(viewing.msgTs)}</span>
            </div>
            <div className="fav-view-body">
              <SshCtx.Provider value={sshCtx}>
                {(viewing.messages ?? [viewing]).map(m => (
                  <article key={m.msgTs} className="fav-message">
                    {viewing.messages && <div className="fav-head"><b>{m.sender}</b><span className="muted">{fmt(m.msgTs)}</span></div>}
                    {"quote" in m && m.quote && <blockquote><b>{m.quote.from}</b>{"\n"}{m.quote.text}</blockquote>}
                    {"images" in m && m.images?.map((image, i) => <ImgTag key={i} label={t("图片{{n}}", { n: i + 1 })} blob={image} />)}
                    <div className="md"><Markdown remarkPlugins={[remarkGfm]} rehypePlugins={mdRehype} components={md}>{m.text}</Markdown></div>
                  </article>
                ))}
              </SshCtx.Provider>
            </div>
            <div className="commit-modal-actions">
              <button type="button" {...btnPress(() => copyText(viewing.text).then((ok) => ok && toast(t("已复制"), "success")))}>{t("复制内容")}</button>
              <button type="button" className="hi" {...btnPress(() => setViewing(null))}>{t("关闭")}</button>
            </div>
          </div>
        </div>, document.body)}
    </section>
  );
}
