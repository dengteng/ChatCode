import { WorkspaceTabs } from "./WorkspaceTabs";
import { createContext, Fragment, useContext, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, isValidElement, type ComponentProps, type ReactNode } from "react";
import { GitFork, GitBranch, GitCompare, ChevronRight, ChevronDown, Folder, FolderOpen, ExternalLink, FileText, MousePointer2, Server, Puzzle, Plug, ArrowDown, Wrench, Check, Copy, X, CircleHelp, Lock, Image as ImageIcon, MessageSquare, Ban, Pin, Pencil, TriangleAlert, Loader2, Brain, RotateCcw, CornerDownRight, Paperclip, Reply, Star, ListChecks, Share2, Search } from "lucide-react";
import { splitQuote, stripQuote, type Quote } from "../lib/quote";
import { progressOf, fmtPct, fmtRate, stripOsc, unmark, type Progress } from "../lib/bgprogress";
import { favoriteImage, saveSelection, addFavorite, removeFavorite, favId, useFavoriteIds, type Favorite } from "../lib/favorites";
import { createPortal } from "react-dom";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { rawHtml, isImg, dataUrl } from "../lib/mdhtml";
import { decodeMarkdownPath, fileReferencePath, rehypeLocalFiles, rehypeProsePaths } from "../lib/prosepath";
import { selectionClip, clipText, clipHtml, type Clip } from "../lib/selclip";
import { invoke } from "@tauri-apps/api/core";
import { ConfirmDialog } from "./ConfirmDialog";
import { openPath, openUrl, revealPath } from "../native";
import type { ContentBlock, ApiRetry, IndexEntry, PermissionSuggestion, ResumeChoice, ResumePrompt, Session, TimelineItem } from "../types";
import { FIXED_CHAT_ID, modelDisplayName, providerBrand, shortModelName } from "../types";
import { useStore, useApi, fetchBlob, sessionBusy, blockingBg, PENDING_MAX, type RememberChoice } from "../store";
import { applyEdgeGlow } from "../lib/edgeGlow";
import { pushCmd } from "../lib/gitcmd";
import { btnPress } from "../lib/utils";
// 时间线派生的纯函数(回合分组、活流、结算、待办、记忆引用、后台任务、建议行)全在 lib/timeline.ts,
// 有 lib/timeline.check.ts 直接跑真断言。这里只管把它们的结果画出来。
import {
  aggregateRound, failedEdits, groupTurns, latestTodos, liveBgTasks, nextSteps, permWaitMs,
  stripSummary, summarizeInput, turnCopyText, turnText, usedMemories, usedSkillsMcp, workFeed, turnProgress, type TurnProgress,
  type BgTask, type FeedLine, type MemRef, type TodoRow, type Turn,
} from "../lib/timeline";
import { useCustomMemoryDir } from "../memory";
import { defaultRuleContent, destinationLabel, suggestionLabel } from "../permissions";
import { Composer, appendSnipsToDraft } from "./Composer";
import { CommitDialog } from "./CommitDialog";
import { TurnChanges } from "./TurnChanges";
import { ShareDialog, type ShareItem } from "./ShareImage";
import { GitMapDialog } from "./GitMapDialog";
import { openImageWindow, openEditorWindow } from "../popout";
import { isEditable } from "./FileEditor";
import { remoteCall } from "../lib/remote";
import { homeDir } from "@tauri-apps/api/path";
import { UserAvatar, ModelAvatar, ComputerAvatar, brandName, getUserName } from "./Avatar";
import { toast, dismissToast } from "./Toast";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";

type OnPermission = (rid: string, b: "allow" | "deny", msg?: string, remember?: RememberChoice) => void;

// 中文与全角标点:URL 里合法的中文一定是百分号编码过的,所以裸出现在 URL 令牌里的中文
// 只可能是正文被顺手粘进来的(中英文之间往往不打空格)—— 见下面 autoHref 的注释
const CJK = /[⺀-鿿　-〿＀-￯]/;
// 文本里识别 URL 与文件路径:group1=URL,group2=路径(绝对 / ~ 开头 / 含斜杠的相对路径 / 带扩展名的文件名)
// URL 那段显式排除中文/全角标点,否则 "打开 http://localhost:5174,输入公司名" 会整句被当成 URL
const LINK_RE = /(https?:\/\/[^\s<>)"'`⺀-鿿　-〿＀-￯]+)|((?:~|\.{1,2})?\/[^\s:<>"'`()]+|[\w.\-@]+(?:\/[\w.\-@]+)+|[\w.\-@]+\.[A-Za-z][\w]{1,7})(?=$|[\s:,)"'`])/g;

// 自动链接(链接文字 = URL 本身)里,remark 会把紧跟 URL 的中文一并编码进 href:
//   "浏览器打开 http://localhost:5174,输入一个公司名" → href=http://localhost:5174%EF%BC%8C%E8%BE%93...
// 端口号后面直接跟了个编码的中文逗号 —— 这连合法 URL 都不是,macOS `open` 会报
// "Unable to interpret ... as a path or URL" 然后什么都不做,表现就是"点了没反应"。
// 所以自动链接改用"链接文字"来取 URL,切到第一个中文为止(文字里的中文必是正文,URL 里的中文一定被编码过);
// 切下来的那截中文当普通文字吐回正文,不能连正文一起吞掉。
// 手写的 [标签](url) 不动 —— 那种 href 里的 %E4%B8%AD 是人家路径的一部分,不能乱切。
function splitAutoLink(href: string, children: ReactNode): { url: string; rest: string } {
  const text = Array.isArray(children) ? children.find((c) => typeof c === "string") ?? "" : typeof children === "string" ? children : "";
  if (!/^https?:\/\//.test(text)) return { url: href, rest: "" }; // 不是自动链接
  const cut = text.search(CJK);
  let url = cut < 0 ? text : text.slice(0, cut);
  let rest = cut < 0 ? "" : text.slice(cut);
  // markdown 加粗/强调没解析成功时(常见于 URL 紧贴中文标点:`运行中：**http://…**（…` —— CJK 标点让 **
  // 不构成合法强调),autolink 会把尾部的 ** _ ~ 一起吞进 href。这就不是合法 URL 了,macOS `open` 报错、
  // 点"打开"没反应。把尾部这些残留符号剥回正文,URL 才干净可点。
  const tail = url.match(/[*_~]+$/);
  if (tail) { rest = url.slice(url.length - tail[0].length) + rest; url = url.slice(0, url.length - tail[0].length); }
  return { url, rest };
}

// 网络 TLD:裸域名(无 scheme)据此判定为在线链接,而非本地文件(README.md 的 md 不在此列)。
const WEB_TLD = /\.(com|net|org|io|ai|dev|co|app|xyz|info|me|cn|gov|edu|us|uk|de|jp|fr|tv|cc|site|online|tech|blog|shop|store|cloud|link)$/i;
// 判定令牌是否在线链接,并给出可直接 open 的 URL(裸域名补 https://)。
function webHref(raw: string, hasScheme: boolean): string | null {
  if (hasScheme) return raw;
  // 首段是域名(cuobiezi.net、github.com/owner/repo/pull/3)就补 https 当在线链接;
  // 带路径的裸域名以前落进"本地文件"分支,open_path 找不到文件 → 点了没反应。
  if (WEB_TLD.test(raw.split("/")[0])) return `https://${raw}`;
  return null;
}

// 常见文件扩展名:裸文件名(无斜杠)只有扩展名在这个集合或 WEB_TLD 里,才当路径 ——
// 否则 user.name / a.b 这种"词.词"会被误判成文件,点击弹出"打开/打开目录"。
const FILE_EXT = new Set("ts tsx js jsx mjs cjs json json5 md mdx markdown txt text log py pyi rs go rb php java kt kts swift c h cc cpp hpp cxx cs css scss sass less styl html htm xml svg yaml yml toml ini cfg conf env sh bash zsh fish ps1 sql lock csv tsv vue svelte astro lua dart scala ex exs erl clj proto graphql gql prisma tf gradle png jpg jpeg gif webp ico bmp pdf dmg zip tar gz tgz bz2 xz mp3 mp4 mov wav ttf otf woff woff2".split(" "));
// macOS/unix 文件系统根:裸绝对路径(/开头)首段命中才可能是真实路径。
// 否则 /api/v1/events、/v1/users 这类服务器 API 路由会被误判成本地目录,弹出"打开/打开目录"。
const FS_ROOTS = new Set("Users Applications Library System Volumes tmp var etc opt usr private bin sbin dev home root mnt srv proc cores net".split(" "));
function shouldLink(raw: string, isUrl: boolean): boolean {
  if (isUrl) return true;
  if (raw.startsWith("/")) { // 裸绝对路径:可能是真文件,也可能是 API 路由 —— 首段是文件系统根、或末段带已知扩展名才算
    const first = raw.slice(1).split("/")[0];
    const ext = raw.split(".").pop()?.toLowerCase() || "";
    return FS_ROOTS.has(first) || FILE_EXT.has(ext);
  }
  if (raw.includes("/")) return true; // 相对路径 / ~/ / ./  照旧
  const ext = raw.split(".").pop()?.toLowerCase() || "";
  return FILE_EXT.has(ext) || WEB_TLD.test("." + ext); // 裸名:扩展名须是已知文件类型或域名后缀
}

// 回复正文(没包反引号)里的路径:绝对 / ~ 开头的照 shouldLink;相对路径必须带已知扩展名,
// 否则 TCP/IP、输入/输出 这类斜杠词会被当成文件(切分规则见 lib/prosepath)。
const proseOk = (raw: string) => /^~?\//.test(raw) ? shouldLink(raw, false) : FILE_EXT.has(raw.split(".").pop()!.toLowerCase());
// 模块级常量:身份稳定,react-markdown 不会因为插件数组换了引用而整树重跑
export const mdRehype = [rehypeLocalFiles, ...rawHtml, rehypeProsePaths(proseOk)];

// 把对话里出现的路径解析成绝对路径,喂给内置编辑器(read_file/write_file 只认绝对路径,不展开 ~/不拼 cwd)。
// 绝对路径原样;~ / ~/x 展开 HOME;其余相对路径拼到会话 cwd 上。
// 交给原生侧解析(resolve_path):~ 展开 + 相对 cwd 拼接,拼不到还会往上找几级兄弟仓。
// 别在这儿再实现一遍 —— 两套规则一旦不一致,"打开"和"打开目录"就会指向不同文件。
async function absPath(raw: string, cwd: string): Promise<string> {
  if (raw.startsWith("/")) return raw;
  return invoke<string>("resolve_path_cmd", { path: raw, cwd }).catch(async () => {
    const home = (await homeDir()).replace(/\/$/, "");     // 命令挂了才走这:老规则,只拼不找
    if (raw === "~") return home;
    if (raw.startsWith("~/")) return `${home}/${raw.slice(2)}`;
    return `${cwd.replace(/\/$/, "")}/${raw}`;
  });
}

// ---------- 本机文件 vs 服务器文件 ----------
// 会话连着服务器时,同一个路径可能指本机也可能指服务器,打开错了代价不同(改服务器更危险)。判定优先级:
// ① 写成 `用户@主机:路径` 的 → 服务器(主机对不上当前连接就只给复制);② 出现位置定死的(PathMode)→ 照办;
// ③ 其余(AI 正文等)点击时两边各探一次存在性:只本机有/只服务器有/都有(上下两组菜单)/都没有(只给复制)。
// 没连服务器的会话一律本机,不探测。
export const SshCtx = createContext<{ sid: string; host: string } | null>(null);
export const PathMode = createContext<"auto" | "local" | "remote">("auto");
type Where = "local" | "remote" | "both" | "none";
const probeCache = new Map<string, { v: Where; t: number }>(); // 30s 内同一路径不重复探(远端一次要走一趟 ssh)
async function localExists(raw: string, cwd: string): Promise<boolean> {
  const abs = await absPath(raw, cwd);
  const dir = abs.replace(/\/[^/]*$/, "") || "/", base = abs.split("/").pop();
  const list = await invoke<[string, boolean, number][]>("read_dir_meta", { path: dir }).catch(() => []);
  return list.some(([n]) => n === base);
}
async function probeWhere(raw: string, cwd: string, ssh: { sid: string }): Promise<Where> {
  const key = `${ssh.sid}|${cwd}|${raw}`, hit = probeCache.get(key);
  if (hit && Date.now() - hit.t < 30000) return hit.v;
  const [l, r] = await Promise.all([
    localExists(raw, cwd),
    remoteCall<{ exists: boolean }>({ type: "ssh_file_stat", sessionId: ssh.sid, path: raw }).then((x) => x.exists).catch(() => false),
  ]);
  const v: Where = l && r ? "both" : l ? "local" : r ? "remote" : "none";
  probeCache.set(key, { v, t: Date.now() });
  return v;
}
const hostOf = (s: string) => s.split("@").pop();

// 菜单用 portal 挂到 body + fixed 定位 —— 否则在 <pre>/overflow 容器里会被裁掉,弹不出来。
// label/onActivate:别处(每轮改动卡片)借这个悬浮菜单时,自定义显示内容和点击行为
export function PathToken({ raw: reference, cwd, isUrl, prefix, label, onActivate }: { raw: string; cwd: string; isUrl: boolean; prefix?: string; label?: ReactNode; onActivate?: () => void }) {
  const { t } = useTranslation();
  const ssh = useContext(SshCtx);
  const mode = useContext(PathMode);
  const [menu, setMenu] = useState<{ cx: number } | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number; above: boolean } | null>(null);
  const [probed, setProbed] = useState<Where | null>(null);
  const token = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLSpanElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null); // 最常用的按钮,要落在光标正下方
  const href = webHref(reference, isUrl);
  const raw = href ? reference : fileReferencePath(reference, isEditable);   // 非 null = 在线链接
  const isWeb = href !== null;
  const fixed: Where | "probe" = prefix !== undefined ? (ssh && hostOf(prefix) === hostOf(ssh.host) ? "remote" : "none")
    : !ssh ? "local" : mode !== "auto" ? mode : "probe";
  const where: Where | null = fixed === "probe" ? probed : fixed;
  const resolve = async (): Promise<Where> => {
    if (fixed !== "probe") return fixed;
    if (probed) return probed;
    const v = await probeWhere(raw, cwd, ssh!);
    setProbed(v);
    return v;
  };
  const editable = !isWeb && isEditable(raw); // 内置编辑器支持的文件 → 在 ChatCode 内打开,不交系统程序
  // html 两边都能开:菜单拆成「浏览器打开」(系统默认程序,即浏览器)+「ChatCode 打开」(内置编辑器带预览)
  const dual = editable && /\.html?$/i.test(raw);
  const openLocal = async () => {
    if (editable) { openEditorWindow(await absPath(raw, cwd), raw.split("/").pop() || raw); return; }
    openPath(raw, cwd);
  };
  const openRemote = () => { if (ssh) openEditorWindow(raw, raw.split("/").pop() || raw, ssh); };
  const reveal = () => revealPath(raw, cwd);
  const copy = async (text: string) => { if (await copyText(text)) toast(t("已复制")); else toast(t("❌ 复制失败:剪贴板不可用"),"error"); };
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const outside = (e: Event) => { if (!token.current?.contains(e.target as Node) && !menuRef.current?.contains(e.target as Node)) close(); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    const scroll = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", close);
    };
  }, [menu]);
  const toggle = (x: number) => {
    if (menu) { setMenu(null); return; }
    setPos(null);
    setMenu({ cx: x });
    if (!isWeb) resolve();
  };
  // 菜单渲染后:量出"主按钮"中心相对菜单左缘的偏移,反推菜单 left,让主按钮中心正对光标。
  // 再做左右边界钳制防出屏。useLayoutEffect 在绘制前跑,无闪跳。探测结果回来菜单内容变了,重算一次。
  useLayoutEffect(() => {
    const popup = menuRef.current;
    const anchor = token.current?.getBoundingClientRect();
    if (!menu || !popup || !anchor || !primaryRef.current) return;
    const margin = 8;
    const gap = 10;
    const menuRect = popup.getBoundingClientRect();
    const buttonRect = primaryRef.current.getBoundingClientRect();
    const buttonCenter = buttonRect.left - menuRect.left + buttonRect.width / 2;
    const left = Math.max(margin, Math.min(menu.cx - buttonCenter, window.innerWidth - menuRect.width - margin));
    const fullHeight = popup.scrollHeight + popup.offsetHeight - popup.clientHeight;
    const belowTop = Math.max(margin, anchor.bottom + gap);
    const aboveBottom = Math.min(window.innerHeight - margin, anchor.top - gap);
    const belowSpace = window.innerHeight - margin - belowTop;
    const aboveSpace = aboveBottom - margin;
    const above = fullHeight > belowSpace && aboveSpace > belowSpace;
    const maxHeight = Math.max(0, above ? aboveSpace : belowSpace);
    const top = above ? aboveBottom - Math.min(fullHeight, maxHeight) : belowTop;
    setPos({ left, top, maxHeight, above });
  }, [menu, where]);
  const press = (f: () => void) => ({ onClick: (e: React.MouseEvent) => { e.stopPropagation(); setMenu(null); f(); } });
  const remotePath = ssh ? `${ssh.host}:${raw}` : raw;
  const localBtns = <>
    <button {...press(() => copy(raw))}><Copy aria-hidden="true" />{t("复制路径")}</button>
    {dual ? <>
      <button {...press(() => openPath(raw, cwd))}><ExternalLink aria-hidden="true" />{t("浏览器打开")}</button>
      <button {...press(openLocal)}><FileText aria-hidden="true" />{t("ChatCode 打开")}</button>
    </> : <button {...press(openLocal)}><FileText aria-hidden="true" />{t("打开")}</button>}
    <button ref={primaryRef} {...press(reveal)}><FolderOpen aria-hidden="true" />{t("打开目录")}</button>
  </>;
  const remoteBtns = (primary: boolean) => <>
    <button {...press(() => copy(remotePath))}><Copy aria-hidden="true" />{t("复制路径")}</button>
    <button ref={primary ? primaryRef : undefined} {...press(openRemote)}><Pencil aria-hidden="true" />{t("在线编辑")}</button>
  </>;
  let body: ReactNode;
  if (isWeb) body = <>
    {/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(href) &&
      <button {...press(() => window.dispatchEvent(new CustomEvent("cc-preview",{detail:href})))}><MousePointer2 aria-hidden="true" />{t("点选修改")}</button>}
    <button {...press(() => copy(raw))}><Copy aria-hidden="true" />{t("复制链接")}</button>
    <button ref={primaryRef} {...press(() => openUrl(href))}><ExternalLink aria-hidden="true" />{t("打开")}</button>
  </>;
  else if (where === "local") body = localBtns;
  else if (where === "remote") body = remoteBtns(true);
  else if (where === "both") body = <>
    <span className="path-group"><span className="path-group-label">{t("本地文件操作：")}</span>{localBtns}</span>
    <span className="path-group"><span className="path-group-label">{t("服务器文件操作：")}</span>{remoteBtns(false)}</span>
  </>;
  else body = <>
    <button ref={primaryRef} {...press(() => copy(raw))}><Copy aria-hidden="true" />{t("复制路径")}</button>
    {where === null && <span className="path-probing muted">{t("检测中…")}</span>}
  </>;
  return (
    <span className="path-token" ref={token} role="button" tabIndex={0} aria-expanded={!!menu}
      onMouseDown={e => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); e.stopPropagation();
        const rect = e.currentTarget.getBoundingClientRect();
        toggle(rect.left + rect.width / 2);
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (window.getSelection()?.isCollapsed === false) return;
        toggle(e.clientX);
      }}>
      {fixed === "remote" && <Server size={11} className="path-remote-icon" />}
      <span className="path-token-label">{label ?? (prefix !== undefined ? `${prefix}:${reference}` : reference)}</span>
      {menu && createPortal(
        <span ref={menuRef} className="path-actions"
          data-placement={pos ? (pos.above ? "above" : "below") : undefined}
          style={{ left: pos?.left ?? menu.cx, top: pos?.top ?? 0, maxHeight: pos?.maxHeight, visibility: pos ? "visible" : "hidden" }}
          onKeyDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}>
          {onActivate && <button {...press(onActivate)}><GitCompare aria-hidden="true" />{t("查看差异")}</button>}
          {body}
        </span>, document.body)}
    </span>
  );
}

// 终端输出块:内容超出限高(scrollbar 已藏)时,气泡底部中间浮出一个下箭头提示"还有更多",
// 点它平滑下滚一屏;滚到底箭头消失。用 ResizeObserver + onScroll 判断是否还没到底。
// plain:服务器上 ! 命令的输出不做路径令牌 —— 那里的路径都在服务器上,本机的打开/打开目录全是错的
function TermOut({ text, cwd, live, plain }: { text: string; cwd: string; live?: boolean; plain?: boolean }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLPreElement>(null);
  const [more, setMore] = useState(false);
  const check = () => { const el = ref.current; if (el) setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 2); };
  // 跟随底部:stick 只在用户自己滚动时更新。不能在 text 变化后现算"是不是贴底"——
  // 那会儿新日志已经进 DOM,scrollHeight 变大,永远算成"没贴底"。
  const stick = useRef(true);
  const onScroll = () => {
    const el = ref.current;
    if (el) stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
    check();
  };
  useEffect(() => {
    const el = ref.current; if (!el) return;
    if (live && stick.current) el.scrollTop = el.scrollHeight; // 命令还在跑:新日志顶着底部走,和终端一样
    check();
    const ro = new ResizeObserver(check); ro.observe(el);
    return () => ro.disconnect();
  }, [text]);
  return (
    <div className="term-out-wrap">
      <pre className="term-out" ref={ref} onScroll={onScroll}>{plain ? text : <Linkify text={text} cwd={cwd} />}</pre>
      {more && <button className="term-more" title={t("还有更多，点击向下滚动")}
        {...btnPress(() => ref.current?.scrollBy({ top: ref.current.clientHeight - 30, behavior: "smooth" }))}><ChevronDown size={16} /></button>}
    </div>
  );
}

// `用户@主机:路径`(scp 写法,路径以 ~ 或 / 开头)= 服务器上的文件。要求带 @,免得把 "note:/x"、"C:/x" 之类认进来;
// git@github.com:owner/repo 的路径不以 ~ 或 / 开头,也不会误中。
const REMOTE_PATH_RE = /([\w.\-]+@[\w.\-]+):((?:~|\/)[^\s<>"'`()，。]*)/g;
// 把纯文本里的路径/URL 替换成可点击的 PathToken,其余原样输出
function Linkify({ text, cwd }: { text: string; cwd: string }) {
  if (!text.includes("@")) return <LinkifyPlain text={text} cwd={cwd} />;
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(REMOTE_PATH_RE)) {
    if (m.index! > last) out.push(<LinkifyPlain key={`t${last}`} text={text.slice(last, m.index)} cwd={cwd} />);
    out.push(<PathToken key={m.index} raw={m[2]} prefix={m[1]} cwd={cwd} isUrl={false} />);
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push(<LinkifyPlain key={`t${last}`} text={text.slice(last)} cwd={cwd} />);
  return <>{out}</>;
}
function LinkifyPlain({ text, cwd }: { text: string; cwd: string }) {
  const out: ReactNode[] = [];
  let last = 0; let m: RegExpExecArray | null;
  const re = new RegExp(LINK_RE);
  while ((m = re.exec(text))) {
    if (!shouldLink(m[0], !!m[1])) continue; // 不像路径/URL:不 token 化,留作普通文本(下一段 slice 会带上)
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(<PathToken key={m.index} raw={m[0]} cwd={cwd} isUrl={!!m[1]} />);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

// 复制:WKWebView 里 clipboard.writeText 在窗口未聚焦时会抛 "Document is not focused"
//(hover 后首次点击窗口才刚聚焦,第一次必失败)。退回 execCommand 兜底,保证第一次点就成。
export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.focus(); ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

// 富文本复制:同时写 text/html 和 text/plain。粘到飞书/Word/Excel 会挑 text/html,表格粘过去还是表格;
// 纯文本编辑器挑 text/plain,拿到 Markdown 原文。以前只写 text/plain,表格粘到哪儿都是一堆竖线。
// node 传渲染好的 DOM(所见即所得,不用再实现一遍 Markdown→HTML);写不成一律退回 copyText。
export async function copyRich(node: HTMLElement | null | undefined, text: string): Promise<boolean> {
  if (node && typeof ClipboardItem !== "undefined") {
    try {
      const html = pasteHtml(node);
      await navigator.clipboard.write([new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([text], { type: "text/plain" }),
      })]);
      return true;
    } catch { /* 窗口未聚焦 / 不支持 → 下面退回纯文本(那条路还有 execCommand 兜底) */ }
  }
  return copyText(text);
}

// 划选工具条的「复制」:和 ⌘C 同一套转换(lib/selclip);选区不在正文块内就按原样复制纯文本
async function copySelection(fallback: string): Promise<boolean> {
  const sel = window.getSelection();
  const clip = sel?.rangeCount ? selectionClip(sel.getRangeAt(0)) : null;
  return clip ? writeClip(clip) : copyText(fallback);
}

// {text, html} 一起写进剪贴板;写不成退回纯文本
async function writeClip(clip: Clip): Promise<boolean> {
  if (typeof ClipboardItem === "undefined") return copyText(clip.text);
  try {
    await navigator.clipboard.write([new ClipboardItem({
      "text/html": new Blob([clip.html], { type: "text/html" }),
      "text/plain": new Blob([clip.text], { type: "text/plain" }),
    })]);
    return true;
  } catch { return copyText(clip.text); }
}

// DOM 片段 → 可粘贴的 HTML。两件事:
// ① 剥掉界面自己的按钮(代码块、表格右上角那些"复制"),否则粘出来平白多几个"复制"二字;
// ② 把表格边框内联到元素上 —— 粘贴目标几乎都不认外部 CSS,不内联粘过去就是没框的一坨字。
const CELL_STYLE = "border:1px solid #d0d0d0;padding:4px 8px;text-align:left;vertical-align:top";
function pasteHtml(node: HTMLElement): string {
  const c = node.cloneNode(true) as HTMLElement;
  c.querySelectorAll("button").forEach((b) => b.remove());
  for (const el of c.querySelectorAll("table")) el.setAttribute("style", "border-collapse:collapse");
  for (const el of c.querySelectorAll("td")) el.setAttribute("style", CELL_STYLE);
  for (const el of c.querySelectorAll("th")) el.setAttribute("style", `${CELL_STYLE};background:#f2f2f2;font-weight:600`);
  return c.outerHTML; // 用 outerHTML:复制单张表格时,<table> 这层壳本身不能丢
}

// 气泡右上角那组按钮:贴到输入框 + 复制(顺序即左右)。绝对定位在这层,按钮本身走普通流,
// 不用给"复制"算固定右偏移("已复制"文案会变宽,写死就会错位)。
function BubbleActs({ text }: { text: string }) {
  return <div className="term-acts"><PasteBtn text={text} /><CopyBtn text={text} /></div>;
}

// 通用复制按钮:悬停显形,点后短暂显示"已复制"。stopPropagation 避免把卡片/抽屉一起点开。
function CopyBtn({ text, className = "term-copy" }: { text: string; className?: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    // 用 mousedown 而非 click:WKWebView 里窗口未聚焦时,首次点击只激活窗口、不派发 click,导致"第一次没反应"。mousedown 首次即到。
    <button className={className} title={t("复制")} onMouseDown={(e) => {
      e.preventDefault(); e.stopPropagation();
      copyText(text).then((ok) => { if (ok) { setCopied(true); window.setTimeout(() => setCopied(false), 1500); } });
    }}>{copied ? <><Check size={12} /> {t("已复制")}</> : <><Copy size={12} /> {t("复制")}</>}</button>
  );
}

// 把整段文本以「引用」chip 贴进输入框(和划选后的"贴到输入框"同一条通路)。
// 插在输入框里最后停留的光标处 —— Composer 用 lastCaret 快照记着,不是一律追加到末尾。
function pasteToComposer(text: string) {
  window.dispatchEvent(new CustomEvent("cc-insert-snippet", { detail: { text } }));
}

// 引用某条消息继续问:输入框上方挂一条引用条(可取消),发送时打头带上 <reply-to>,见 lib/quote.ts
function quoteToComposer(q: Quote) {
  window.dispatchEvent(new CustomEvent("cc-set-quote", { detail: q }));
}

// 收藏:只挂在已完成的消息上(agent 那排按钮本来就只在回合跑完后才渲染),存本机,见 lib/favorites.ts
// 已收藏的再点一次 = 取消收藏
function favorite(f: Omit<Favorite, "id" | "savedAt" | "sessionId">, sessionId: string, on: boolean) {
  if (on) { removeFavorite(favId(sessionId, f.msgTs)); toast(i18n.t("已取消收藏"), "success"); return; }
  addFavorite(f, sessionId);
  toast(i18n.t("已收藏到本机，请在设置页面查看收藏内容"), "success");
}

// 跳到某会话的某条消息(搜索结果、收藏夹都走这里)。切会话后 Chat 要等下一次渲染才换上新 session.id,
// 这时发的事件会被旧会话的监听器丢掉 —— 所以先记下来,Chat 换到那个会话时再取。
let pendingFocus: { id: string; ts: number } | null = null;
export function focusMessage(id: string, ts: number) {
  pendingFocus = { id, ts };
  window.dispatchEvent(new CustomEvent("cc-focus-msg", { detail: { id, ts } }));
}

// 气泡右上角的"贴到输入框":放在复制按钮左边,一键把整条内容变成输入框里的引用 chip
// 只放图标不放文案:气泡右侧要给这组按钮留出固定宽度(见 .line-term-out 的 padding-right),
// 多一个带文案的按钮就得再挤掉 50 多像素正文宽度。
function PasteBtn({ text }: { text: string }) {
  const { t } = useTranslation();
  return (
    <button className="term-copy term-paste" title={t("贴到输入框")} onMouseDown={(e) => {
      e.preventDefault(); e.stopPropagation();
      pasteToComposer(text);
    }}><Paperclip size={12} /></button>
  );
}

// 命令跑着时的「运行中… 3.2s」。原来只有一句不动的"运行中…":遇上 git push 这种要等好几秒的,
// 分不出是命令本身慢、还是界面卡住了没收到回包。数字在走 = 命令还在跑;数字从 0 直接跳到 10 = 是界面卡了。
function TermRunning({ since }: { since?: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const h = setInterval(() => setNow(Date.now()), 200); return () => clearInterval(h); }, []);
  // 200ms 一跳而不是每帧:这行只显示到 0.1s,再快也看不出来,白烧渲染
  return <div className="term-cwd-line muted">{t("运行中…")} {(Math.max(0, now - (since || now)) / 1000).toFixed(1)}s</div>;
}

// 起手落在表格单元格里时,把选区夹在这一格内。WebKit 的 <table> 选择:光标一旦跨出起始格,
// 就从"选文字"切成"选整格/整行"(见用户反馈:想框一格文案,一拉就选中好几行)。没有 CSS 开关能关掉,
// 只能在拖动过程中把 focus 端夹回起始格边界。跨格选文本本就少用,整表另有复制按钮兜底。
const cellOf = (n: Node | null): HTMLElement | null => {
  const el = n?.nodeType === 3 ? n.parentElement : (n as HTMLElement | null);
  return el?.closest?.("td,th") ?? null;
};
function clampSelToCell(cell: HTMLElement) {
  const sel = window.getSelection();
  const f = sel?.focusNode;
  if (!sel || !f || cell.contains(f)) return; // focus 还在格内,不动
  // focus 落在起始格之前 → 夹到格首;否则(之后/包住本格)夹到格尾。extend 只挪 focus、保留 anchor。
  const before = cell.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_PRECEDING;
  sel.extend(cell, before ? 0 : cell.childNodes.length);
}

// 清掉选区后逼 WKWebView 把消息区重画一遍。removeAllRanges() 本身不算样式变更,WebKit 就不重绘 ——
// 旧的高亮底色原地留在屏上(markdown 表格最明显:整个单元格的绿底能一直挂着,看着像"选中了没选的内容")。
// 动一下 opacity 是能触发重绘里最轻的:0.999 肉眼无差,不动布局、不动滚动位置。
function repaintSelection(el: HTMLElement | null) {
  if (!el) return;
  el.style.opacity = "0.999";
  requestAnimationFrame(() => { el.style.opacity = ""; });
}

// 选中消息文本后浮出的快捷工具条:复制 / 贴到输入框。只在消息区(timeline)内的选区触发。
// "贴到输入框"发全局事件,由当前会话的 Composer 接住,插成一个引用 chip(见 Composer.insertSnippetChip)。
function SelectionActions({ containerRef }: { containerRef: React.RefObject<HTMLDivElement> }) {
  const { t } = useTranslation();
  const [box, setBox] = useState<{ x: number; y: number; text: string; ts: number } | null>(null);
  useEffect(() => {
    let anchorCell: HTMLElement | null = null; // 本次划选起手所在的表格单元格(在其外起手则 null)
    const onSelChange = () => { if (anchorCell) clampSelToCell(anchorCell); };
    const onUp = () => {
      const sel = window.getSelection();
      const text = sel?.toString() ?? "";
      const cont = containerRef.current;
      anchorCell = null;
      if (!text.trim() || !sel || !sel.rangeCount || !cont || !cont.contains(sel.anchorNode)) { setBox(null); return; }
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (!r.width && !r.height) { setBox(null); return; }
      const start = sel.getRangeAt(0).startContainer;
      const ts = Number((start instanceof Element ? start : start.parentElement)?.closest<HTMLElement>("[data-ts]")?.dataset.ts || 0);
      setBox({ ts, x: r.left + r.width / 2, y: r.top - 8, text });
    };
    // 新一次划选前先手动清掉旧选区:.app 是 user-select:none、正文是一块块 user-select:text 的"孤岛"
    // (styles.css 末尾),WKWebView 在跨孤岛重新划选时不会重绘旧孤岛,旧的蓝底会一直留在屏幕上。
    // 光 removeAllRanges 不够,还得 repaintSelection 逼它真把那块重画掉。
    // 编辑区排除:那里的光标/输入法状态由 Composer 自己维护,别去动。
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest?.(".selection-toolbar")) return;
      setBox(null);
      if (!t?.closest?.('.editor, input, textarea, [contenteditable="true"]')) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) { sel.removeAllRanges(); repaintSelection(containerRef.current); }
      }
      const cont = containerRef.current;
      anchorCell = t && cont?.contains(t) ? cellOf(t) : null;
    };
    // 一滚就收:工具条是 fixed,坐标在划选那一刻按视口算死了,页面往下走它就悬在别的字上面。
    // capture 阶段:scroll 不冒泡到 document,只有捕获才收得到消息区那个滚动容器的。
    // 划到边缘触发自动滚动时它也会关掉,但那一下 mouseup 还没发生,box 本来就是 null,没影响。
    const onScroll = () => setBox(null);
    // ⌘C 也走 selectionClip:默认复制的纯文本丢列表符号和缩进,HTML 带着引用块外壳(见 lib/selclip)
    const onCopy = (e: ClipboardEvent) => {
      const sel = window.getSelection(), cont = containerRef.current;
      if (!e.clipboardData || !sel?.rangeCount || !cont?.contains(sel.anchorNode)) return;
      const clip = selectionClip(sel.getRangeAt(0));
      if (!clip) return;
      e.preventDefault();
      e.clipboardData.setData("text/plain", clip.text);
      e.clipboardData.setData("text/html", clip.html);
    };
    document.addEventListener("copy", onCopy);
    document.addEventListener("mouseup", onUp);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("selectionchange", onSelChange);
    document.addEventListener("scroll", onScroll, true);
    return () => { document.removeEventListener("copy", onCopy); document.removeEventListener("mouseup", onUp); document.removeEventListener("mousedown", onDown); document.removeEventListener("selectionchange", onSelChange); document.removeEventListener("scroll", onScroll, true); };
  }, [containerRef]);
  if (!box) return null;
  return createPortal(
    <div className="selection-toolbar" style={{ left: box.x, top: box.y }}>
      <button onMouseDown={(e) => { e.preventDefault(); copySelection(box.text); setBox(null); }}><Copy size={12} /> {t("复制")}</button>
      <button onMouseDown={(e) => { e.preventDefault(); window.dispatchEvent(new CustomEvent("cc-insert-snippet", { detail: { text: box.text } }));
        window.getSelection()?.removeAllRanges(); repaintSelection(containerRef.current); setBox(null); }}>{t("贴到输入框")}</button>
      <button onMouseDown={(e) => { e.preventDefault(); quoteToComposer({ text: box.text, ts: box.ts, from: t("引用") + (box.ts ? " " + fmtClock(box.ts) : "") });
        window.getSelection()?.removeAllRanges(); repaintSelection(containerRef.current); setBox(null); }}><Reply size={12} /> {t("引用")}</button>
    </div>, document.body);
}

// 代码块(```fenced```):右上角挂一个复制按钮。取文本不从 React children 里凑
// (那些已经过 Linkify 拆成一堆 PathToken 了),直接读渲染出来的 <code> 的 textContent —— 所见即所得。
// 递归摊平 ReactNode 的纯文本,用来判断代码块是不是空的
function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  // 模型偶尔甩出一个空 ``` 围栏,照渲就是一条莫名其妙的黑色横条 —— 空块直接不渲染
  if (!textOf(children).trim()) return null;
  const copy = () => {
    const text = ref.current?.querySelector("code")?.textContent ?? "";
    copyText(text).then((ok) => { if (ok) { setCopied(true); window.setTimeout(() => setCopied(false), 1500); } });
  };
  return (
    // 外层 wrap 只管悬停显形。按钮在 <pre> 里会跟着横向滚走,换来的是不挡字;放外层 float 会让整个代码块窄一截
    <div className="code-block-wrap" data-language={
      isValidElement<{ className?: string }>(children)
        ? children.props.className?.match(/\blanguage-([\w.+#-]{1,24})\b/)?.[1]
        : undefined
    }>
      {/* mousedown(而非 click):窗口未聚焦时首次 click 不派发,要点两次;stopPropagation 防止点复制把详情抽屉一起点开 */}
      {/* 按钮放进 <pre> 里当第一个子元素、float 到右上角:代码首行绕开它,不再盖住字挡拖选(首行比整块还宽时照样从按钮底下穿过,按钮靠 z-index 压在字上) */}
      <pre ref={ref} className="code-block">
        <button className="code-copy" title={t("复制")} onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); copy(); }}>
          {copied ? <><Check size={12} /> {t("已复制")}</> : <><Copy size={12} /> {t("复制")}</>}
        </button>
        {children}
      </pre>
    </div>
  );
}

// 引用块(> 开头的段落,agent 常拿它包邮件正文):右上角挂复制按钮,复制的是块里的内容。
// 走划选复制同一套转换(lib/selclip):HTML 去掉引用竖线、保留列表;纯文本带 1. / - 和缩进。
function QuoteBlock({ children }: { children?: ReactNode }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLQuoteElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!ref.current) return;
    const c = ref.current.cloneNode(true) as HTMLElement;
    const text = clipText(c);
    writeClip({ text, html: clipHtml(c) }).then((ok) => { if (ok) { setCopied(true); window.setTimeout(() => setCopied(false), 1500); } });
  };
  return (
    <div className="md-quote-wrap">
      {/* mousedown 而非 click:窗口未聚焦时首次 click 不派发,要点两次 */}
      <button className="code-copy" title={t("复制")} onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); copy(); }}>
        {copied ? <><Check size={12} /> {t("已复制")}</> : <><Copy size={12} /> {t("复制")}</>}
      </button>
      <blockquote ref={ref}>{children}</blockquote>
    </div>
  );
}

// 表格:右上角挂一个复制按钮,单独复制这一张表。
// text/html 给飞书/Word/Excel(粘过去还是表格),text/plain 用 TSV —— 没有 HTML 通道时
// (纯文本编辑器)也还能按列对齐;Markdown 管道表在那些地方反而更难读。
function TableBlock({ children }: { children?: ReactNode }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const tb = ref.current?.querySelector("table");
    if (!tb) return;
    const tsv = [...tb.rows].map((r) => [...r.cells].map((c) => c.innerText.replace(/\s+/g, " ").trim()).join("\t")).join("\n");
    copyRich(tb, tsv).then((ok) => { if (ok) { setCopied(true); window.setTimeout(() => setCopied(false), 1500); } });
  };
  return (
    // 按钮放在不滚动的外层(和代码块 .code-block-wrap 同一套路)——
    // <table> 自己带 overflow-x,塞进去的话横向滚表格时按钮会跟着跑出视野
    <div className="md-table-wrap" ref={ref}>
      {/* mousedown 而非 click:窗口未聚焦时首次 click 不派发,要点两次 */}
      <button className="code-copy" title={t("复制表格")} onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); copy(); }}>
        {copied ? <><Check size={12} /> {t("已复制")}</> : <><Copy size={12} /> {t("复制表格")}</>}
      </button>
      <table>{children}</table>
    </div>
  );
}

// 回复里的 ![](/tmp/x.png):webview 把 /tmp/x.png 当成 app 自己的站内路径,必然破图。
// 本地路径(绝对 / 相对 cwd)读盘转 data URL;SSH 会话先读远端(sidecar 的 ssh_file_read + bin),
// 远端没有再试本机。都读不到(文件已删、超 8MB)保持原 src。
function LocalImg({ src, alt, cwd }: { src?: string; alt?: string; cwd: string }) {
  const ssh = useContext(SshCtx);
  const [url, setUrl] = useState<string>();
  const path = src && !/^(https?:|data:|blob:|asset:|\/\/)/i.test(src) && isImg(src.split(/[?#]/)[0])
    ? decodeURI(src.replace(/^file:\/\//, "").split(/[?#]/)[0]) : null;
  const sid = ssh?.sid;
  useEffect(() => {
    if (!path) return;
    let alive = true;
    const abs = path.startsWith("/") ? path : `${cwd.replace(/\/$/, "")}/${path}`;
    const local = () => invoke<string>("read_file_b64", { path: abs }).then((b) => alive && setUrl(dataUrl(abs, b))).catch(() => {});
    if (sid) remoteCall<{ content: string }>({ type: "ssh_file_read", sessionId: sid, path, bin: true }).then((r) => alive && setUrl(dataUrl(path, r.content)), local);
    else local();
    return () => { alive = false; };
  }, [path, cwd, sid]);
  return <img src={url ?? src} alt={alt} />;
}

// 链接走系统浏览器,别让 webview 自己导航到外链(会把整个 app 界面顶掉)。code/链接里的路径也点击弹出菜单。
export function makeMdComponents(cwd: string) {
  return {
    table: ({ children }: { children?: ReactNode }) => <TableBlock>{children}</TableBlock>,
    a: ({ href, children, node }: { href?: string; children?: ReactNode; node?: { properties: Record<string, unknown> } }) => {
      if (!href) return <>{children}</>;
      if (node?.properties.dataFileCitation) {
        return <PathToken raw={decodeMarkdownPath(href)} cwd={cwd} isUrl={false} label={children} />;
      }
      // Explicit directory links should open the folder, not select it in its parent.
      if (!node?.properties.dataProsePath && /^\/(?!\/)/.test(href) && href.endsWith("/")) {
        const path = decodeMarkdownPath(href);
        if (!path.startsWith("//") && !/[\x00-\x1f\x7f\\]/.test(path)) {
          return <span className="path-token" role="button" tabIndex={0} title={path}
            onMouseDown={e => e.stopPropagation()}
            onClick={e => {
              e.stopPropagation();
              if (window.getSelection()?.isCollapsed !== false) revealPath(path, cwd);
            }}
            onKeyDown={e => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault(); e.stopPropagation(); revealPath(path, cwd);
            }}><span className="path-token-label">{children}</span></span>;
        }
      }
      const { url, rest } = splitAutoLink(href, children);
      const isUrl = /^(https?:\/\/|mailto:)/i.test(url);
      const isPath = !node?.properties.dataProsePath && !webHref(url, isUrl) && !/^(?:[a-z][\w+.-]*:|#|\/\/)/i.test(url);
      return <><PathToken raw={isPath ? decodeMarkdownPath(url) : url} cwd={cwd} isUrl={isUrl} label={isPath ? children : undefined} />{rest}</>;
    },
    code: ({ children }: { children?: ReactNode }) => {
      const text = String(children ?? "");
      // 整段 code 就是一条带空格的路径(`~/Obsidian Vault/关于我.md`):按空格切会只认到空格前。
      // 判据:单行、以 / 或 ~/ 开头,空格后每一截都带 / 或扩展名、不以 - 开头(排除 `/bin/ls -la` 这类命令)。
      const t = text.trim();
      if (/^(?:\/|~\/)[^\n<>"'`]*\s/.test(t) && t.split(/\s+/).slice(1).every((p) => !p.startsWith("-") && /\/|\.\w+$/.test(p)))
        return <code><PathToken raw={t} cwd={cwd} isUrl={false} /></code>;
      return <code><Linkify text={text} cwd={cwd} /></code>;
    },
    pre: ({ children }: { children?: ReactNode }) => <CodeBlock>{children}</CodeBlock>,
    blockquote: ({ children }: { children?: ReactNode }) => <QuoteBlock>{children}</QuoteBlock>,
    img: ({ src, alt }: { src?: string; alt?: string }) => <LocalImg src={src} alt={alt} cwd={cwd} />,
  };
}

// 下一步建议 chips。左键直接发;右键把 chip 加入/移出多选,选过之后左键也改成切换,
// 「发送所选」把按选择顺序编号的多条合成一条消息发出。
function NextChips({ steps, past, withCtx, send }: { steps: string[]; past: boolean; withCtx: (s: string) => string; send: (text: string) => void }) {
  const { t } = useTranslation();
  const [sel, setSel] = useState<number[]>([]);
  const toggle = (i: number) => setSel((a) => a.includes(i) ? a.filter((x) => x !== i) : [...a, i]);
  const submit = () => {
    const picked = sel.map((i) => steps[i]).filter(Boolean);
    if (!picked.length) return;
    send(withCtx(picked.length === 1 ? picked[0] : `${t("请依次完成下面几件事：")}\n${picked.map((s, i) => `${i + 1}. ${s}`).join("\n")}`));
    setSel([]);
  };
  return <div className={`next-chips${past ? " past" : ""}`}>
    {steps.map((s, i) => (
      <button key={i} className={`next-chip${sel.includes(i) ? " sel" : ""}`}
        title={sel.length ? t("点击切换选中") : past ? t("接着那轮发送：{{text}}（右键多选）", { text: s }) : t("发送：{{text}}（右键多选）", { text: s })}
        onContextMenu={(e) => { e.preventDefault(); toggle(i); }}
        onMouseDown={(e) => { if (e.button !== 0) return; e.preventDefault(); if (sel.length) toggle(i); else send(withCtx(s)); }}>{sel.includes(i) && <Check size={11} />}{s}</button>
    ))}
    {sel.length > 0 && <>
      <button className="next-chip go" onMouseDown={pick(submit)}>{t("发送所选 ({{n}})", { n: sel.length })}</button>
      <button className="next-chip" onMouseDown={pick(() => setSel([]))}>{t("取消")}</button>
    </>}
  </div>;
}

// 菜单项:只认左键,且 preventDefault 掉默认的焦点转移(见 SSH 菜单处的注释)
const pick = (fn: () => void) => (e: React.MouseEvent) => { if (e.button !== 0) return; e.preventDefault(); fn(); };

// WKWebView 复用 .timeline 这个滚动层,"编程式"改 scrollTop 常常不触发重绘 —— 内容其实已经在、
// 滚动条也到位了,却停在一片空白,要手动滚一下(产生真实滚动事件)才上色。
// 做法:下一帧真实滚 1px,再下一帧钉回目标位,等价于替用户滚了一下。到顶时改成往下滚,保证真有位移。
// 两次位移必须分在两帧 —— 同一帧内滚开又滚回,合成时看到的净位移是 0,等于没滚过,照样不重绘
// (原来两句写在一个 rAF 里,所以有的路径补了这一脚还是白)。
// 凡是编程式跳转滚动位置的地方都得跟一脚 —— 漏掉哪条路径,哪条路径就白屏(切会话、往前翻历史、
// 回到底部、历史回放都踩过)。返回取消器。
// ok 两帧各查一次:用户的手指/触控板每帧都在发滚动事件,只在第一帧查的话,"第一帧还贴着底、
// 第二帧人已经翻上去了"这个窗口每次滚动都会撞上 —— 第二帧那句无条件的 scrollTop=底 就把人拽回底部,
// 拽回去又让跟随重新亮起,下一块流式内容再拽一次,看着就是气泡不停上下抖。
// mark:通知调用方"接下来这一下 scrollTop 是我们自己写的",别把它当成用户在滚(见 markProg)。
const pokeRepaint = (el: HTMLElement, top: () => number, ok: () => boolean = () => true, mark: () => void = () => {}) => {
  // 滚 1px 会让整条时间线(尤其贴底的最后一个气泡)跟着位移一帧,看着就是"抖一下"。
  // 同帧给容器反向挪 1px 抵消:滚动位置照变(重绘要的是它),画面不动。每个出口都要清掉 transform。
  const unshift = () => { el.style.transform = ""; };
  let raf = requestAnimationFrame(() => {
    if (!ok()) return;
    mark();
    const d = el.scrollTop > 0 ? -1 : 1;
    el.scrollTop += d;
    el.style.transform = `translateY(${d}px)`;
    raf = requestAnimationFrame(() => { unshift(); if (!ok()) return; mark(); el.scrollTop = top(); });
  });
  return () => { cancelAnimationFrame(raf); unshift(); };
};

// 每个会话的浏览位置。只活在内存里 —— 关掉 ChatCode 就忘,重开一律回到最新消息。
// ts/off 是"视口顶那一行是谁、离视口顶多远":光记 scrollTop 不够,人在别的会话时这边可能还在长新消息,
// 窗口化渲染(histCap)会把更早的回合挤出去,同一个 scrollTop 就指到别的内容上了。按行对齐才稳。
// stick=true(当时就贴着底)不恢复位置,直接回到底 —— 那才是用户想看的"最新"。
type ScrollPos = { top: number; cap: number; stick: boolean; ts: number; off: number };
const scrollMem = new Map<string, ScrollPos>();

export function Chat({ session, onToggleInfo, onSearch, onShowTurn, onOpenSettings }: { session: Session; onToggleInfo: (tab?: "project" | "branches" | "files") => void; onSearch: () => void; onShowTurn: (anchor: number) => void; onOpenSettings: (tab?: string) => void }) {
  const { t } = useTranslation();
  const { state, respondPermission, sshReconnect, sshClose, configureSsh, chooseResume, bindProjectDir, requestGitInfo, runTerminal, listSshHosts, sendMessage, enqueuePending, loadOlderHistory } = useStore();
  const bottomRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const favIds = useFavoriteIds();
  const stick = useRef(true); // 是否跟随底部:运行中往上翻历史时不该被新消息拽回去
  // 编程式滚动的时刻 + 上一次的 scrollTop。判"用户是不是在往上翻"要靠这两个:
  // 钉底、重绘补的那 1px、切会话恢复位置都会发 scroll 事件,拿它们当用户意图会把跟随状态搅乱。
  const progAt = useRef(0);
  const lastTop = useRef(0);
  const markProg = () => { progAt.current = performance.now(); };
  const [showSshConfig, setShowSshConfig] = useState(false);
  const [showCommit, setShowCommit] = useState(false); // 顶栏 commit 弹窗
  const [showGitMap, setShowGitMap] = useState(false); // 顶栏 关联 Git 仓库弹窗(本地非 git 目录时)
  const [sshPick, setSshPick] = useState(false); // 目录栏 ▾:本地 / SSH 主机切换菜单
  const [directoryBar, setDirectoryBar] = useState<HTMLDivElement | null>(null);
  const [bindDir, setBindDir] = useState<string | null>(null); // 闲聊会话选了目录、待确认(有历史会重开上下文)
  const [pushing, setPushing] = useState(false); // 顶栏 push/pull 进行中:禁二次点击 + 菊花
  const [committing, setCommitting] = useState(false); // 顶栏 commit 进行中:同上,和 push 一套观感
  const [showJump, setShowJump] = useState(false); // 往上滚一定距离后,右下角显示"回到底部"
  // 整条时间线切回合。这里 memo 不是为了省 groupTurns 那点 O(n) —— 是为了保住每一轮 items 数组的引用:
  // 重渲染很多来自跟 timeline 无关的东西(用量条 15s、git 状态 15s、跑秒 1s、hover、切设置),
  // 那些时候 timeline 没变,下游按 [items] memo 的活(usedSkillsMcp / usedMemories)就全能跳过。
  // 每次重建数组的话它们的依赖永远是新引用,写了 memo 也不命中。
  const turns = useMemo(() => groupTurns(session.timeline), [session.timeline]);
  // 后台任务条钉在输入框上方,新一轮在跑时也看得到。任务清单按 SDK 电平列,扫整条时间线补标题
  // (前几轮起的任务也算)。只在有后台任务时扫,平时不碰 timeline。
  // 常驻服务(见 store 的 blockingBg)照样列在 bar 上,但不算「在等」:卡片不进等待态,文案也换成「不影响继续对话」。
  const idleNow = session.status !== "running";
  const waitingBg = idleNow && (!!session.bgWait || blockingBg(session).length > 0);
  const showBg = (session.bgTasks?.length ?? 0) > 0;
  const liveTasks = useMemo(() => {
    if (!showBg) return [];
    const svc = new Set(session.bgServices ?? []);
    const watch = new Set(session.bgWatch ?? []);
    const sum = session.bgSummary ?? {};
    return liveBgTasks(session.timeline, session.bgTasks ?? [], t).map((k) =>
      svc.has(k.id) || sum[k.id] ? { ...k, ...(svc.has(k.id) ? { service: true, ...(watch.has(k.id) ? { watch: true } : {}) } : {}), ...(sum[k.id] ? { summary: sum[k.id] } : {}) } : k);
  }, [showBg, session.timeline, session.bgTasks, session.bgServices, session.bgWatch, session.bgSummary, t]);
  // 登录失效条的「重发」:只挂在最后一轮。走 ref 转一手,传给 memo 卡片的是永远不变的同一个函数 ——
  // 直接传现造的箭头函数,最后那张卡每次渲染都会被顶掉重渲。
  const claudeCredAt = state.auth?.claude?.credAt ?? 0;
  const resendRef = useRef<() => void>(() => {});
  const onResendLast = useCallback(() => resendRef.current(), []);
  // 授权回调:每张卡片都收这个 prop。留在下面那个 IIFE 里的话每次渲染都是新函数,
  // AgentTurnCard 的 memo 直接失效(props 不等)。
  const onPerm = useCallback<OnPermission>((rid, b, msg, remember) => respondPermission(session.id, rid, b, msg, remember), [session.id, respondPermission]);
  // 长会话滚动卡顿:整条历史全渲染时 DOM 上万节点,WKWebView 每帧重排扛不住。
  // 只渲染最近 N 个回合,顶部"加载更早消息"按需往前翻。
  const HIST_STEP = 30;
  const [histCap, setHistCap] = useState(() => scrollMem.get(session.id)?.cap ?? HIST_STEP);
  const capRef = useRef(histCap); capRef.current = histCap; // 滚动回调里要读当前值,又不想把它进依赖
  // 切会话:在渲染期就把窗口大小调回上次那档(<Chat> 没有 key,不会重新挂载)。
  // 放 useEffect 里会先按 30 条渲染一帧、再撑开重排,恢复位置就落在一个中间态的 scrollHeight 上。
  const lastId = useRef(session.id);
  const pendingRestore = useRef<ScrollPos | null>(null);
  // 本地回合翻完了、要等 sidecar 送更早一段:到货后再撑开窗口(见下面 [turns.length] 那个 effect)
  const [olderWant, setOlderWant] = useState(false);
  // 窗口下沿。平时 null = 贴着最新一轮;搜索跳到很早的消息时停在目标附近,只渲染那一截,
  // 否则得把目标到最新之间几百轮一次全渲染出来(实测 590 轮前的消息要卡 8 秒)。底部给「回到最新」
  const [viewEnd, setViewEnd] = useState<number | null>(null);
  if (lastId.current !== session.id) {
    lastId.current = session.id;
    setOlderWant(false);
    setViewEnd(null);
    const saved = scrollMem.get(session.id);
    setHistCap(saved?.cap ?? HIST_STEP);
    pendingRestore.current = saved ?? null;
  }
  // 往前翻会在顶部插入内容,把滚动位置往下顶;记住加载前的 scrollHeight,渲染后原地补回
  const histRestore = useRef<{ h: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = timelineRef.current, p = histRestore.current;
    if (el && p) {
      const target = el.scrollHeight - p.h + p.top;
      markProg(); el.scrollTop = target;
      histRestore.current = null;
      // 少了这一脚就是"点了加载更早,聊天区整片空白":内容和滚动条都对,WKWebView 就是不上色
      pokeRepaint(el, () => target, undefined, markProg);
    }
  }, [histCap]);
  // 更早一段到货:timeline 前面多了几十轮,但窗口还是那么大,画面没动。这时量好位置再撑开窗口,
  // 插到顶上的内容由上面那个 [histCap] effect 原地补回滚动位置 —— 点按钮时就量的话,
  // 等待期间用户滚过就补错了。
  useLayoutEffect(() => {
    if (!olderWant) return;
    setOlderWant(false);
    const el = timelineRef.current;
    if (el) histRestore.current = { h: el.scrollHeight, top: el.scrollTop };
    setHistCap((c) => c + HIST_STEP);
  }, [turns.length]);
  // 回包丢了就等不到上面那一下:12s 后撤掉「正在加载」,按钮回到可点,再点会重发(store 那边 10s 放行)
  useEffect(() => {
    if (!olderWant) return;
    const t = setTimeout(() => setOlderWant(false), 12_000);
    return () => clearTimeout(t);
  }, [olderWant]);
  // 搜索面板点结果:切到会话后要滚到那条消息。ts 由搜索结果给(ISO → 毫秒),命中的可能是
  // 工具调用这种没有独立行的条目,所以取"不晚于它的最后一行"——落到所在回合的卡片上。
  const [focusTs, setFocusTs] = useState<number | null>(null);
  // 多选转发:picked = 选中消息的 ts(null = 不在多选模式)。pickables 每次渲染时由气泡行登记 ts → 标签+正文,
  // 点行勾选、转发时按 ts 取,不用把整段正文塞进 DOM 属性。切会话就退出多选。
  const [picked, setPicked] = useState<Set<number> | null>(null);
  const pickables = useRef(new Map<number, PickItem>());
  const [share, setShare] = useState<ShareItem[] | null>(null); // 分享图弹窗:单条(气泡下方「分享」)或多选的几条
  useEffect(() => { setPicked(null); }, [session.id]);
  useEffect(() => {
    if (!picked) return;
    const on = (e: KeyboardEvent) => { if (e.key === "Escape") setPicked(null); };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [!!picked]); // eslint-disable-line react-hooks/exhaustive-deps
  const startPick = (ts: number) => setPicked(new Set([ts]));
  // 多选模式下点气泡行 = 勾选/取消。捕获阶段拦下,行里的链接、按钮、划选都不触发
  const pickCapture = (e: React.MouseEvent) => {
    if (!picked) return;
    const row = (e.target as HTMLElement).closest<HTMLElement>(".msg-row[data-pick]");
    if (!row) return;
    e.preventDefault(); e.stopPropagation();
    if (e.type !== "mousedown" || e.button !== 0) return;
    const ts = Number(row.dataset.ts);
    setPicked((p) => { const n = new Set(p); n.has(ts) ? n.delete(ts) : n.add(ts); return n; });
  };
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent).detail; if (d?.id === session.id && d.ts) { pendingFocus = null; setFocusTs(d.ts); } };
    if (pendingFocus?.id === session.id) { setFocusTs(pendingFocus.ts); pendingFocus = null; }
    window.addEventListener("cc-focus-msg", on);
    return () => window.removeEventListener("cc-focus-msg", on);
  }, [session.id]);
  useLayoutEffect(() => {
    if (focusTs == null) return;
    const el = timelineRef.current; if (!el) return;
    const rows = [...el.querySelectorAll<HTMLElement>("[data-ts]")];
    if (!rows.length) return;                                   // 历史还在回放,等下次渲染
    const firstTs = (g: Turn) => ("user" in g ? g.user : "solo" in g ? g.solo : g.agent[0])?.ts ?? 0;
    let gi = -1;
    for (let i = 0; i < turns.length; i++) { if (firstTs(turns[i]) <= focusTs) gi = i; else break; }
    // 窗口停在中间(上次跳转留下的)、目标却在窗口之后:只看已渲染行会落到窗口最后一行。先把窗口挪过去
    if (viewEnd != null && gi >= Math.min(viewEnd, turns.length)) {
      histRestore.current = null; stick.current = false;
      const need = turns.length - gi + 2;
      if (need > HIST_STEP * 2) { setViewEnd(gi + HIST_STEP); setHistCap(HIST_STEP + 2); }
      else { setViewEnd(null); setHistCap(Math.max(HIST_STEP, need)); }
      return;
    }
    let hit: HTMLElement | null = null;
    for (const r of rows) { if (+(r.dataset.ts ?? 0) <= focusTs) hit = r; else break; }
    if (!hit) {                                                 // 目标比渲染窗口最早那行还早:往前多翻一页再试
      // 上界用 timeline 长度(回合数一定不超过它),翻到头还没找到就停在第一行,不空转
      // 目标已在本地 timeline 里:直接算出它在第几组,窗口一步撑到那儿(多留 2 组上文)。
      // 一页页 +30 地撑,每撑一次整页重渲染一遍,跳到几百轮前要十几秒
      // 比本地最早一组还早:先让 sidecar 一次送到那一刻为止(untilTs),别先把本地几百组全渲染一遍。
      // 到货后 timeline 变长,这个 effect 会再跑
      if (gi < 0 && session.histMore) { loadOlderHistory(session.id, focusTs); return; }
      const need = Math.min(turns.length, gi < 0 ? turns.length : turns.length - gi + 2);
      // 离最新太远:窗口整个挪过去,只渲染目标前 2 组 + 后 HIST_STEP 组
      if (gi >= 0 && need > HIST_STEP * 2) { histRestore.current = null; setViewEnd(gi + HIST_STEP); setHistCap(HIST_STEP + 2); return; }
      if (histCap < need) { histRestore.current = null; setHistCap(need); return; }
      hit = rows[0];
    }
    stick.current = false;                                      // 别让"跟随底部"把视图又拽回去
    markProg(); hit.scrollIntoView({ block: "center" });
    // scrollIntoView 同样是编程式跳转,同样不保证重绘。落点得先读出来再传给 pokeRepaint ——
    // 它是在下一帧、"先滚 1px"之后才求值 top(),那时 el.scrollTop 已经被自己挪过了。
    const landed = el.scrollTop;
    pokeRepaint(el, () => landed, undefined, markProg);
    hit.classList.add("msg-focus");
    setTimeout(() => hit?.classList.remove("msg-focus"), 2200);
    setFocusTs(null);
  }, [focusTs, session.timeline.length, histCap, turns.length, session.histMore, viewEnd]);
  // 命令跑完(terminal_result)会自动刷新 git_info:push 成功则 ahead 归 0、按钮消失;失败则复位可再点。
  // commit 同理(成功后工作区干净、按钮消失),所以两个菊花共用这一处停表,不各自计时。
  useEffect(() => { setPushing(false); setCommitting(false); }, [state.git[session.id]]);
  // 手动往上滑 = 想看历史,松开跟随;自己滑回底部附近(80px 内)再恢复跟随。
  //
  // 光看"离底多远"不够:流式回复时内容每帧都在长,用户往上滑的那几十像素常常还在 80px 以内,
  // 于是跟随没断,下一帧又被钉回底 —— 滑一点、被拽回、再滑一点,就是用户说的气泡上下抖。
  // 所以改成先看方向:scrollTop 变小 = 人在往上翻,立刻断开跟随,不管离底多近。
  // 前提是能分清这一下是谁滚的 —— 钉底/补重绘那 1px/恢复位置都会发 scroll 事件,
  // 尤其那 1px 是**往上**的,不排除掉就等于每次重绘都在替用户"往上翻"。
  const onTimelineScroll = () => {
    const el = timelineRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const prog = performance.now() - progAt.current < 150; // 这一下是我们自己滚的,不代表用户意图
    if (!prog) {
      if (el.scrollTop < lastTop.current - 1) stick.current = false;
      else if (dist < 80) stick.current = true;
    }
    lastTop.current = el.scrollTop;
    setShowJump(dist > 300);        // 离底 300px 以上,显示回到底部按钮
    rememberPos(el);
  };
  // 记下当前浏览位置(切走再切回来接着看)。锚点用 elementFromPoint 取视口顶那一行:
  // O(1),不像 querySelectorAll 那样每次滚动都去遍历上千行。
  const rememberPos = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const row = document.elementFromPoint(r.left + 8, r.top + 2)?.closest<HTMLElement>("[data-ts]");
    scrollMem.set(session.id, {
      top: el.scrollTop, cap: capRef.current, stick: stick.current,
      ts: row ? +(row.dataset.ts ?? 0) : 0,
      off: row ? row.getBoundingClientRect().top - r.top : 0, // 该行相对视口顶的偏移(通常为负)
    });
  };
  // 回到底部也是"编程式跳转",同样要补 pokeRepaint —— 少了它就是点完一片空白、滚动条还在,
  // 得发条消息触发重渲染才上色(切会话、往前翻历史踩过同一个坑,见 pokeRepaint 注释)。
  const jumpBottom = () => {
    const el = timelineRef.current;
    stick.current = true;
    // 窗口停在中间(搜索跳转)时,「最新」不在 DOM 里:先挪回去,渲染完由下面的 effect 钉底
    if (viewEnd != null) { setViewEnd(null); setHistCap(HIST_STEP); setShowJump(false); return; }
    if (el) pinBottom(el);
    setShowJump(false);
  };
  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (viewEnd == null && stick.current && el) pinBottom(el);
  }, [viewEnd]);
  // 所有「编程式钉到底部」都走这儿:钉完必须补重绘那一脚,少一处那一处就白屏。
  // 同一时刻只留一个待执行的 poke —— ResizeObserver 在流式回复时每帧都会叫好几次,
  // 不去重就攒出一堆 rAF 做同一件事。
  // live=true(流式增长/历史回放这类"连续钉底"):这一脚要延到静默 150ms 之后再补。
  // 每次增量都立刻补的话,pokeRepaint 的"先滚 1px 再滚回"每帧来一遍 —— 正在工作的气泡
  // 一旦长到 max-height 封顶、不再变高,这 1px 就成了画面上唯一的位移,看着就是气泡持续抖动。
  // 而且内容还在长的时候 webview 本来就在重绘,这一脚本就多余,只有停下来那一刻才需要。
  const pokeRaf = useRef<() => void>(() => {});
  const pokeTimer = useRef(0);
  const cancelPoke = () => { clearTimeout(pokeTimer.current); pokeRaf.current(); pokeRaf.current = () => {}; };
  const pinBottom = (el: HTMLElement, live = false) => {
    const before = el.scrollTop;
    markProg(); el.scrollTop = el.scrollHeight;
    // 连续钉底时位置根本没挪(气泡已封顶、新内容只在活流里滚,scrollHeight 不变):没发生编程式跳转
    // 就不会白屏,补那一脚纯属多余 —— 而且它就是画面上唯一的位移。光靠上面的 150ms 静默不够:
    // 流式输出一顿一顿的,每顿超过 150ms 就抖一下,工作中的气泡看着就是一直在微微颤。
    // 已排着的那一脚(前面真挪过)不取消,照常补。
    if (live && Math.abs(el.scrollTop - before) < 1) return cancelPoke;
    cancelPoke();
    // ok 守卫:这一脚落在下一帧,期间用户已手动往上翻(stick=false)就别硬拽回底部
    const poke = () => { pokeRaf.current = pokeRepaint(el, () => el.scrollHeight, () => stick.current, markProg); };
    if (live) pokeTimer.current = window.setTimeout(poke, 150);
    else poke();
    return cancelPoke;
  };
  // 切会话:同步(paint 前)定位。有上次的浏览位置就回到那儿,没有(或当时就贴着底)才钉到底。
  // 之前用 useEffect + sentinel.scrollIntoView 有两个毛病:① useEffect 在 paint 之后跑,
  // 浏览器已经先把 .timeline 这个复用 DOM 的 scrollTop 恢复到一个略偏的位置、闪一下;
  // ② scrollIntoView 对准的是零高 sentinel,而 .timeline 有 12px 底部 padding,会停在离底还差一点的地方。
  // 直接 scrollTop = scrollHeight 落点精确,useLayoutEffect 保证在 paint 前完成,不闪不偏。
  useLayoutEffect(() => {
    const el = timelineRef.current;
    const p = pendingRestore.current;
    pendingRestore.current = null;
    if (!el) return;
    // 锚行还在就按它对齐(离开期间长出的新消息不会把位置带偏);找不到才退回死记的 scrollTop。
    const row = p?.ts ? el.querySelector<HTMLElement>(`[data-ts="${p.ts}"]`) : null;
    // 锚行没了、历史又还在回放中 → 这会儿的 scrollHeight 还不作数,别拿旧数字硬定位,老实回底部。
    if (p && !p.stick && (row || !session.loadingHistory)) {
      stick.current = false;
      const top = row
        ? el.scrollTop + (row.getBoundingClientRect().top - el.getBoundingClientRect().top) - p.off
        : p.top;
      const landed = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight));
      markProg(); el.scrollTop = landed;
      setShowJump(el.scrollHeight - landed - el.clientHeight > 300);
      // 守卫用"落点没被别人挪过",不能用 stick —— 恢复的位置若正好离底 80px 内,
      // 紧跟着的 scroll 事件会把 stick 置回 true,拿 stick 当条件就会把这一脚重绘跳过去(白屏)。
      return pokeRepaint(el, () => landed, () => Math.abs(el.scrollTop - landed) < 2, markProg);
    }
    stick.current = true;
    setShowJump(false);
    return pinBottom(el);
  }, [session.id]);
  // 历史是切过来之后分批回放进来的,钉底发生在这儿、不在上面那个切会话的 effect 里 ——
  // 这条路径以前没补重绘那一脚,所以每次切到还没加载过的会话都是"滚动条对、内容一片空白"。
  useEffect(() => {
    const el = timelineRef.current;
    if (stick.current && el) pinBottom(el, true);
  }, [session.timeline]);
  // 流式回复时 agent 卡片高度是"逐帧长大"的(markdown/工具卡/图片异步撑高),单靠 timeline 变更的 effect
  // 在那一拍 paint 时高度还没长完就钉不到真底,用户得手动往下拉。用 ResizeObserver 盯每个子元素的尺寸变化,
  // 只要还在跟随底部就实时钉回底 —— 覆盖所有增长来源。MutationObserver 保持被观察的子元素集随行增删同步。
  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    const pin = () => { if (stick.current) pinBottom(el, true); };
    const ro = new ResizeObserver(pin);
    const sync = () => { ro.disconnect(); for (const c of el.children) ro.observe(c); };
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(el, { childList: true });
    return () => { ro.disconnect(); mo.disconnect(); };
  }, [session.id]);
  // 发消息/重开会话(idle→running)那一刻:即便之前往上翻过(stick=false),也重新贴底并恢复跟随,
  // 保证"发出后 agent 一开口就自动滚到能看见回复",不用手动下拉。
  const prevStatus = useRef(session.status);
  useEffect(() => {
    if (session.status === "running" && prevStatus.current !== "running") {
      stick.current = true;
      const el = timelineRef.current;
      if (el) pinBottom(el);
    }
    prevStatus.current = session.status;
  }, [session.status]);
  useEffect(() => {
    requestGitInfo(session.id);
    const timer = window.setInterval(() => requestGitInfo(session.id), 15_000);
    return () => window.clearInterval(timer);
  }, [session.id, session.cwd, session.termCwd]);

  const doneCount = session.todos.filter((t) => t.status === "completed").length;
  const parent = session.inheritFrom ? state.index.find((e) => e.id === session.inheritFrom) : null;
  const git = state.git[session.id];
  const branch = git?.local?.find((b) => b.name === git.current);
  // 工作区有未提交内容(含未跟踪文件)。unborn 分支和正常分支两条渲染路径共用同一个判据。
  const dirty = !!git?.status && git.status.trim().length > 0;
  // 顶栏那颗 commit:unborn 分支和正常分支两条路径各画一次,忙碌态又要和右边 push 完全一致 ——
  // 写成一份共用,免得改一处漏一处。菊花从「提交」弹窗按下开始转,到 git_info 刷新为止(同 push)。
  const commitBtn = (
    <button className={`branch-inline-btn hi ${committing ? "is-busy" : ""}`} disabled={committing}
      {...btnPress(() => { if (!committing) setShowCommit(true); })}>
      <span>commit</span>
      {committing && <span className="btn-busy"><Loader2 size={12} className="ico-spin" /></span>}
    </button>
  );
  // SSH 模式 = 这个会话配了远端(连上/连接中/失败都算)。此时目录栏显示远端路径,中间不显示 git 分支 —— 分支读的是本地仓库,和远端无关。
  const sshOn = !!session.ssh;
  const sshState = session.ssh?.status;
  const sshCtx = useMemo(() => (sshState === "connected" ? { sid: session.id, host: session.ssh!.host } : null), [session.id, sshState, session.ssh?.host]);
  const sshStateLabel = sshState === "connected" ? t("已连接") : sshState === "connecting" ? t("连接中…") : sshState === "error" ? t("连接失败") : t("未连接");
  // 远端命令跑过之后 termCwd 会变成 "user@host:/path";还没跑过时它仍是本地路径,别拿来当远端目录显示
  const sshLabel = session.ssh?.host ?? "";
  // 绑定或更换项目目录时使用原生目录选择器。已有会话更换目录前先确认。
  const pickProjectDir = async () => {
    setSshPick(false);
    try {
      const p = await invoke<string | null>("choose_directory");
      if (!p || p === session.cwd) return;
      if (!session.casual || session.timeline.some((x) => x.kind === "user")) setBindDir(p); else bindProjectDir(session.id, p);
    } catch { /* 取消选择 */ }
  };
  const sshPath = session.termCwd?.startsWith(`${sshLabel}:`) ? session.termCwd : `${sshLabel}:~`;

  return (
    <SshCtx.Provider value={sshCtx}>
    <div className="chat">
      {/* data-tauri-drag-region:按住顶栏空白处即可拖动整个窗口(Tauri v2 内置手势,只对带该属性的
          元素本身生效)。所以标题/继承标签/任务进度这些"纯展示"元素都挂上,而"项目详情"是可点按钮 —— 不挂,
          点它只触发点击、不拖窗。浏览器模式下这只是个无意义 data 属性,无副作用。 */}
      {/* 顶栏合成一行:左=当前工作目录+本地/SSH 切换▾(会话名侧栏已有,这里不重复,目录直接和下方头像/输入框左对齐),右=分支信息+项目详情。
          不用横线分隔,自定义主题下用顶部渐变托底(同输入框底部处理),背景图再花也看得清上方文字。 */}
      <div className="chat-topbar" data-tauri-drag-region>
        <div className="topbar-left" ref={setDirectoryBar} data-tauri-drag-region>
          {parent && !state.index.find(e => e.id === session.id)?.workspace && <span className="inherit-tag" data-tauri-drag-region title={t("继承自 {{title}} 的上下文", { title: parent.title })}><GitFork size={13} /> {t("旧会话 · 共享目录")}</span>}
          {/* 当前工作目录 + 本地/SSH 切换▾,和标题同一行左侧 */}
          {session.id === FIXED_CHAT_ID
            ? <span className="dir-local" data-tauri-drag-region>{t("闲聊")}</span>
            : <div className={`dir-switch ${sshOn ? "ssh" : ""}`}>
          {sshOn
            ? <div className="dir-local ssh-target" title={`SSH ${session.ssh!.host} · ${sshLabel}`}>
                <span className={`ssh-dot ${sshState === "connected" ? "on" : "off"}`} />
                <span className="dir-local-path">{sshPath}</span>
              </div>
            : session.casual
            ? <div className="dir-local" title={t("给这个闲聊会话选一个项目目录或服务器")} role="button" tabIndex={0}
                {...btnPress(() => { listSshHosts(); setSshPick((o) => !o); })}>
                <span className="dir-ico"><Folder size={14} /></span><span className="dir-local-path">{t("选择项目目录 / 服务器")}</span>
              </div>
            : <div className="dir-local" title={t("项目目录操作")} role="button" tabIndex={0}
                {...btnPress(() => { listSshHosts(); setSshPick((o) => !o); })}>
                <span className="dir-ico"><Folder size={14} /></span><span className="dir-local-path">{(session.termCwd || session.cwd).replace(/^\/Users\/[^/]+/, "~")}</span>
              </div>}
          <div className="ssh-menu-wrap">
            {/* 整个菜单一律 onMouseDown + preventDefault,不用 onClick:
                click 要求 mousedown/mouseup 落在同一元素,而 mousedown 会 blur 掉聚焦的输入框 →
                编辑区回缩重排 → mouseup 落到移动后的位置,click 丢失,表现为"要点两次"。
                preventDefault 顺带拦住焦点转移,连 blur 都不发生(InfoPanel 的 tab 同此处理)。 */}
            <button className="dir-caret" title={t("项目目录 / SSH")} aria-expanded={sshPick} {...btnPress(() => { listSshHosts(); setSshPick((o) => !o); })}><ChevronDown size={13} /></button>
            {sshPick && (
              <>
                <div className="ssh-menu-shade" onMouseDown={() => setSshPick(false)} />
                <div className="ssh-menu ssh-pick">
                  {session.casual
                    ? <>
                        <button className="ssh-pick-item" disabled={session.status === "running"} onMouseDown={pick(() => { void pickProjectDir(); })}>
                          <b><Folder size={13} /> {t("选择本地项目目录…")}</b>
                          <span className="muted">{t("变成项目会话")}</span>
                        </button>
                        {sshOn && <button className="ssh-pick-item" onMouseDown={pick(() => { sshClose(session.id); setSshPick(false); })}>
                          <b>{t("断开 SSH,回到闲聊")}</b>
                        </button>}
                      </>
                    : <>
                        <button className="ssh-pick-item" {...btnPress(() => {
                          setSshPick(false);
                          if (sshOn) sshClose(session.id); else void openPath(session.termCwd || session.cwd);
                        })}>
                          <b><Folder size={13} /> {t(sshOn ? "本地目录" : "打开目录")}</b>
                          <span className="muted">{session.cwd.replace(/^\/Users\/[^/]+/, "~")}</span>
                        </button>
                        {!sshOn && <button className="ssh-pick-item" disabled={session.status === "running" || session.bgWait}
                          {...btnPress(() => { void pickProjectDir(); })}>
                          <b><Folder size={13} /> {t("重新选择项目目录…")}</b>
                        </button>}
                      </>}
                  <div className="ssh-pick-sep" />
                  {state.sshHosts.length === 0
                    ? <div className="ssh-pick-empty">
                        <div className="muted">{t("还没有 SSH 配置")}</div>
                        <button className="primary" onMouseDown={pick(() => { setSshPick(false); onOpenSettings(); })}>{t("去设置新建")}</button>
                      </div>
                    : state.sshHosts.map((h) => {
                        const target = `${h.username ? h.username + "@" : ""}${h.host}`;
                        return (
                          <button key={h.id} className={`ssh-pick-item ${sshOn && session.ssh!.host === target ? "sel" : ""}`} title={`${target}${h.port && h.port !== "22" ? ":" + h.port : ""}`}
                            onMouseDown={pick(() => { configureSsh(session.id, { host: h.host, username: h.username, port: h.port, keyPath: h.keyPath }); setSshPick(false); })}>
                            <b><Server size={13} /> {h.label || h.host}</b>
                            <span className="muted">{target}</span>
                          </button>
                        );
                      })}
                  <div className="ssh-pick-sep" />
                  {sshOn && <button disabled={sshState === "connecting"} onMouseDown={pick(() => { sshReconnect(session.id); setSshPick(false); })}>{t("重新连接")}</button>}
                  {sshOn && <button onMouseDown={pick(() => { setShowSshConfig(true); setSshPick(false); })}>{t("配置当前连接")}</button>}
                  <button className="ssh-pick-manage" onMouseDown={pick(() => { setSshPick(false); onOpenSettings(); })}>{t("管理 SSH 配置…")}</button>
                </div>
              </>
            )}
          </div>
          </div>}
        </div>
        <div className="topbar-right" data-tauri-drag-region>
          {session.todos.length > 0 && (
            <span className="progress" data-tauri-drag-region title={session.todos.map((t) => `${t.status === "completed" ? "✅" : t.status === "in_progress" ? "▶" : "○"} ${t.content}`).join("\n")}>
              {t("任务 {{done}}/{{total}}", { done: doneCount, total: session.todos.length })}
              <progress value={doneCount} max={session.todos.length} />
            </span>
          )}
        {!session.casual && !sshOn && <div className="workspace-status" title={git?.root || t("正在读取 Git 状态")}>
          {!git ? <span className="muted">Git…</span> : git.error ? (
            // git 本身就跑不起来(如没同意 Xcode 许可):这时给「关联」按钮是坑 —— 点了照样失败,
            // 面板还写着"不是 Git 仓库",看上去就是"关联完不刷新"。直接把 git 的原话摆出来。
            <span className="muted" title={git.error}>{t("Git 不可用：{{err}}", { err: git.error })}</span>
          ) : !git.isRepo ? (
            // 本地目录还没纳入 git:给个入口,一键关联到已有的远程仓库(git init + remote add + fetch)
            <button className="branch-inline-btn git-map-trigger" title={t("把该本地目录关联到一个已有的远程 Git 仓库")}
              {...btnPress(() => setShowGitMap(true))}><GitBranch size={12} /> {t("关联 Git 仓库")}</button>
          ) : git.current && !branch ? (() => {
            // unborn 分支:有分支名但零提交,for-each-ref refs/heads 里没有它 → branch 为空。
            // 光"关联 Git 仓库"写了跟踪配置也会落到这:远程有同名分支就给「拉取」一键落地,否则提示先提交。
            const rm = git.remote.find((r) => r === "origin/" + git.current) || git.remote.find((r) => r.endsWith("/" + git.current));
            const [remoteName, ...rest] = (rm || "").split("/");
            return <div className="branch-line">
              <span className="branch-grp">{t("本地 {{branch}}", { branch: git.current })} <span className="muted">{t("·无提交")}</span>
              {/* 零提交的仓库同样要能提交 —— 首次提交恰恰是这个状态下最该做的事(之前只有正常分支路径给了按钮) */}
              {dirty && commitBtn}</span>
              <span className="branch-sep">-</span>
              {rm
                ? <span className="branch-grp">{t("远程 {{name}}", { name: rm })}
                    <button className="branch-inline-btn hi" {...btnPress(() => runTerminal(session.id, `git pull ${remoteName} ${rest.join("/")}`))}>{t("拉取")}</button>
                    <button className="branch-inline-btn" title={t("分支管理")} {...btnPress(() => onToggleInfo("branches"))}><GitBranch size={12} /></button></span>
                : <span className="branch-grp muted">{t("远程 未跟踪 · 提交一次后可推送")}</span>}
            </div>;
          })() : (() => {
            const ahead = branch?.ahead || 0, behind = branch?.behind || 0;
            const seg = (label: string, name: string, lead?: number) => <>{label} {name}{lead ? <span className="branch-lead">{t("·领先 {{n}}", { n: lead })}</span> : ""}</>;
            // push 走显式 refspec:裸 `git push` 在本地名 ≠ 上游名时(oss...origin/main)会直接 fatal,
            // 顶栏这颗按钮不能只在分支名恰好同名时才好使。pull 不受 push.default 影响,保持原样。
            const btn2 = behind ? { name: "pull", cmd: "git pull" }
              : ahead && git.current && branch?.upstream ? { name: "push", cmd: pushCmd(git.current, branch.upstream) } : null;
            return <div className={`branch-line clickable ${ahead || behind ? "changed" : ""}`} role="button" tabIndex={0}
              title={t("点击打开分支管理")} {...btnPress(() => onToggleInfo("branches"))}>
              <span className="branch-grp">{seg(t("本地"), git.current || "detached HEAD", ahead)}
              {dirty && commitBtn}</span>
              <span className="branch-sep">-</span>
              <span className="branch-grp">{seg(t("远程"), branch?.upstream || t("未跟踪"), behind)}
              {branch?.unrelated && <span className="branch-lead">{t("·无共同历史")}</span>}
              {btn2 && <button className={`branch-inline-btn hi ${pushing ? "is-busy" : ""}`} disabled={pushing}
                {...btnPress(() => { if (pushing) return; setPushing(true); runTerminal(session.id, btn2.cmd); })}>
                <span>{btn2.name}</span>
                {pushing && <span className="btn-busy"><Loader2 size={12} className="ico-spin" /></span>}</button>}</span>
            </div>;
          })()}
        </div>}
        {/* 弹窗必须挂在 .branch-line 外面:Radix Portal 只是把 DOM 节点挪到了 body,
            React 的事件冒泡走的仍是组件树 —— 挂在里面的话,点弹窗的「提交」/「取消」/遮罩,
            事件都会冒泡到 .branch-line 的 onClick,把项目详情抽屉一起打开 */}
        {bindDir && <ConfirmDialog danger={false} title={t(session.casual ? "把这个会话绑定到项目目录?" : "更换当前会话的项目目录？")}
          body={<><code>{bindDir}</code>{t(" —— 之前的对话记忆不会带到新目录(聊天记录仍保留在界面上),在该目录重开上下文。")}</>}
          confirmLabel={t(session.casual ? "绑定" : "更换目录")} onConfirm={() => { bindProjectDir(session.id, bindDir); setBindDir(null); }} onCancel={() => setBindDir(null)} />}
        {showCommit && <CommitDialog scope={session.cwd} sessionId={session.id} onSubmit={(message) => { setCommitting(true); runTerminal(session.id, `git add -A && git commit -m '${message.replace(/'/g, "'\\''")}'`); setShowCommit(false); }} onCancel={() => setShowCommit(false)} />}
        {/* 关联已有远程仓库(不动工作区文件)。关键:光 init+remote add+fetch 不会建立"分支跟踪(upstream)" ——
            git init 造出的本地分支和远程无血缘,之后 rebase/checkout/fetch 都补不上跟踪。所以这里 fetch 后:
              1) set-head 探测远程默认分支名(main/master),取不到则默认 main;
              2) 把本地当前分支改名成它(git branch -M,unborn 分支也可改名);
              3) 直接写 branch.<def>.remote/.merge 配置建立跟踪 —— 直接写 config 即便本地还没 commit 也生效。
            terminal_result 完成后 store 会自动刷新 git_info,目录栏随即从"关联 Git 仓库"变成正常分支行。 */}
        {showGitMap && <GitMapDialog onSubmit={(url) => {
          const safe = url.replace(/'/g, "'\\''"); // 单引号包裹 + 转义,URL 当字面量传给 bash
          // 注意用普通字符串拼接而非模板串:命令里的 ${def:-main} 会被 JS 模板语法误解析
          const cmd =
            "git init" +
            " && (git remote add origin '" + safe + "' 2>/dev/null || git remote set-url origin '" + safe + "')" +
            " && git fetch origin" +
            " && def=$(git remote set-head origin -a >/dev/null 2>&1; git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')" +
            "; def=${def:-main}" +
            "; git branch -M \"$def\"" +
            "; git config branch.\"$def\".remote origin" +
            "; git config branch.\"$def\".merge \"refs/heads/$def\"" +
            // 整条链子用 `;` 串着,前面全炸了最后这句 echo 照样会打印 —— 以前就是这样谎报"已关联",
            // 而分支面板如实显示"不是 Git 仓库",两边对不上。收尾复核一次,失败就非零退出(store 顺手弹失败 toast)。
            "; git rev-parse --git-dir >/dev/null || { echo \"✗ 关联失败,见上方 git 报错\"; exit 1; }" +
            "; echo \"✓ 已关联 origin,本地分支 $def 现在跟踪 origin/$def\"";
          runTerminal(session.id, cmd);
          setShowGitMap(false);
        }} onCancel={() => setShowGitMap(false)} />}
        {/* 连上了就不再占位:左侧目录栏的绿点已经说明状态,只有连接中/失败/未连接才需要文字 */}
        {sshOn && sshState !== "connected" && <div className="workspace-status muted">{sshStateLabel}</div>}
        {/* onMouseDown 而非 onClick:WKWebView 里窗口/抽屉失焦后首次 click 会被吞(同 footer-row),mousedown 不会 */}
        {/* 默认开在「分支」:抽屉里最常看的是工作区改动/分支同步状态,不是项目信息 */}
        {/* 闲聊和项目会话都有:只搜本会话,结果在右侧栏 */}
        <button className="ghost topbar-search" title={`${t("搜索本会话")} ⌘K`} aria-label={t("搜索本会话")} {...btnPress(onSearch)}><Search size={15} /></button>
        {!session.casual && <button className="ghost details-trigger" onMouseDown={(e) => { if (e.button === 0) onToggleInfo("branches"); }}>{t("项目详情")} <ChevronRight size={13} /></button>}
        </div>
      </div>

      {!session.casual && <WorkspaceTabs session={session} directoryBar={directoryBar} />}
      <div className={`timeline${picked ? " picking" : ""}`} data-sid={session.id} ref={timelineRef} onScroll={onTimelineScroll}
        onMouseDownCapture={pickCapture} onClickCapture={pickCapture}
        // 委托:光标在任一气泡内移动时,写 --mx/--my(spotlight 高光)
        // + --edge/--ang(BorderGlow:离边缘越近越亮、按光标方向点亮那条边)
        onMouseMove={(e) => {
          const b = (e.target as HTMLElement).closest(".bubble") as HTMLElement | null;
          if (b) applyEdgeGlow(b, e.clientX, e.clientY);
        }}>
        {/* 重开会话、历史还没回放到:显示加载态而非白屏 */}
        {session.loadingHistory && session.timeline.length === 0 && !session.resumePrompt && (
          <div className="timeline-loading"><Loader2 size={18} className="spin" /> {t("正在加载历史消息…")}</div>
        )}
        {(() => {
          // 整条时间线按用户消息切回合。每个 agent 回合折叠成一张卡片,点开看详情;
          // 回合的结算行(result:本轮耗时)单独留在卡片下方,不塞进卡片。
          const groups = turns.slice(); // 下面会 push 一个空回合进去,不能改 memo 存着的那份
          const running = session.status === "running";
          // 「本轮 agent 组」= 最后一个 agent 组(它后面可能跟着用户跑的终端命令组,那不算新回合)。
          // 用它判进行中,而不是"最后一组",否则 commit/push 一插进来气泡就不再算 active。
          let lastUser = -1, lastAgent = -1;
          groups.forEach((g, i) => { if ("user" in g) lastUser = i; else if ("agent" in g) lastAgent = i; });
          if (running && (!groups.length || lastAgent < lastUser)) { groups.push({ agent: [] }); lastAgent = groups.length - 1; }
          // 建议 chips 保留最近 SUGGEST_KEEP 个 agent 回合(不再只挂最后一轮),再老的才收起来。
          const agentGis: number[] = [];
          groups.forEach((g, i) => { if ("agent" in g) agentGis.push(i); });
          const chipGis = new Set(agentGis.slice(-SUGGEST_KEEP));
          // 点建议 chip / 点重试 = 等于自己敲这句话回车。轮次没了结就进待发队列,
          // 闸走 sessionBusy(和 Composer 一字不差):只拦 status==="running" 会从后台任务续跑和
          // 压缩中两个口子漏出去 —— 压缩期直发会把压缩整个打断。
          const sendOrQueue = (blocks: any[], text: string) => {
            if (sessionBusy(session)) {
              // 满没满由 enqueuePending 现读实时队列判(渲染快照可能已经过期)
              toast(enqueuePending(session.id, { blocks, text })
                ? t("已加入待发")
                : t("待发已满（最多 {{n}} 条）", { n: PENDING_MAX }));
              return;
            }
            sendMessage(session.id, blocks);
          };
          const sendChip = (text: string) => sendOrQueue([{ type: "text", text }], text);
          // 某条 agent 回复由哪个模型产生:取该回合消息自带的 model(会话中途切模型时逐条不同),回退到当前模型。
          const groupModel = (items: TimelineItem[]): string | undefined => {
            for (const it of items) if ((it as any).model) return (it as any).model;
            return session.info.model;
          };
          // 展示名优先用 /model 列表里的 displayName(Opus 4.8 / DeepSeek V4 Pro…),查不到回退品牌名。
          const nameOf = (model?: string) => modelDisplayName(session, model) ?? brandName(model);
          const agentLabel = t("{{name}} 的回复", { name: nameOf(session.info.model) }); // user/solo 行的兜底(agent 组内按回合模型另算)
          // 窗口化:只渲染最近 histCap 个回合。anchor 回溯用完整 groups(被裁掉的也要能查到)。
          const end = viewEnd == null ? groups.length : Math.min(viewEnd, groups.length);
          const start = Math.max(0, end - histCap);
          const rows = groups.slice(start, end).map((g, si) => {
            const gi = start + si;
            // anchor = 最近的前置用户消息 ts。只看紧邻上一组会漏:中间夹了 term(git)组时退回 0,多张卡全指向会话开头那轮
            let anchor = 0, anchorText = "";
            for (let k = gi - 1; k >= 0; k--) {
              const p = groups[k];
              if ("user" in p) {
                anchor = p.user.ts;
                anchorText = stripQuote(((p.user as any).blocks as any[]).filter((b) => b.type === "text").map((b) => b.text).join("")).trim();
                break;
              }
            }
            if ("user" in g) {
              // 这条消息后的 agent 回合被打断(interrupt → result.aborted)时,气泡下方给出 重试/编辑/复制。
              const nextG = groups[gi + 1];
              const aborted = !!nextG && "agent" in nextG && nextG.agent.some((it) => it.kind === "result" && (it as any).aborted);
              const blocks = g.user.kind === "user" ? g.user.blocks : [];
              const uText = stripQuote(blocks.filter(b => b.type === "text").map(b => b.text).join("")).trim();
              if (uText) pickables.current.set(g.user.ts, { blocks, label: t("我的消息 {{clock}}", { clock: fmtClock(g.user.ts) }), text: uText, share: { role: "user", name: getUserName() || t("我"), time: fmtClock(g.user.ts), text: uText } });
              return (
              <div key={gi} className={`msg-row msg-row-user${picked?.has(g.user.ts) ? " picked" : ""}`} data-ts={g.user.ts} data-pick={uText ? "" : undefined}>
                <UserAvatar />
                <div className="msg-col">
                  <div className="msg-name">{getUserName() || t("我")}</div>
                  <Item item={g.user} cwd={session.termCwd || session.cwd} onAgentClick={() => onShowTurn(g.user.ts)} onPermission={onPerm} agentLabel={agentLabel} />
                  {/* 这排按钮原来只在"下一轮被打断"时才出现(aborted),平时整排都不渲染 —— 用户以为按钮丢了。
                      改成常驻:平时淡出、悬停整行才显形;被打断那种真要人动手的状态照旧常亮(.always)。 */}
                  {(
                    <div className={`msg-redo-row ${aborted ? "always" : ""}`}>
                      {/* onMouseDown 而非 onClick:WKWebView 首点常被吞(全仓一致处理) */}
                      <button title={t("重试")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); sendOrQueue((g.user as any).blocks, uText); } }}><RotateCcw size={13} /></button>
                      {/* 有发送时的 composer 快照(本会话内发的)→ 图片+引用 chip 全还原;历史老消息只有 blocks → 图片可还原、引用退化为文本 */}
                      <button title={t("编辑")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); const u = g.user as any; window.dispatchEvent(new CustomEvent("cc-fill-composer", { detail: u.composerHtml != null ? { html: u.composerHtml, imgs: u.composerImgs, blocks: u.blocks } : { blocks: u.blocks } })); } }}><Pencil size={13} /></button>
                      {uText && (() => { const on = favIds.has(favId(session.id, g.user.ts)); return <button className={on ? "fav-on" : undefined} title={t(on ? "取消收藏" : "收藏")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); favorite({ msgTs: g.user.ts, session: session.title, cwd: session.cwd, sender: getUserName() || t("我"), text: uText }, session.id, on); } }}><Star size={13} /></button>; })()}
                      {uText && <button title={t("引用")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); quoteToComposer({ from: t("我的消息 {{clock}}", { clock: fmtClock(g.user.ts) }), ts: g.user.ts, text: uText }); } }}><Reply size={13} /></button>}
                      {uText && <button title={t("多选")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); startPick(g.user.ts); } }}><ListChecks size={13} /></button>}
                      <button title={t("复制")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); copyText(uText).then((ok) => ok && toast(t("已复制"), "success")); } }}><Copy size={13} /></button>
                    </div>
                  )}
                </div>
              </div>
              );
            }
            if ("solo" in g) {
              // 终端命令渲染成两条聊天气泡:用户发的命令 + 电脑回的日志
              if (g.solo.kind === "terminal") return <TermRows key={gi} item={g.solo} cwd={session.termCwd || session.cwd} />;
              return <Item key={gi} item={g.solo} cwd={session.termCwd || session.cwd} onAgentClick={() => {}} onPermission={onPerm} agentLabel={agentLabel} />;
            }
            const isActive = running && gi === lastAgent;
            const lastIdle = !running && gi === lastAgent;
            if (lastIdle) {
              let u = gi - 1;
              while (u >= 0 && !("user" in groups[u])) u--;
              const ug = u >= 0 ? (groups[u] as { user: any }).user : null;
              resendRef.current = ug
                ? () => sendOrQueue(ug.blocks, (ug.blocks as any[]).filter((b) => b.type === "text").map((b) => b.text).join("").trim())
                : () => {};
            }
            const turnModel = groupModel(g.agent); // 该回合实际所用模型(会话中途切模型时逐条不同)
            const rowTs = g.agent[0]?.ts ?? anchor;
            const pickable = !isActive && !!turnText(g.agent);
            if (pickable) pickables.current.set(rowTs, { label: t("{{name}} 的回复 {{clock}}", { name: nameOf(turnModel), clock: fmtClock(rowTs) }), text: turnCopyText(g.agent), share: { role: "agent", name: nameOf(turnModel), time: fmtClock(rowTs), text: turnCopyText(g.agent) } });
            return (
              <div key={gi} className={`msg-row msg-row-agent${picked?.has(rowTs) ? " picked" : ""}`} data-ts={rowTs} data-pick={pickable ? "" : undefined}>
                <ModelAvatar model={turnModel} running={isActive} />
                <div className="msg-col agent-turn">
                  <div className="msg-name">{nameOf(turnModel)}</div>
                  {/* 历史卡片这一支的每个 prop 都要能过 memo 的浅比较:items 由 turns memo 保住、
                      onPerm/onShowTurn 是稳定函数、其余是字符串或数字。
                      liveInput 只有 running 那支用得上(卡片里只喂给 WorkBody),历史卡片不传 —— 传了
                      每次上下文一变就把整排卡片顶掉重渲。 */}
                  {isActive
                    ? <ActiveAgentBubble items={g.agent} running showFull={false} cwd={session.termCwd || session.cwd} liveInput={session.contextTokens} anchorTs={anchor} turnStart={anchor || undefined} retry={session.apiRetry} onShowTurn={onShowTurn} onPermission={onPerm} agentLabel={t("{{name}} 的回复", { name: nameOf(turnModel) })} />
                    : <AgentTurnCard items={g.agent} running={false} showFull sid={session.id} cwd={session.termCwd || session.cwd} anchorTs={anchor} waiting={lastIdle && waitingBg} authCredAt={claudeCredAt} keyProvider={session.models.find(m=>m.value===turnModel)?.channelLabel || keyProviderOf(turnModel)} onOpenKeys={() => onOpenSettings(turnModel?.startsWith("ch-") ? "channels" : "account")} onResend={lastIdle ? onResendLast : undefined} onShowTurn={onShowTurn} onPermission={onPerm} agentLabel={t("{{name}} 的回复", { name: nameOf(turnModel) })} />}
                  {/* 建议 chips(左)和复制/贴回按钮(右)同占一行 —— 分两行时按钮被 chips 顶得离气泡老远 */}
                  {!isActive && (
                    <div className="turn-foot">
                      {/* 下一步建议:最近 SUGGEST_KEEP 轮都留着(以前只挂最后一轮,发一条消息按钮就没了)。
                          历史轮的 chip 淡显,点下去时补一行定位上下文 —— 不搬运原文(原文还在会话上下文里),
                          只告诉 agent「这句是接哪一轮说的」,否则跨轮点建议它会按最新话题理解。 */}
                      {chipGis.has(gi) && (() => {
                        const steps = nextSteps(g.agent);
                        if (!steps.length) return null;
                        const past = gi !== lastAgent;
                        const withCtx = (s: string) => {
                          if (!past) return s;
                          const q = clipLine(anchorText, 60), a = clipLine(turnText(g.agent), 80);
                          const head = [q && t("我当时问：{{q}}", { q }), a && t("你当时答：{{a}}", { a })].filter(Boolean).join("；");
                          return head ? `${t("（承接前面那一轮 —— {{head}}）", { head })}\n\n${s}` : s;
                        };
                        return <NextChips steps={steps} past={past} withCtx={withCtx} send={sendChip} />;
                      })()}
                      {/* 复制整条回复:和用户气泡下方那排同一套样式(.msg-redo-row),只是靠右对齐到气泡右下角。
                          说明文案走 data-tip 而非 title:原生 tooltip 在 WKWebView 里要悬停一秒多才弹、还不跟主题走,
                          文案由 CSS ::after 画(见 styles.css 的 [data-tip]),title 留着会两个一起冒。
                          aria-label 得单独给 —— 这仨是纯图标按钮,没有可读名字。 */}
                      {turnText(g.agent) && (
                        <div className="msg-redo-row agent-actions">
                          {(() => { const ts = g.agent[0]?.ts ?? anchor; const on = favIds.has(favId(session.id, ts)); return <button className={on ? "fav-on" : undefined} data-tip={t(on ? "取消收藏" : "收藏")} aria-label={t(on ? "取消收藏" : "收藏这条回复")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); favorite({ msgTs: ts, session: session.title, cwd: session.cwd, sender: nameOf(turnModel), text: turnCopyText(g.agent) }, session.id, on); } }}><Star size={13} /></button>; })()}
                          {/* 引用:ts 用这一行的 data-ts,引用卡片点回来时按它定位 */}
                          <button data-tip={t("引用")} aria-label={t("引用这条回复继续问")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); const ts = g.agent[0]?.ts ?? anchor; quoteToComposer({ from: t("{{name}} 的回复 {{clock}}", { name: nameOf(turnModel), clock: fmtClock(ts) }), ts, text: turnCopyText(g.agent) }); } }}><Reply size={13} /></button>
                          <button data-tip={t("多选")} aria-label={t("多选:转发到输入框或其他会话")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); startPick(rowTs); } }}><ListChecks size={13} /></button>
                          <button data-tip={t("分享")} aria-label={t("分享:生成图片")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); setShare([{ role: "agent", name: nameOf(turnModel), time: fmtClock(rowTs), text: turnCopyText(g.agent) }]); } }}><Share2 size={13} /></button>
                          {/* 富文本复制:HTML 取屏幕上那份渲染结果(表格粘到飞书/Word 还是表格),纯文本退回 Markdown 原文 */}
                          <button data-tip={t("复制")} aria-label={t("复制整条回复")} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault();
                            const body = e.currentTarget.closest(".msg-col")?.querySelector<HTMLElement>(".agent-turn-full");
                            copyRich(body, turnCopyText(g.agent)).then((ok) => ok && toast(t("已复制"), "success")); } }}><Copy size={13} /></button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          });
          return <>
            {/* onMouseDown:mousedown 会 blur 掉聚焦的输入框、触发重排,click(mouseup)落在移动后的位置就丢了 */}
            {(start > 0 || !!session.histMore) && <button className="load-earlier" onMouseDown={pick(() => {
              // 本地还有没渲染的回合就先展开本地的;不够一页了顺手向 sidecar 预取下一段,下次点就不用等
              if (start > 0) {
                const el = timelineRef.current;
                if (el) histRestore.current = { h: el.scrollHeight, top: el.scrollTop };
                setHistCap((c) => c + HIST_STEP);
                if (start <= HIST_STEP && session.histMore) loadOlderHistory(session.id);
              } else {
                // 不禁用按钮:请求丢了(断线即清、10s 没回也放行)还能再点一次重发
                setOlderWant(true);
                loadOlderHistory(session.id);
              }
            })}>{start === 0 && olderWant ? t("正在加载更早消息…") : t("加载更早消息（还有 {{n}} 轮）", { n: start + (session.histMore?.rounds ?? 0) })}</button>}
            {rows}
            {end < groups.length && <button className="load-earlier" onMouseDown={pick(jumpBottom)}>{t("回到最新消息（后面还有 {{n}} 轮）", { n: groups.length - end })}</button>}
          </>;
        })()}
        {/* 用量/耗时跟随对话流,落在整段消息的右下角(不再单独占一条压在输入框上方的色带) */}
        <SessionStats session={session} />
        <div ref={bottomRef} />
      </div>

      {showJump && (
        <div className="jump-bottom-anchor">
          <button className="jump-bottom" title={t("回到最新")} {...btnPress(jumpBottom)}><ArrowDown size={18} /></button>
        </div>
      )}
      <SelectionActions containerRef={timelineRef} />
      {picked && <ForwardBar session={session} picked={picked} items={pickables.current} onShare={setShare} onDone={() => setPicked(null)} />}
      {share && <ShareDialog title={session.title} items={share} onClose={() => setShare(null)} />}

      {(() => {
        // 有待作答的 AskUserQuestion:把问答卡钉在输入框位置挡住输入,必须先作答才能继续输入指令
        const ask = [...session.timeline].reverse().find((t): t is Extract<TimelineItem, { kind: "permission" }> =>
          t.kind === "permission" && !t.decision && t.toolName === "AskUserQuestion" && Array.isArray(t.input?.questions));
        if (ask) return <div className="composer ask-dock">
          <AskQuestionCard item={ask}
            onSubmit={(msg) => respondPermission(session.id, ask.requestId, "deny", msg)}
            onCancel={() => respondPermission(session.id, ask.requestId, "deny", t("用户跳过了此问题,未作选择。"))} />
        </div>;
        // 恢复选项菜单显示在输入框上方(不再顶掉输入框);点选项或直接发消息都能关掉它,发消息=完整恢复
        return <>
          {session.resumePrompt && <ResumeCard prompt={session.resumePrompt} onChoose={(c) => chooseResume(session.id, c)} />}
          {liveTasks.length > 0 && <div className="bg-dock"><BgTasksBar tasks={liveTasks} /></div>}
          <Composer session={session} onChannels={()=>onOpenSettings("channels")} />
        </>;
      })()}
      {showSshConfig && <SshConfig current={session.ssh} onClose={() => setShowSshConfig(false)} onSave={(config) => { configureSsh(session.id, config); setShowSshConfig(false); }} />}
    </div>
    </SshCtx.Provider>
  );
}

// 多选转发条:选了几条消息后,贴进本会话输入框,或发到另一个会话(作为引用 chip 追加进它的草稿再切过去)。
// 每条一个 chip,正文前加一行来源 —— agent 收到时知道这段是谁、几点说的;跨会话再带上原会话名。
type PickItem = { label: string; text: string; share: ShareItem; blocks?: ContentBlock[] };
function ForwardBar({ session, picked, items, onShare, onDone }: { session: Session; picked: Set<number>; items: Map<number, PickItem>; onShare: (items: ShareItem[]) => void; onDone: () => void }) {
  const { t } = useTranslation();
  const { state, dispatch } = useStore();
  const { reopenSession } = useApi();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const on = (e: MouseEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("mousedown", on);
    return () => window.removeEventListener("mousedown", on);
  }, [open]);
  const list = () => [...picked].sort((a, b) => a - b).flatMap((ts) => items.get(ts) ?? []);
  const here = () => {
    window.dispatchEvent(new CustomEvent("cc-insert-snippet", { detail: { snips: list().map((p) => ({ text: `[${p.label}]\n${p.text}\n\n`, label: p.label })) } }));
    onDone();
  };
  const sendTo = (e: IndexEntry) => {
    const from = t("来自会话「{{title}}」", { title: session.title });
    appendSnipsToDraft(e.id, list().map((p) => ({ text: `[${from} · ${p.label}]\n${p.text}\n\n`, label: `${session.title} · ${p.label}` })));
    if (state.sessions[e.id]) dispatch({ type: "activate", id: e.id }); else reopenSession(e.id);
    onDone();
  };
  const others = state.index.filter((e) => e.id !== session.id);
  const n = picked.size;
  const [saving, setSaving] = useState(false);
  const collect = async () => {
    setSaving(true);
    try {
      const messages = await Promise.all([...picked].map(async msgTs => {
        const item = items.get(msgTs);
        if (!item) throw Error("Missing selected message");
        const blocks = item.blocks ?? [];
        const { quote } = splitQuote(blocks.filter(b => b.type === "text").map(b => b.text).join(""));
        const images = await Promise.all(blocks.flatMap(b => b.type === "image" ? [favoriteImage(b.source)] : []));
        return { msgTs, sender: item.share.name, text: item.text, quote, images };
      }));
      const added = saveSelection(session, messages);
      toast(added ? t("已收藏到本机，请在设置页面查看收藏内容") : t("已在收藏夹中"), "success");
      onDone();
    } catch {
      toast(t("收藏失败，请检查本机存储空间后重试"), "error");
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="forward-bar">
      <span className="forward-count">{t("已选 {{n}} 条", { n })}</span>
      <button disabled={!n} {...btnPress(here)}>{t("贴到本会话输入框")}</button>
      <div className="forward-to" ref={boxRef}>
        <button disabled={!n} {...btnPress(() => setOpen((o) => !o))}>{t("贴到其他会话输入框")}</button>
        {open && (
          <div className="forward-menu">
            {others.length ? others.map((e) => <button key={e.id} title={e.cwd} {...btnPress(() => sendTo(e))}>{e.title}</button>)
              : <div className="muted">{t("没有其他会话")}</div>}
          </div>
        )}
      </div>
      <button disabled={!n || saving} {...btnPress(collect)}><Star size={13} /> {t("收藏")}</button>
      {/* 分享:选中的几条按时间先后排成一张图,不退出多选(可能还要接着转发) */}
      <button disabled={!n} {...btnPress(() => onShare(list().map((p) => p.share)))}>{t("分享")}</button>
      <button className="ghost" {...btnPress(onDone)}>{t("取消")}</button>
    </div>
  );
}

function SshConfig({ current, onClose, onSave }: { current?: Session["ssh"]; onClose: () => void; onSave: (c: { host: string; username?: string; port?: string; keyPath?: string }) => void }) {
  const { t } = useTranslation();
  const currentHost = current?.host;
  const [username, hostFromTarget = ""] = (currentHost || "").split("@");
  const [host, setHost] = useState(currentHost?.includes("@") ? hostFromTarget : currentHost || "");
  const [account, setAccount] = useState(currentHost?.includes("@") ? username : "");
  const [port, setPort] = useState(current?.port || "22");
  const [keyPath, setKeyPath] = useState(current?.keyPath || "");
  // 保存按钮不能直接 onSave:host 是 required,得让浏览器先跑表单校验(空着要弹"请填写此字段")。
  // 但也不能只留 type="submit" —— submit 靠 click 触发,而 click 在这儿会被吞掉第一次(见 lib/utils 的 btnPress)。
  // requestSubmit() 两头都要:走完校验,再触发下面这个 onSubmit。
  const formRef = useRef<HTMLFormElement>(null);
  return <div className="ssh-config-shade" onMouseDown={onClose}><form ref={formRef} className="ssh-config" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); if (host.trim()) onSave({ host: host.trim(), username: account.trim() || undefined, port: port.trim() || undefined, keyPath: keyPath.trim() || undefined }); }}>
    <div className="ssh-config-head"><b>{t("配置 SSH 连接")}</b><button type="button" className="ghost" {...btnPress(onClose)}><X size={16} /></button></div>
    <label>{t("服务器 IP / 主机名")}<input autoFocus required value={host} onChange={(e) => setHost(e.target.value)} placeholder={t("203.0.113.10 或 server.example.com")} /></label>
    <label>{t("登录账号")}<input value={account} onChange={(e) => setAccount(e.target.value)} placeholder="ubuntu" /></label>
    <label>{t("端口")}<input value={port} onChange={(e) => setPort(e.target.value)} placeholder="22" inputMode="numeric" /></label>
    <label>{t("私钥文件路径（可选）")}<input value={keyPath} onChange={(e) => setKeyPath(e.target.value)} placeholder="~/.ssh/id_ed25519" /></label>
    <div className="ssh-config-note">{t("配置会随会话保存。私钥路径只保存在本机；请确保文件权限正确。")}</div>
    <button className="ssh-save" type="submit" {...btnPress(() => formRef.current?.requestSubmit())}>{t("保存并连接")}</button>
  </form></div>;
}

// 重开大会话前的二次确认(对齐 CLI --resume)。agent 尚未启动,先选恢复方式。
function ResumeCard({ prompt, onChoose }: { prompt: ResumePrompt; onChoose: (c: ResumeChoice) => void }) {
  const { t } = useTranslation();
  const opts: { c: ResumeChoice; label: string; desc?: string }[] = [
    { c: "summary", label: t("从摘要恢复(推荐)"), desc: t("先接回上下文再立刻压缩,后续每轮只带摘要") },
    { c: "full", label: t("完整恢复"), desc: t("保留全部对话,这一轮就要吃掉整块上下文") },
    // 别叫「取消」:它不是关弹窗,是真的起新上下文(旧对话模型看不见了)。之前有人当成关掉,接着 /compact 压了个空
    { c: "fresh", label: t("全新对话"), desc: t("不加载历史、不压缩,在该项目下作为全新对话开始") },
  ];
  const [idx, setIdx] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);

  function onKey(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => (i + 1) % opts.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => (i - 1 + opts.length) % opts.length); }
    else if (e.key >= "1" && e.key <= "3") { e.preventDefault(); onChoose(opts[+e.key - 1].c); }
    else if (e.key === "Enter") { e.preventDefault(); onChoose(opts[idx].c); }
  }
  return (
    <div className="resume-card" tabIndex={0} ref={ref} onKeyDown={onKey}>
      <div className="resume-head">
        {t("这个会话已存在 {{age}},上下文 {{tokens}} tokens。", { age: fmtAge(prompt.ageMs), tokens: fmtTok(prompt.tokens) })}
      </div>
      <div className="resume-sub muted">{t("完整恢复会占用可观的用量额度,建议从摘要恢复。")}</div>
      {opts.map((o, i) => (
        <div key={o.c} className={`resume-opt ${i === idx ? "hi" : ""}`}
          onMouseEnter={() => setIdx(i)} onClick={() => onChoose(o.c)}>
          <span className="resume-n">{i + 1}</span>
          <div><b>{o.label}</b>{o.desc && <div className="muted">{o.desc}</div>}</div>
        </div>
      ))}
      <div className="ask-hint">{t("↑↓/数字 选择 · ⏎ 确认")}</div>
    </div>
  );
}

function fmtAge(ms: number) {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h}h ${min % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

function hasStreamingTail(tl: TimelineItem[]) {
  const last = tl[tl.length - 1];
  return last?.kind === "agent_text" && last.streaming;
}

// token 数量采用具体数字 / k / w，避免 30 万显示成难读的 300k。
function fmtTok(n?: number) {
  if (n === undefined) return "";
  if (n >= 10_000) return `${fmtDecimal(n / 10_000)}w`;
  if (n >= 1_000) return `${fmtDecimal(n / 1_000)}k`;
  return String(n);
}
function fmtDecimal(n: number) { return n.toFixed(1).replace(/\.0$/, ""); }
function fmtDuration(ms: number) {
  const totalSeconds = Math.floor(Math.max(0, ms / 1000)); // 耗时不要小数
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}min${seconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}min${seconds}s`;
}
// running 卡片用:整秒,不带小数;超 60s 走 XminYs
function fmtDurationSec(ms: number) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}min${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}min${s % 60}s`;
}
// 右下角只要时和分,不要秒
function fmtDurationCoarse(ms: number) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes < 60) return `${minutes}min`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}min`;
}

// running 时每 200ms 走一次,让"本轮耗时"实时递增;结束(result 到)就停在最终值。
function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

// 曾经这里有个"宽度棘轮":running 时把见过的最大 offsetWidth 钉成 minWidth,防活流行长忽长忽短时卡片回缩。
// 已删。.msg-row-agent > .msg-col 现在是 flex: 0 0 70%,气泡本来就恒宽,棘轮无事可做;
// 反倒是它钉下的是**像素**值,窗口变窄 / 侧栏展开后那个死数还在,min-width 又压得过 max-width:70%,
// 卡片就横着捅出聊天区(用户报的"消息卡片宽度超了")。
// 高度同样不做棘轮:.work-stream.tall 的 max-height 已经封住了活流把卡片越推越高。

// 用户发出消息后,agent 气泡不立刻出现:先在名字下方顶约 1.4s 的"思考中"小动画,再展开正在工作的气泡。
// 只用于当前活跃回合;定时器随该回合的行挂载启动,回合切换(新 gi)自然重新计时。
function ActiveAgentBubble(props: ComponentProps<typeof AgentTurnCard>) {
  const { t } = useTranslation();
  const [ready, setReady] = useState(false);
  useEffect(() => { const t = setTimeout(() => setReady(true), 1400); return () => clearTimeout(t); }, []);
  // 只有空回合(刚发出消息、还没任何内容)才顶这 1.4s。回合已有内容还退回三点的话,
  // 后台任务跑完接着续跑时,已经长出来的气泡会凭空消失两三秒再重新出现。
  if (!ready && !props.items.length) return <div className="agent-thinking" aria-label={t("正在思考")}><span /><span /><span /></div>;
  return <AgentTurnCard {...props} />;
}

// 回合正文的一段:agent 的连续文本,或中途用户对 AskUserQuestion 的作答
type TurnSeg = { kind: "text"; text: string } | { kind: "choice"; answer?: string };

// 回合内用户的作答。走用户消息那套绿色系(和 .line-user 同源),让它在 agent 正文里一眼可辨 ——
// 这是"用户说的话",不该长得像 agent 的输出。
function TurnChoice({ answer }: { answer?: string }) {
  const { t } = useTranslation();
  // sidecar 回传的答案带固定包装语,展示时剥掉(与 AskQuestionCard 的已决态一致)
  const text = answer?.replace(/^用户已作出选择:\n?/, "").replace(/\n请据此继续。$/, "").trim();
  return (
    <div className="turn-choice">
      <div className="turn-choice-label"><CornerDownRight size={12} /> {t("你的选择")}</div>
      {text ? <div className="turn-choice-body">{text}</div> : <div className="turn-choice-body muted">{t("已跳过,未作选择")}</div>}
    </div>
  );
}

// 鉴权失败是少数「用户点一下就能自救」的报错,但正文只有一句英文(Failed to authenticate: OAuth session
// expired and could not be refreshed),用户得自己想到去设置页登录 —— 就地挂个按钮,走和设置页同一条
// authAction(拉起系统终端跑真实 OAuth,webview 里做不了交互式授权)。
// 只认 Claude CLI 自己的这几句:第三方 provider 的 key 失效是另一回事(该去设置改 key),别把人往 OAuth 上引。
const AUTH_FAIL = /failed to authenticate|oauth (session|token) (has )?expired|please run\s*\/login|not logged in/i;
// 回合模型走的是用 API Key 的第三方 provider(值带 "<id>/" 前缀,如 deepseek/deepseek-flash)时返回厂商名。
// 这类 401 是 key 无效,和 Claude 登录无关 —— 提示「去登录」会把人引到完全不相干的地方。
// codex 走 ChatGPT 账号登录,不是 key,不算。
const keyProviderOf = (model?: string) => {
  const id = model?.includes("/") ? model.split("/")[0] : "";
  return id && id !== "claude" && id !== "codex" ? providerBrand(id) : undefined;
};

// 历史里的图片服务端解不开时,API 每轮都回这句并把图剔掉。关键在于它**不是偶发**:
// Claude API 无状态,每轮都重发整段历史,那张坏图会一直躺在里面 —— 重试多少次都是同一个结果,
// 得清掉上下文(或压缩)才能脱身。不提示的话用户只会一遍遍重试,以为是网络抽风。
const BAD_IMAGE = /image in the conversation could not be processed/i;

// 一个 agent 回合折叠成一张卡片:标题随状态变化,点开进右侧看详情(流式)。
// 执行中无待办 → "Agent 正在工作…";执行中有授权请求 → "Agent 正在工作,请求执行 xxx";已结束 → "Claude 的回复"。
// memo:一条长会话里这张卡片有几十份,而每次流式 chunk 都会重渲整个 <Chat>。
// 历史轮的 props 全是稳定值(见调用处注释),浅比较一过就整棵子树跳过 —— 卡片里有 Markdown 整树渲染,
// 这是聊天页最贵的一块。注意别再往它的 props 里塞每次新建的对象/数组/箭头函数,塞一个就全废。
const AgentTurnCard = memo(function AgentTurnCard({ items, running, showFull, sid, cwd, liveInput, anchorTs, waiting, turnStart, retry, authCredAt, keyProvider, onOpenKeys, onResend, onShowTurn, onPermission, agentLabel }: { items: TimelineItem[]; running: boolean; showFull?: boolean; sid?: string; cwd: string; liveInput?: number; anchorTs: number; waiting?: boolean; turnStart?: number; retry?: ApiRetry | null; authCredAt?: number; keyProvider?: string; onOpenKeys?: () => void; onResend?: () => void; onShowTurn: (ts: number) => void; onPermission: OnPermission; agentLabel?: string }) {
  const { t } = useTranslation();
  const { authAction } = useApi();
  // 详情按钮。放这儿而不是让调用方传 () => onShowTurn(anchor):那样每轮都是新函数,memo 白做。
  const onClick = () => onShowTurn(anchorTs);
  // 本轮结算行(耗时/token)。跟着 items 走 —— 原来在调用处现算,每次都是新对象,同样顶掉 memo。
  const settle = useMemo(() => running ? null : aggregateRound(items, anchorTs || items[0]?.ts), [running, items, anchorTs]);
  // 改动是从这条用户消息起累计的,后台任务续跑轮的 result 也带一份 —— 取最后一份就是整轮的
  const changes = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) { const it = items[i]; if (it.kind === "result" && it.changes) return it.changes; }
  }, [items]);
  // 待授权请求就地放在卡片内部,不另起一张卡。AskUserQuestion 改在输入框处强制作答,不塞进卡片。
  const pendingPerms = items.filter((it): it is Extract<TimelineItem, { kind: "permission" }> => it.kind === "permission" && !it.decision && it.toolName !== "AskUserQuestion");
  const todos = useMemo(() => latestTodos(items, t), [items, t]);
  const progress = useMemo(() => turnProgress(items, todos), [items, todos]);
  const fallback = items.find((it): it is Extract<TimelineItem, { kind: "fallback" }> => it.kind === "fallback");
  const now = useNow(running);
  // 本轮起点=组内首个动作。但请求还没通时(API 在退避重发)组里一个 item 都没有,
  // 光靠 items[0] 会让"本轮耗时"死钉在 0s —— 退避几分钟界面上依然是 0s,看着像整个卡死了。
  // 回退到发起本轮的那条用户消息 ts,等待期一样在走秒。
  const startTs = items[0]?.ts ?? turnStart;
  const elapsed = startTs ? Math.max(0, now - startTs - permWaitMs(items, now)) : 0; // 扣掉等用户选择的时间
  // 气泡右上角时间 = 本轮回复完成时刻(优先结算行 ts,回退到最后一个动作);运行中还没完成则不显示
  const doneTs = settle?.ts ?? items[items.length - 1]?.ts;
  // 这两个都要把整轮 items 扫一遍(usedMemories 还带正则和字符串清洗),而每张历史卡片每次重渲染都在重扫。
  // items 引用由上面那个 turns memo 保住:timeline 没动的重渲染(跑秒、用量轮询、hover)这里直接跳过。
  const { skills, mcps, activeSkills, activeMcps } = useMemo(() => usedSkillsMcp(items), [items]);
  const memDir = useCustomMemoryDir(cwd); // 记忆改存到同步盘时,那个目录下的读写也算记忆引用
  const memories = useMemo(() => usedMemories(items, memDir), [items, memDir]); // 本轮触达的记忆(引用 / 更新)
  const memRefs = memories.filter((m) => m.action === "read");
  const memUpdates = memories.filter((m) => m.action !== "read");
  const md = useMemo(() => makeMdComponents(cwd), [cwd]); // 稳定 components 身份:否则每次轮询重渲染都换新组件函数,react-markdown 整树重挂,路径菜单被卸载
  // 一轮里的正文常被工具调用切成好几段(每段一条 agent_text),而且下一段往往直接续着上一段的句子写
  // (…确保 Mermaid → [跑一下] → 图能渲染。)。只渲染最后一条 = 正文缺一大截、还从半截句子开头,所以全都要,按顺序拼。
  //
  // 但"拼成一整块"在有 AskUserQuestion 的回合里会毁掉可读性:agent 问 → 用户选 → agent 接着说,
  // 这三步全糊成一大段 Markdown,而用户自己选了什么根本不显示(下面 pendingPerms 把已作答的 ask 排除了)。
  // 所以按时间顺序切段:连续的 agent_text 照旧合并(保住续句),遇到已作答的 ask 就断开并插入选择块。
  const segments = useMemo<TurnSeg[]>(() => {
    if (!showFull) return [];
    const out: TurnSeg[] = [];
    let buf: string[] = [];
    const flush = () => { const t = buf.join("\n\n").trim(); if (t) out.push({ kind: "text", text: t }); buf = []; };
    for (const it of items) {
      if (it.kind === "agent_text" && it.text.trim()) buf.push(stripSummary(it.text.trim()));
      else if (it.kind === "permission" && it.toolName === "AskUserQuestion" && it.decision) {
        flush();
        out.push({ kind: "choice", answer: it.answer });
      }
    }
    flush();
    return out;
  }, [items, showFull]);
  const hasBody = segments.length > 0;
  // waiting:任务清单已空、正等续跑那一小会儿(bgWait 闩锁还没清)也保持等待态,
  // 否则会闪一下完成态再跳回运行中。
  return (
    <div className={`agent-turn-card bubble ${running ? "running" : ""} ${waiting ? "bg-wait" : ""}`}>
      <div className="agent-turn-body" data-reply-label={!running && hasBody ? "" : undefined}>
        {running
          ? <WorkBody items={items} todos={todos} progress={progress} waitingForPermission={pendingPerms.length > 0} elapsed={elapsed} liveInput={liveInput} />
          : <><b>{agentLabel || t("回复")}</b>{hasBody ? null : <small>{workSummary(items, t)}</small>}</>}
      </div>
      {!running && progress && (
        <div className="turn-progress-summary"><ProgressCount progress={progress} />{progress.note && <span>{progress.note}</span>}</div>
      )}
      {fallback && (
        <div className="bubble-note model-fallback" title={t("所选模型的安全过滤拦下了这条请求,服务端改由另一个模型作答。之后整个会话会沿用它,可在输入框下方的模型菜单切回。")}>
          <TriangleAlert size={13} />
          <span>{t("{{from}} 拒答了这条请求,已由 {{to}} 接手;本会话后续沿用 {{to}},可在下方模型菜单切回", { from: shortModelName(fallback.from), to: shortModelName(fallback.to) })}</span>
        </div>
      )}
      {hasBody && (
        <div className="agent-turn-full md agent-copy">
          {segments.map((s, i) => s.kind === "text"
            ? <Markdown key={i} remarkPlugins={[remarkGfm]} rehypePlugins={mdRehype} components={md}>{s.text}</Markdown>
            : <TurnChoice key={i} answer={s.answer} />)}
        </div>
      )}
      {memUpdates.length > 0 && <MemoryRefs memories={memUpdates} kind="update" cwd={cwd} />}
      {memRefs.length > 0 && <MemoryRefs memories={memRefs} kind="ref" cwd={cwd} />}
      {pendingPerms.map((item) => <Item key={item.requestId} item={item} cwd={cwd} onAgentClick={onClick} onPermission={onPermission} agentLabel={agentLabel} />)}
      {settle && !settle.aborted && failedEdits(items).allFailed && (
        <div className="bubble-warn">{t("⚠ 本轮 {{n}} 处文件编辑全部失败,改动可能未落地", { n: failedEdits(items).failed })}</div>
      )}
      {settle?.isError && items.some((it) => it.kind === "agent_text" && AUTH_FAIL.test(it.text)) && (
        // 凭证在这轮失败之后被重写过 = 已重新登录(切回窗口时侧栏会刷新 auth_status,这条跟着变)。
        // 只认凭证时刻、不认 loggedIn:令牌在服务端过期时本地凭证还在,loggedIn 一直是 true。
        keyProvider
          ? <div className="bubble-warn auth-fail">
              <span>{t("{{name}} 的 API Key 无效。到设置里换新 key 后再发一次这条消息。", { name: keyProvider })}</span>
              {onOpenKeys && <button className="primary" {...btnPress(onOpenKeys)}>{t("去设置")}</button>}
            </div>
          : (authCredAt ?? 0) > (items[items.length - 1]?.ts ?? 0)
          ? <div className="bubble-warn auth-fail ok">
              <span>{onResend ? t("Claude 已重新登录,重发这条消息即可继续。") : t("Claude 已重新登录。")}</span>
              {onResend && <button className="primary" {...btnPress(onResend)}>{t("重发")}</button>}
            </div>
          : <div className="bubble-warn auth-fail">
              <span>{t("Claude 登录已失效。重新授权后再发一次这条消息。")}</span>
              <button className="primary" {...btnPress(() => authAction("claude", "login"))}>{t("去登录")}</button>
            </div>
      )}
      {/* 坏图:重试无用,必须先把它从历史里弄走。不写清楚的话用户只会一直重发同一条消息。 */}
      {items.some((it) => it.kind === "agent_text" && BAD_IMAGE.test(it.text)) && (
        <div className="bubble-warn">{t("⚠ 历史里有一张图服务端读不了,每轮都会被剔除 —— 重试没用。先 /clear 清空上下文(或 /compact 压缩)再发一次;要它看图就重新贴图,或直接给文件路径让它自己读。")}</div>
      )}
      {/* 退避重发中:没这条的话,整段等待期界面上只有一句"正在思考…",看着与卡死无异 */}
      {running && retry && (
        <div className="bubble-warn">{retry.status === 529
          ? t("⏳ 服务端过载(529),正在第 {{n}}{{max}} 次重试…", { n: retry.attempt, max: retry.max != null ? `/${retry.max}` : "" })
          : t("⏳ 请求失败{{code}},正在第 {{n}}{{max}} 次重试…", { code: retry.status ? `(${retry.status})` : "", n: retry.attempt, max: retry.max != null ? `/${retry.max}` : "" })}</div>
      )}
      {!running && sid && !!changes?.files.length && <TurnChanges sid={sid} ch={changes} />}
      {settle && <RoundMeta r={settle} doneTs={!running ? doneTs : undefined} />}
      {(skills.length > 0 || mcps.length > 0) && <SkillMcpTags skills={skills} mcps={mcps} activeSkills={activeSkills} activeMcps={activeMcps} />}
      {/* 详情只由这个箭头触发(不再点整个气泡);圆形外框增大点击面积 */}
      <button className="bubble-arrow" title={t("查看本轮详情")} {...btnPress(onClick)}><ChevronRight size={14} /></button>
    </div>
  );
});

// 气泡底部结算行:本轮耗时 + token 输入/输出(含缓存命中率)
function RoundMeta({ r, doneTs }: { r: TimelineItem & { kind: "result" }; doneTs?: number }) {
  const { t } = useTranslation();
  const inTok = (r.usage?.input_tokens ?? 0) + (r.usage?.cache_read_input_tokens ?? 0) + (r.usage?.cache_creation_input_tokens ?? 0);
  const outTok = r.usage?.output_tokens ?? 0;
  const inCached = r.usage?.cache_read_input_tokens ?? 0; // 命中缓存的输入数(绝对值)
  const inUncached = inTok - inCached; // 未命中缓存的输入数
  const prefix = r.aborted ? t("用户终止，耗时") : r.isError ? t("本轮出错，耗时") : t("本轮耗时");
  // 完成时间在"本轮耗时"左边(气泡内)
  return <div className={`bubble-meta ${r.aborted ? "aborted" : ""}`}>{doneTs && <span className="bubble-time">{fmtClock(doneTs)}</span>}{prefix}{fmtDuration(r.durationMs)}{t(" · 输入 {{n}} tokens", { n: fmtTok(inUncached) })}{inCached > 0 ? t("(+缓存{{n}})", { n: fmtTok(inCached) }) : ""}{t(" · 输出 {{n}} tokens", { n: fmtTok(outTok) })}</div>;
}

// 后台任务的输出文件边跑边追加,2s 拉一次。折叠着的 bar 和展开的弹窗都要读,抽出来共用。
function useTailFile(path?: string) {
  const [out, setOut] = useState<string | null>(null);
  useEffect(() => {
    if (!path) { setOut(null); return; }
    let alive = true;
    const pull = () => invoke<string>("read_file", { path })
      .then((c) => { if (alive) setOut(c); }).catch(() => { if (alive) setOut(null); });
    pull();
    const timer = window.setInterval(pull, 2000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [path]);
  return out;
}

// docker 拉镜像的进度。后台任务的 stdout 不是 TTY,docker 这时不画进度条,改成一行一条状态:
//   docker pull          "<层id> Pulling fs layer" / "<层id> Pull complete"      —— 只有层状态,没有字节数
//   docker compose pull  上面这些之外,还多 "<层id> Downloading 12.3MB"(累计值,会往上涨)
//                        和镜像级的 "Image redis:7 Pulling" / "Image redis:7 Pulled"
// 所以裸 docker pull 只能给出层进度,compose 才能连已下载字节一起给。两者都拿不到「总大小」——
// docker 压根没打印过分母,所以只报已下载多少,不报百分比(编不出来的数就别编)。
const BYTE_UNIT: Record<string, number> = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9 };
type DockerStat = { layers: number; layersDone: number; imgs: number; imgsDone: number; bytes: number };
function dockerStat(out: string): DockerStat | null {
  const layers = new Set<string>(), done = new Set<string>();
  const bytes = new Map<string, number>();
  let imgs = 0, imgsDone = 0;
  for (const ln of out.split("\n")) {
    let m;
    // 冒号是可选的:裸 docker pull 写 "58dee6a49ef1: Pulling fs layer",compose 写 " 58dee6a49ef1 Pulling fs layer 0B"
    if ((m = ln.match(/^\s*([0-9a-f]{8,}):?\s+Pulling fs layer/))) layers.add(m[1]);
    else if ((m = ln.match(/^\s*([0-9a-f]{8,}):?\s+Pull complete/))) { layers.add(m[1]); done.add(m[1]); }
    else if ((m = ln.match(/^\s*([0-9a-f]{8,}):?\s+Downloading\s+([\d.]+)\s*([kKMG]?B)\b/))) {
      layers.add(m[1]);
      // 每层报的是该层已下载的累计量,层下完后会跳回 "Download complete 0B" —— 取见过的最大值,别被那个 0 抹掉
      bytes.set(m[1], Math.max(bytes.get(m[1]) ?? 0, parseFloat(m[2]) * (BYTE_UNIT[m[3]] ?? 1)));
    }
    else if (/^\s*Image\s.*\sPulling\s*$/.test(ln)) imgs++;
    else if (/^\s*Image\s.*\sPulled\s*$/.test(ln)) imgsDone++;
  }
  if (!layers.size && !imgs) return null;   // 不是 docker 的输出,交给"显示最后一行"那条路
  let total = 0;
  for (const v of bytes.values()) total += v;
  return { layers: layers.size, layersDone: done.size, imgs, imgsDone, bytes: total };
}
const fmtBytes = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(1)}GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}MB` : `${Math.round(n / 1e3)}kB`;

// 速度与预计剩余。速度只看最近 60 秒:前面的准备阶段、中途变快变慢都不该一直拖着平均数。
// 样本每秒最多记一个;进度倒退或总数变了(换阶段、重跑)就从头量。
// 保守起见,跨度不到 10 秒不给速度,进度不到 5% 不给预计剩余 —— 早期样本太少,估出来的数乱跳。
const RATE_WINDOW = 60_000;
function useRate(p: Progress | null): { rate: number | null; eta: number | null } {
  const buf = useRef<{ total: number | null; s: { done: number; ms: number }[] }>({ total: null, s: [] });
  if (!p) { buf.current = { total: null, s: [] }; return { rate: null, eta: null }; }
  const ms = Date.now();
  let { s } = buf.current;
  if (buf.current.total !== p.total || (s.length && p.done < s[s.length - 1].done)) buf.current = { total: p.total, s: (s = []) };
  if (!s.length || ms - s[s.length - 1].ms >= 1000) s.push({ done: p.done, ms });
  while (s.length > 2 && ms - s[1].ms >= RATE_WINDOW) s.shift(); // s[0] 留「刚好早于窗口」的那个,跨度才够 60 秒
  const span = ms - s[0].ms;
  const rate = span >= 10_000 && p.done > s[0].done ? (p.done - s[0].done) / span : null; // 一分钟没动 → 不给速度,也就不给预计剩余
  const eta = rate && p.total != null && (p.pct ?? 0) >= 5 ? (p.total - p.done) / rate : null;
  return { rate, eta };
}
// 预计剩余只给到分钟:速度在抖,秒级数字每 2 秒乱跳一次,反而看着不准
const fmtEta = (ms: number) => { const m = Math.round(ms / 60000); return m < 1 ? "<1min" : m < 60 ? `${m}min` : `${Math.floor(m / 60)}h${m % 60}min`; };
function BgProgress({ p }: { p: Progress }) {
  const { t } = useTranslation();
  const { rate, eta } = useRate(p);
  // 没总数:条子换成来回走的不定进度,文字给计数 + 速度
  if (p.pct == null) return <span className="bgt-prog">
    <span className="bgt-prog-track"><span className="bgt-prog-fill indet" /></span>
    <span className="bgt-prog-text">{t("已完成 {{n}}", { n: p.done })}{rate ? ` · ${fmtRate(rate)}` : ""}</span>
  </span>;
  return <span className="bgt-prog">
    <span className="bgt-prog-track"><span className="bgt-prog-fill" style={{ width: `${p.pct}%` }} /></span>
    <span className="bgt-prog-text">{fmtPct(p.pct)}{p.total !== 100 || !Number.isInteger(p.done) ? ` · ${p.done}/${p.total}` : ""}{eta != null ? t(" · 预计还要 {{d}}", { d: fmtEta(eta) }) : ""}</span>
  </span>;
}

// 弹窗里的一条后台任务。shell 任务的输出文件边跑边追加,2s 拉一次当进度看;
// 子 agent 的产物不落在这个路径下(只能拿到 agentId),只展示它领到的任务描述。
function BgTaskItem({ task }: { task: BgTask }) {
  const { t } = useTranslation();
  const out = useTailFile(task.out);
  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => { const el = preRef.current; if (el) el.scrollTop = el.scrollHeight; }, [out]); // 贴着最新一行,和终端一样
  const lines = useMemo(() => (out ? stripOsc(out).replace(/\s+$/, "").split("\n") : []), [out]); // OSC 在终端里不可见,原样贴出来是乱码
  const prog = useMemo(() => progressOf(out), [out]);
  return <div className="bgt-item">
    <div className="bgt-item-head">
      <span className={`bgt-badge ${task.service ? "svc" : task.kind}`}>{task.watch ? t("监视") : task.service ? t("常驻服务") : task.kind === "shell" ? t("命令") : task.kind === "workflow" ? t("工作流") : t("子 agent")}</span>
      <b title={task.title}>{task.title}</b>
      {task.out && <span className="muted">{t("{{n}} 行输出", { n: lines.length })}</span>}
    </div>
    {prog && <BgProgress p={prog} />}
    {task.summary && <div className="bgt-summary">{task.summary}</div>}
    {task.body && <pre className="bgt-cmd">{task.body}</pre>}
    {task.out && <pre className="bgt-out" ref={preRef}>{lines.slice(-200).join("\n") || t("（还没有输出）")}</pre>}
  </div>;
}
// 输入框上方那条"后台任务运行中":点开看每个任务的内容和实时输出
function BgTasksBar({ tasks }: { tasks: BgTask[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0); // 弹窗内当前查看的任务 tab
  useEffect(() => { if (active >= tasks.length) setActive(0); }, [tasks.length, active]); // eslint-disable-line react-hooks/exhaustive-deps
  const cur = tasks[active];
  // 实时计时。没它的时候这条只有一个脉冲点,而气泡底下还挂着已结算那轮的"本轮耗时",
  // 一个几分钟的构建看着就像卡死了 —— 其实电平一清(SDK 的 background_tasks_changed)0.2s 内就续跑。
  const now = useNow(true);
  const born = useRef(Date.now()); // 找不到启动记录的任务没有 ts:退回「这条 bar 出现的时刻」,别拿 now 当起点(那样永远显示已跑 0s)
  // 常驻服务不会自己结束,「完成后会自动继续」对它是假话:只剩服务时换一套文案;混着普通任务时计时只算要等的那些
  const waits = tasks.filter((k) => !k.service);
  const svcN = tasks.length - waits.length;
  // 不用等的全是监视命令(tail -f 之类)时叫「监视」,混着端口服务就统称「常驻服务」
  const allWatch = tasks.every((k) => !k.service || k.watch);
  const since = Math.min(...(waits.length ? waits : tasks).map((t) => t.ts ?? born.current));
  // 折叠着也读输出,把进度顶到 bar 上 —— 拉几个 G 的镜像时,只有一个"已跑 3min"跟卡死没区别。
  // ponytail: 只跟第一个有输出文件的 shell 任务。同时跑两条命令时另一条的进度得点开看,
  //           合并多路进度要嘛串味要嘛占两行,不值当。
  const lead = tasks.find((k) => k.out);
  const out = useTailFile(lead?.out);
  const stat = useMemo(() => (out ? dockerStat(out) : null), [out]);
  // 不是 docker 时认通用进度(635/1000、[3/12]、45%),见 lib/bgprogress.ts
  const prog = useMemo(() => (stat ? null : progressOf(out)), [stat, out]);
  // 速度靠两次轮询之间的字节差。docker 不给总大小,所以只有速率没有百分比。
  const prev = useRef<{ b: number; ms: number } | null>(null);
  const [speed, setSpeed] = useState(0);
  useEffect(() => {
    if (!stat) { prev.current = null; setSpeed(0); return; }
    const ms = Date.now(), p = prev.current;
    if (p && ms > p.ms) setSpeed(Math.max(0, ((stat.bytes - p.b) / (ms - p.ms)) * 1000));
    prev.current = { b: stat.bytes, ms };
  }, [stat]);
  const summary = useMemo(() => {
    if (stat) {
      const parts: string[] = [];
      if (stat.imgs) parts.push(t("镜像 {{a}}/{{b}}", { a: stat.imgsDone, b: stat.imgs }));
      if (stat.layers) parts.push(t("层 {{a}}/{{b}}", { a: stat.layersDone, b: stat.layers }));
      if (stat.bytes) parts.push(fmtBytes(stat.bytes));
      if (speed > 1e3) parts.push(`${fmtBytes(speed)}/s`);
      return parts.join(" · ");
    }
    // 不是 docker 就退回最后一行非空输出:不用写解析器,任何命令都有效
    const last = out && unmark(stripOsc(out).replace(/\s+$/, "").split("\n").filter((l) => l.trim()).pop() ?? "");
    if (last) return last.slice(-120);
    // 没有输出文件的(子 agent、后台 MCP 调用):SDK task_progress 的一句话进度,见 store.tsx bgSummary
    return tasks.find((k) => k.summary)?.summary ?? "";
  }, [stat, speed, out, tasks, t]);
  return <>
    <button className="bubble-bg-wait" {...btnPress(() => { setOpen(true); setActive(0); })} title={t("查看后台任务内容与实时输出")}>
      <span className="bg-wait-l1">
        {waits.length
          ? <><i className="bg-wait-dot" />{t("后台任务运行中")}{waits.length > 1 ? t(" · {{n}} 个", { n: waits.length }) : ""}{t(" · 已跑 ")}<span className="bgt-dur">{fmtDurationSec(now - since)}</span>{t("，完成后会自动继续")}{svcN ? (allWatch ? t(" · 另有 {{n}} 个监视", { n: svcN }) : t(" · 另有 {{n}} 个常驻服务", { n: svcN })) : ""}</>
          : <><i className="bg-wait-dot svc" />{allWatch ? t("监视运行中") : t("常驻服务运行中")}{svcN > 1 ? t(" · {{n}} 个", { n: svcN }) : ""}{t(" · 已跑 ")}<span className="bgt-dur">{fmtDurationSec(now - since)}</span>{t("，不影响继续对话")}</>}
        <ChevronRight size={13} className="bgt-chevron" />
      </span>
      {prog && <BgProgress p={prog} />}
      {summary && <span className="bg-wait-l2" title={summary}>{summary}</span>}
    </button>
    {open && cur && createPortal(
      <div className="commit-modal-overlay" onMouseDown={() => setOpen(false)}>
        <div className="commit-modal bgt-modal" onMouseDown={(e) => e.stopPropagation()}>
          <div className="commit-modal-title"><Loader2 size={15} className="ico-spin" /> {t("后台任务（{{n}}）", { n: tasks.length })}</div>
          <div className="bgt-tabs">
            {tasks.map((t, i) => (
              <button key={t.id} className={`bgt-tab ${i === active ? "cur" : ""}`} title={t.title} {...btnPress(() => setActive(i))}>
                <span className={`bgt-tab-dot ${t.service ? "svc" : t.kind}`} />
                <span className="bgt-tab-title">{t.title}</span>
              </button>
            ))}
          </div>
          <div className="bgt-pane"><BgTaskItem key={cur.id} task={cur} /></div>
          <div className="commit-modal-actions"><button type="button" {...btnPress(() => setOpen(false))}>{t("关闭")}</button></div>
        </div>
      </div>, document.body)}
  </>;
}

// 本轮用到的 Skills / MCP 标签。active* = 此刻正在跑的(工具还没回结果),加 .active 闪烁。
export function SkillMcpTags({ skills, mcps, activeSkills, activeMcps }: { skills: string[]; mcps: string[]; activeSkills?: Set<string>; activeMcps?: Set<string> }) {
  const { t } = useTranslation();
  return <div className="skill-mcp-tags">
    {skills.map((s) => <span key={`s-${s}`} className={`smtag smtag-skill ${activeSkills?.has(s) ? "active" : ""}`} title={`Skill: ${s}${activeSkills?.has(s) ? t("(运行中)") : ""}`}><Puzzle size={12} /> {s}</span>)}
    {mcps.map((m) => <span key={`m-${m}`} className={`smtag smtag-mcp ${activeMcps?.has(m) ? "active" : ""}`} title={`MCP: ${m}${activeMcps?.has(m) ? t("(运行中)") : ""}`}><Plug size={12} /> {m}</span>)}
  </div>;
}

// 从一回合的工具调用里提取用到的 Skills 和 MCP 服务器。
// 顺序 = 首次使用顺序(Set 保序);active* = 有工具还没回结果 = 此刻正在跑,给闪烁用。
// 打开记忆中心并定位到某条(App 监听 cc-open-memory)
const jumpToMemory = (file: string) => window.dispatchEvent(new CustomEvent("cc-open-memory", { detail: { file } }));

// 气泡里的记忆动作条:kind=ref → "N 条记忆引用";kind=update → "更新了 N 条记忆"。
// 点条 → 弹窗逐条显示(不再 inline 展开:inline 撑高气泡、折叠又收不回来);条目标题可点 → 跳记忆中心高亮定位。
function MemoryRefs({ memories, kind, cwd }: { memories: MemRef[]; kind: "ref" | "update"; cwd: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const md = useMemo(() => makeMdComponents(cwd), [cwd]);
  const label = kind === "update" ? t("更新了 {{n}} 条记忆", { n: memories.length }) : t("{{n}} 条记忆引用", { n: memories.length });
  return (
    <div className={`mem-refs ${kind === "update" ? "mem-update" : ""}`}>
      <button className="mem-refs-toggle" {...btnPress(() => setOpen(true))} title={kind === "update" ? t("本轮回复新增/更新的记忆") : t("本轮回复引用到的记忆")}>
        <ChevronRight size={13} /> <Brain size={13} /> {label}
      </button>
      {open && createPortal(
        <div className="commit-modal-overlay" onMouseDown={() => setOpen(false)}>
          <div className="commit-modal mem-refs-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="commit-modal-title mem-refs-head"><Brain size={15} /> {label}</div>
            <div className="mem-refs-list">
              {memories.map((m) => (
                <article key={m.file} className="mem-ref-item">
                  <button className="mem-ref-title" title={t("在记忆中心查看")} {...btnPress(() => { jumpToMemory(m.file); setOpen(false); })}>
                    <span className="mem-ref-name">{m.title}</span>
                    <ChevronRight size={12} />
                  </button>
                  <div className="mem-ref-file" title={m.file}>{m.file}</div>
                  {/* Edit 的改动块:改前一段(删)、改后一段(增)。有全文时改动块放上面,全文在下面 */}
                  {m.edits.map((e, i) => (
                    <div key={i} className="mem-ref-diff">
                      {e.old && <pre className="mem-ref-del">{e.old}</pre>}
                      {e.new && <pre className="mem-ref-add">{e.new}</pre>}
                    </div>
                  ))}
                  {m.body
                    ? <div className="mem-ref-body md"><Markdown remarkPlugins={[remarkGfm]} rehypePlugins={mdRehype} components={md}>{m.body}</Markdown></div>
                    : !m.edits.length && <div className="mem-ref-none">{t("这条本轮被改写过，正文到记忆中心看")}</div>}
                </article>
              ))}
            </div>
            <div className="commit-modal-actions">
              <button type="button" {...btnPress(() => setOpen(false))}>{t("关闭")}</button>
            </div>
          </div>
        </div>, document.body)}
    </div>
  );
}

// 建议 chips 往回保留几轮。再多屏上就全是按钮,再少就回到"发一条消息按钮全没了"。
const SUGGEST_KEEP = 10;
// 压成一行再截断,给跨轮建议做定位摘要用(原文照旧在会话上下文里,这里只要够认出是哪一轮)
const clipLine = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n) + "…" : one;
};

// 今天的只给时分;昨天及更早补日期(跨年再补年份)—— 长会话翻上去全是 "12:47",
// 分不清是刚才还是上周。日期只在需要时出现,今天的消息不平白变长。
function fmtClock(ts?: number) {
  if (!ts) return "";
  const d = new Date(ts), now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hm;
  if (i18n.language === "zh") {
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}年${md} ${hm}`;
  }
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}/${md} ${hm}`;
}

// 正在工作气泡里的动态副标题:显示 agent 最近一次动静 —— 流式文本的最新一行、
// 或正在跑的工具/终端命令。让"Agent 正在工作"能实时反映此刻在干嘛。
// 顶栏分支行那排按钮走 btnPress(mousedown 语义,见 lib/utils):click 在 WKWebView 里会被吞掉第一次。

// 活流:多行日志(读写文件/命令/正文),底部对齐。气泡高度随行数从 min 长到 max 后封顶,
// 之后最新一行从底部冒出、把旧行往上挤出视口,顶部 mask 渐隐 —— 快速刷屏,像 agent 在飞速干活。
// memo 起来:耗时那行每 200ms 变一次,不隔开的话这 200 个 div 跟着每秒重建 5 次,纯白干。
const WorkStream = memo(function WorkStream({ feed }: { feed: FeedLine[] }) {
  const { t } = useTranslation();
  return (
    <div className={`work-stream ${feed.length > 10 ? "tall" : ""}`}>
      {feed.length
        ? feed.map((ln, i) => <div key={i} className={`ws-line ${ln.c ? "ws-" + ln.c : ""} ${i === feed.length - 1 ? "cur" : ""}`} title={ln.t}>{ln.t}</div>)
        : <div className="ws-line cur">{t("正在思考…")}</div>}
    </div>
  );
});

// 运行中气泡主体:头部(状态 + todo 进度条)/ 双栏(左 1/4=阶段清单,右 3/4=红框活流)/ 耗时。
// 拆分了步骤(有 todo)→ 左栏步骤 + 右栏活流;没拆步骤 → 单栏,整栏只显红框活流。
function ProgressCount({ progress }: { progress: TurnProgress }) {
  const { t } = useTranslation();
  return (
    <span className="work-progress">
      {progress.pct !== null && <span className="wp-track" aria-hidden="true"><span className="wp-fill" style={{ width: `${progress.pct}%` }} /></span>}
      <span className="wp-num">{progress.total === null ? t("已处理 {{n}} 项", { n: progress.done }) : `${progress.done}/${progress.total}`}</span>
      {progress.source === "report" && <span className="wp-source">{t("Agent 汇报")}</span>}
    </span>
  );
}

function WorkBody({ items, todos, progress, waitingForPermission, elapsed, liveInput }: { items: TimelineItem[]; todos: TodoRow[]; progress: TurnProgress | null; waitingForPermission: boolean; elapsed: number; liveInput?: number }) {
  const { t } = useTranslation();
  const feed = useMemo(() => workFeed(items, t), [items, t]); // 红框活流:正文行 + 读写/命令动作,按序抹平成日志行
  const hasSteps = todos.length > 0;
  return (
    <>
      <div className="work-head">
        <b>{t("Agent 正在工作")}<span className="dots-anim"><i>.</i><i>.</i><i>.</i></span></b>
        {progress && <ProgressCount progress={progress} />}
        {waitingForPermission && <span className="wp-source">{t("待确认")}</span>}
      </div>
      <div className={`work-cols ${hasSteps ? "" : "single"}`}>
        {hasSteps && (
          <div className="work-left">
            {todos.map((t, i) => <div key={i} className={`todo-row ${t.status}`} title={t.content}><span className="todo-ico" />{t.content}</div>)}
          </div>
        )}
        <div className="work-right">
          <WorkStream feed={feed} />
        </div>
      </div>
      <small className="work-meta">{t("本轮耗时 {{d}} · 输入 {{n}} tokens", { d: fmtDurationSec(elapsed), n: fmtTok(liveInput) })}</small>
    </>
  );
}

function workSummary(timeline: TimelineItem[], t: (key: string) => string) {
  const last = [...timeline].reverse().find((item) =>
    (item.kind === "agent_text" && item.text?.trim()) || item.kind === "tool" || item.kind === "terminal");
  if (last?.kind === "agent_text") {
    const lines = last.text.trim().split("\n").filter((l) => l.trim());
    return lines[lines.length - 1]?.slice(0, 80) ?? t("正在思考…");
  }
  if (last?.kind === "tool") return `${last.result !== undefined ? t("已执行") : t("正在执行")} ${last.name} ${summarizeInput(last.name, last.input)}`.trim().slice(0, 80);
  if (last?.kind === "terminal") return `${last.pending ? t("运行命令") : t("已运行")} ${last.command}`.slice(0, 80);
  return t("正在思考…");
}

function SessionStats({ session }: { session: Session }) {
  const { t } = useTranslation();
  // 只记 agent 干活的时间:各轮 result 的耗时累加,空闲/等人的时间不算(以前拿 now - 会话创建时刻,挂一个月就是 700 多小时)。
  // 正在跑的这一轮还没有 result,从它的第一条 user 消息起算补上。
  let live = 0;
  if (session.status === "running") {
    let t0: number | undefined;
    for (let i = session.timeline.length - 1; i >= 0; i--) {
      const it = session.timeline[i];
      if (it.kind === "result") break;
      if (it.kind === "user") t0 = it.ts;
    }
    if (t0) live = Math.max(0, Date.now() - t0);
  }
  const duration = (session.workMs ?? 0) + live;
  // hover 拆开总数:新输入 / 缓存写 / 缓存命中 / 输出。推理(thinking)SDK 不单列,归在输出里
  const cw = session.cacheWriteTokens ?? 0, cr = session.cacheReadTokens ?? 0;
  const fresh = Math.max(0, session.inputTokens - cw - cr);
  // 合计不含缓存命中:每轮都把整段上下文重读一遍,累加起来是几亿的虚高数,不代表真正新增的用量
  const total = Math.max(0, session.inputTokens - cr) + session.outputTokens;
  const detail = [
    t("输入 {{n}}(新)", { n: fresh.toLocaleString() }),
    t("缓存写入 {{n}}", { n: cw.toLocaleString() }),
    t("缓存命中 {{n}}(不计入合计)", { n: cr.toLocaleString() }),
    t("输出 {{n}}(含思考)", { n: session.outputTokens.toLocaleString() }),
    t("合计 {{n}}", { n: total.toLocaleString() }),
  ].join("\n");
  return <div className="session-stats"><span title={detail}>{fmtTok(total)} tokens</span><span>{fmtDurationCoarse(duration)}</span></div>;
}

// 终端一条 = 两个气泡:① 用户发的 shell 命令(用户头像 + ! 前缀)② 电脑回的日志(本地/SSH 电脑头像)
function CancelGit({runId}: {runId?: string}) {
  const {state, cancelGit} = useStore();
  const {t} = useTranslation();
  if (!runId || !state.gitRuns[runId]) return null;
  return <button className="git-cancel" onClick={() => cancelGit(runId)}>{t("取消 Git 操作")}</button>;
}

function TermRows({ item, cwd }: { item: Extract<TimelineItem, { kind: "terminal" }>; cwd: string }) {
  const { t } = useTranslation();
  // item.cwd 兜底成会话当前目录:sidecar 曾在 SSH 断开后发出不带 cwd 的 terminal_result
  // (那边已修),但坏数据一旦进了 timeline 就留在内存里 —— 裸 .startsWith 会让错误边界吃掉整页。
  const itemCwd = item.cwd || cwd;
  const ssh = !itemCwd.startsWith("/"); // SSH 的 cwd 是 "user@host:path",本地是绝对路径
  const shortCwd = itemCwd.replace(/^\/Users\/[^/]+/, "~");
  const hasOut = item.output.trim().length > 0;
  const host = ssh ? itemCwd.split(":")[0] : t("本地电脑");
  return (
    <>
      <div className="msg-row msg-row-user">
        <UserAvatar />
        <div className="msg-col">
          <div className="msg-name">{getUserName() || t("我")}</div>
          <div className="line line-user bubble term-cmd-bubble">
            <div className="line-body term-cmd-body">
              <span className="term-bang" title={t("shell 命令")}>!</span>
              <span className="term-cmd-text">{item.command}</span>
              {!item.pending && item.exitCode !== 0 && <span className="term-ec"><X size={11} />{item.exitCode}</span>}
            </div>
          </div>
          {item.ts && <span className="bubble-time">{fmtClock(item.ts)}</span>}
        </div>
      </div>
      <div className="msg-row msg-row-term">
        <ComputerAvatar ssh={ssh} />
        <div className="msg-col">
          <div className="msg-name">{host}</div>
          <div className="line line-term-out bubble">
            <BubbleActs text={item.command + (hasOut ? "\n" + item.output : "")} />
            {item.pending ? <>
              {hasOut && <TermOut text={item.output} cwd={cwd} live plain={ssh} />}
              <TermRunning since={item.ts} /><CancelGit runId={item.runId} />
            </> : <>
              {hasOut && <TermOut text={item.output} cwd={cwd} plain={ssh} />}
              {item.cwdChanged && <div className="term-cwd-line"><Folder size={13} /> {t("现在在 {{dir}}", { dir: shortCwd })}</div>}
              {!hasOut && !item.cwdChanged && <div className="term-cwd-line muted">{t("（无输出）")}</div>}
            </>}
          </div>
        </div>
      </div>
    </>
  );
}

// 用 # 选的 skill 发送时被 expandSkillTags 拼成 "Use the X skill." 触发句放在正文最前(agent 靠它触发)。
// 回显时把这些行剥出来,不当正文露出机器味英文,改到气泡底部渲染成 skill tag。老消息同样适用(格式恒定)。
const SKILL_TRIGGER = /^Use the (.+?) skill\.$/;
function splitSkillTriggers(blocks: any[]): { skills: string[]; blocks: any[] } {
  const skills: string[] = [];
  const out = blocks.map((b) => {
    if (b?.type !== "text") return b;
    const lines = b.text.split("\n");
    let i = 0;
    for (; i < lines.length; i++) { const m = SKILL_TRIGGER.exec(lines[i].trim()); if (!m) break; skills.push(m[1]); }
    if (i === 0) return b;                       // 开头不是触发句,原样保留
    const rest = lines.slice(i).join("\n").trim();
    return rest ? { ...b, text: rest } : null;   // 剥掉触发行;整块都是触发句则丢弃
  }).filter(Boolean);
  return { skills, blocks: out };
}

// skill / 插件 / MCP 共用一个 tag:用户视角它们都是"我点名要用的那个能力",
// 分三种颜色只会逼人多记一套色码,信息量却是零。
function RefTag({ name, raw }: { name: string; raw: string }) {
  return <span className="ref-tag" title={raw}><Puzzle size={12} /> {name}</span>;
}

const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// 行首的 /xxx:插件 / MCP / skill 的 prompt 型命令(选中后原样留在正文里发出去)。
// 只认行首且后面不跟 / —— 免得把 /Users/example/... 这类路径也收成 tag。
const SLASH_REF = /^\/([A-Za-z][\w:-]*)(?=[\s,.，。]|$)/;

// 正文里把 #skill 和行首 /command 就地渲染成 tag。names 来自被剥掉的 "Use the X skill."
// 触发句 —— 只认真正会被调用的那些,普通话题标签(#今天)保持纯文本。
// tag 之外的普通文本再过一遍 Linkify:自己发的消息里贴的路径/链接,与 agent 回复、终端输出一样点击可弹出操作菜单。
// 用户气泡里的引用卡片:点一下滚回被引用的那条消息并闪一下。
// 走搜索跳转同一条路(cc-focus-msg):原消息被窗口化折进「加载更早」、或停在「回到最新」之后,
// Chat 会撑开/挪动窗口滚过去,本地不够还会向 sidecar 补历史。会话 id 从所在时间线的 data-sid 取 ——
// 卡片埋在 memo 的 Item 里,为它订阅整个 store 不值当。
function QuoteCard({ from, ts, text }: { from: string; ts: number; text: string }) {
  const jump = (card: HTMLElement) => {
    const id = card.closest<HTMLElement>(".timeline[data-sid]")?.dataset.sid;
    if (!ts || !id) return;
    window.dispatchEvent(new CustomEvent("cc-focus-msg", { detail: { id, ts } }));
  };
  return (
    <div className="quote-card" title={text} onMouseDown={(e) => { if (e.button === 0) { e.preventDefault(); e.stopPropagation(); jump(e.currentTarget); } }}>
      <div className="quote-card-from"><Reply size={11} /> {from}</div>
      <div className="quote-card-text">{text}</div>
    </div>
  );
}

function RefText({ text, skills, cwd }: { text: string; skills: string[]; cwd: string }) {
  const out: ReactNode[] = [];
  let rest = text, k = 0;
  const plain = (s: string) => { if (s) out.push(<Linkify key={`p${k++}`} text={s} cwd={cwd} />); };
  const slash = SLASH_REF.exec(rest);
  if (slash) { out.push(<RefTag key={k++} name={slash[1]} raw={slash[0]} />); rest = rest.slice(slash[0].length); }
  if (skills.length) {
    const re = new RegExp(`#(${skills.map(reEsc).join("|")})(?=[\\s,.，。]|$)`, "g");
    let last = 0;
    for (const m of rest.matchAll(re)) {
      if (m.index > last) plain(rest.slice(last, m.index));
      out.push(<RefTag key={k++} name={m[1]} raw={m[0]} />);
      last = m.index + m[0].length;
    }
    rest = rest.slice(last);
  }
  plain(rest);
  return <>{out}</>;
}

function Item({ item, cwd, onPermission, onAgentClick, agentLabel }: { item: TimelineItem; cwd: string; onPermission: OnPermission; onAgentClick: () => void; agentLabel?: string }) {
  const { t } = useTranslation();
  const md = makeMdComponents(cwd);
  switch (item.kind) {
    case "user": {
      // 发出后与输入框一致:文本 + 图片标签内联混排(图片仍是标签,hover 看缩略图)
      let imgN = 0;
      const { skills: usedSkills, blocks: shownBlocks } = splitSkillTriggers(item.blocks);
      return (
        <div className="line line-user bubble">
          <div className="line-body user-msg">
            {shownBlocks.map((b, i) => {
              if (b.type === "text") {
                // 打头的 <reply-to> 渲染成引用卡片,不把标签原文露给用户
                const { quote, rest } = splitQuote(b.text);
                return <Fragment key={i}>
                  {quote && <QuoteCard from={quote.from} ts={quote.ts} text={quote.text} />}
                  {rest && <span className="user-text"><RefText text={rest} skills={usedSkills} cwd={cwd} /></span>}
                </Fragment>;
              }
              // 刚发的图带内联 base64;历史里的只有 blob 引用,hover/点击时才去 sidecar 取
              return b.type === "image" ? <ImgTag key={i} label={t("图片{{n}}", { n: ++imgN })}
                  src={b.source.type === "base64" ? `data:${b.source.media_type};base64,${b.source.data}` : undefined}
                  blob={b.source.type === "cc_blob" ? { key: b.source.key, mediaType: b.source.media_type } : undefined} />
              : null;
            })}
          </div>
          {/* 时间 + 输入 token 同在气泡内 meta 行,时间在左 */}
          <div className="bubble-meta">
            {item.ts && <span className="bubble-time">{fmtClock(item.ts)}</span>}
            {item.tokensInUncached !== undefined && <span title={t("本条消息未命中缓存的输入 token")}>{t("输入 {{n}} tokens", { n: fmtTok(item.tokensInUncached) })}</span>}
          </div>
        </div>
      );
    }
    case "agent_text":
      return (
        <button className={`line line-agent agent-message ${item.phase === "progress" ? "agent-progress" : "agent-final"}`} {...btnPress(onAgentClick)}>
          <span className="gutter gutter-agent">{item.phase === "progress" ? "↳" : "✦"}</span>
          <div className="line-body md agent-copy">
            {item.phase === "progress" && <div className="agent-phase">{t("执行说明")}</div>}
            {item.phase !== "progress" && <div className="agent-phase">{agentLabel || t("回复")}</div>}
            <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={mdRehype} components={md}>{item.text || (item.streaming ? "▍" : "")}</Markdown>
            {item.streaming && <span className="caret">▍</span>}
          </div>
          {item.tokensOut !== undefined && <span className="tok-tag" title={t("本条回复输出 token")}><ArrowDown size={11} />{fmtTok(item.tokensOut)}</span>}
        </button>
      );
    case "tool":
      return (
        <div className="line line-tool execution-item">
          <span className="gutter gutter-tool">⎿</span>
          <details className="tool-card">
            <summary>
              <Wrench size={13} /> {item.name}
              <span className="muted"> {summarizeInput(item.name, item.input)}</span>
              {item.result !== undefined && (item.isError ? <X size={13} className="tool-stat err" /> : <Check size={13} className="tool-stat ok" />)}
            </summary>
            <pre>{JSON.stringify(item.input, null, 2)}</pre>
            {item.result !== undefined && <pre className="tool-result">{typeof item.result === "string" ? item.result : JSON.stringify(item.result, null, 2)}</pre>}
          </details>
        </div>
      );
    case "permission":
      // AskUserQuestion:渲染成结构化问答卡,支持键盘/点击选择
      if (item.toolName === "AskUserQuestion" && Array.isArray(item.input?.questions)) {
        return (
          <div className="line line-perm">
            <span className="gutter gutter-perm"><CircleHelp size={15} /></span>
            <AskQuestionCard item={item} onSubmit={(msg) => onPermission(item.requestId, "deny", msg)} onCancel={() => onPermission(item.requestId, "deny", t("用户跳过了此问题,未作选择。"))} />
          </div>
        );
      }
      return (
        <div className="line line-perm">
          <span className="gutter gutter-perm"><Lock size={14} /></span>
          {item.toolName === "ExitPlanMode" && typeof item.input?.plan === "string"
            ? <PlanCard item={item} cwd={cwd} onPermission={onPermission} />
            : <PermissionCard item={item} cwd={cwd} onPermission={onPermission} />}
        </div>
      );
    case "terminal": {
      const shortCwd = (item.cwd || cwd).replace(/^\/Users\/[^/]+/, "~"); // 同 TermRows:cwd 可能缺失
      const ssh = !(item.cwd || cwd).startsWith("/");
      const hasOut = item.output.trim().length > 0;
      return (
        <div className="line line-term">
          <span className="gutter gutter-term">$</span>
          <div className="term-card">
            {/* 悬停显形的复制按钮:一键复制命令 + 输出;文本本身也可鼠标框选 */}
            <BubbleActs text={item.command + (hasOut ? "\n" + item.output : "")} />
            <div className="term-cmd" title={item.cwd}>{item.command}{item.exitCode !== 0 && <span className="term-ec"> <X size={11} />{item.exitCode}</span>}</div>
            {item.pending ? <>
              {hasOut && <TermOut text={item.output} cwd={cwd} live plain={ssh} />}
              <TermRunning since={item.ts} /><CancelGit runId={item.runId} />
            </> : <>
              {hasOut && <TermOut text={item.output} cwd={cwd} plain={ssh} />}
              {item.cwdChanged && <div className="term-cwd-line"><Folder size={13} /> {t("现在在 {{dir}}", { dir: shortCwd })}</div>}
              {!hasOut && !item.cwdChanged && <div className="term-cwd-line muted">{t("（无输出）")}</div>}
            </>}
          </div>
        </div>
      );
    }
    case "system":
      return (
        <div className="line line-system">
          <span className="gutter gutter-system">ℹ</span>
          <div className="line-body sys-text">{item.text}</div>
        </div>
      );
    case "compact": {
      // 运行中的滚动进度条只保留输入框上方那条(.compact-bar);timeline 里不再重复显示,避免两条一起滚
      if (item.running) return null;
      // SDK 不报压缩百分比,只有开始/结束 —— 运行中用不定态动画,结束后用 token 数说明压掉了多少
      const suffix = (item.preTokens ? ` · ${fmtTok(item.preTokens)} → ${fmtTok(item.postTokens)} tokens` : "")
        + (item.durationMs ? ` · ${(item.durationMs / 1000).toFixed(1)}s` : "");
      const title = item.error ? t("压缩未成功：{{error}}", { error: item.error })
        : item.running ? (item.auto ? t("上下文将满,正在自动压缩…") : t("正在压缩上下文…"))
        : t("上下文已压缩{{suffix}}", { suffix });
      return (
        <div className="line line-compact">
          <span className="gutter gutter-compact">✻</span>
          <div className="compact-card">
            <div className={`compact-title ${item.error ? "err" : ""}`}>{title}</div>
            {item.running && <div className="compact-track"><div className="compact-fill" /></div>}
          </div>
        </div>
      );
    }
    case "result": {
      const inTok = (item.usage?.input_tokens ?? 0) + (item.usage?.cache_read_input_tokens ?? 0) + (item.usage?.cache_creation_input_tokens ?? 0);
      const outTok = item.usage?.output_tokens ?? 0;
      // 只有 cache_read 才是“命中”。cache_creation 是本轮新建缓存，有成本但并未命中缓存。
      const inCached = item.usage?.cache_read_input_tokens ?? 0;
      // 当前 Anthropic 协议通常只缓存输入；仍兼容未来或其他适配器上报的输出缓存字段。
      const outCached = (item.usage?.cache_read_output_tokens ?? 0) + (item.usage?.cache_creation_output_tokens ?? 0);
      const cacheLabel = (cached: number, total: number) => cached > 0 && total > 0 ? t("（缓存{{rate}}）", { rate: fmtCacheRate(cached / total) }) : "";
      // 用户按停止也走 error 路径,但那不是故障,不该显示成"本轮出错"
      const prefix = item.aborted ? t("用户终止，耗时") : item.isError ? t("本轮出错，耗时") : t("本轮耗时");
      return (
        <div className="line">
          <span className="gutter">&nbsp;</span>
          <span className={`result-meta ${item.aborted ? "aborted" : ""}`}>
            {prefix}{fmtDuration(item.durationMs)}{t("，token输入{{n}}", { n: fmtTok(inTok) })}{cacheLabel(inCached, inTok)}{t("，token输出{{n}}", { n: fmtTok(outTok) })}{cacheLabel(outCached, outTok)}
          </span>
        </div>
      );
    }
  }
}

function fmtCacheRate(ratio: number) {
  if (ratio >= 1) return "100%";
  const percent = Math.max(0, ratio * 100);
  // 接近 100% 时保留两位且向下截断，避免 99.999% 被四舍五入伪装成 100%。
  if (percent >= 99) return `${(Math.floor(percent * 100) / 100).toFixed(2)}%`;
  if (percent >= 1) return `${percent.toFixed(1)}%`;
  return `${percent.toFixed(2)}%`;
}

// 图片标签:与输入框同款,hover 弹固定定位缩略图(不被时间线 overflow 裁剪),点击在独立窗口里看大图
export function ImgTag({ src, blob, label }: { src?: string; blob?: { key: string; mediaType: string }; label: string }) {
  const { t } = useTranslation();
  // 缩略图水平居中对齐标签中心,上方放不下就翻到下方;portal 到 body + 高 z-index,
  // 逃出气泡的 transform/opacity 造出的层叠上下文,才能盖住所有元素、不被别的气泡压住。
  const [pv, setPv] = useState<{ left: number; top: number; below: boolean } | null>(null);
  // 历史图只有引用:hover 时才取 512px 缩略图(预览就这么大,取原图纯浪费),点击时才取原图。
  // fetchBlob 自带 promise 缓存,同一张图第二次 hover 直接命中,不再发请求。
  const [thumb, setThumb] = useState<string | null>(null);
  const preview = src ?? thumb;
  return (
    <span className="img-tag"
      onMouseEnter={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        const below = r.top < 280; // 上方不够就翻到下方
        setPv({ left: r.left + r.width / 2, top: below ? r.bottom + 6 : r.top - 6, below });
        if (!src && blob && !thumb) fetchBlob(blob.key, blob.mediaType, false).then(setThumb);
      }}
      onMouseLeave={() => setPv(null)}
      // mousedown(而非 click):WKWebView 里看完大图关窗后主窗口刚拿回焦点,首个 click 会被"激活窗口"吞掉。
      // 和编辑器里的 onEditorMouseDown 保持一致,首次即到。
      onMouseDown={(e) => {
        e.preventDefault();
        if (src) { openImageWindow(src, label); return; }
        if (!blob) return;
        // 大图要现取,几 MB 的图有可感的等待 —— 先说一声,别像点了没反应
        toast(t("正在打开图片…"), "info", `blob:${blob.key}`);
        fetchBlob(blob.key, blob.mediaType, true).then((full) => {
          dismissToast(`blob:${blob.key}`);
          if (full) openImageWindow(full, label);
          else toast(t("图片已失效"), "error");
        });
      }}>
      <ImageIcon size={13} /> {label}
      {pv && preview && createPortal(
        <img className="img-preview-float" src={preview}
          style={{ left: pv.left, top: pv.top, transform: `translateX(-50%)${pv.below ? "" : " translateY(-100%)"}` }} />,
        document.body)}
    </span>
  );
}

// plan 模式的方案批准卡(ExitPlanMode)。通用权限卡把方案当 JSON 塞进 <pre>,整份 markdown 挤成一行 \n,没法读。
// 这里渲染成 markdown,并且批准时**显式**带上 setMode:SDK 给不给切模式的 suggestion 不一定,
// 不带的话批准完档位还挂在「只读规划」,agent 一动手就被拦。setMode 走 respondPermission 的 remember 通道,
// store 那边会顺手 dispatch + 发 set_perm_mode,界面档位和 sidecar 落盘一起对齐。
// 「继续改方案」= deny + 意见:SDK 把意见作为拒绝理由交给 agent,它留在 plan 模式里改。
const PLAN_ACTIONS = [
  { mode: "acceptEdits", label: "批准，自动接受编辑", decided: "已批准方案，切到「自动接受编辑」" },
  { mode: "default", label: "批准，逐条审批", decided: "已批准方案，切到「逐条审批」" },
] as const;
function PlanCard({ item, cwd, onPermission }: {
  item: Extract<TimelineItem, { kind: "permission" }>;
  cwd: string;
  onPermission: OnPermission;
}) {
  const { t } = useTranslation();
  const md = useMemo(() => makeMdComponents(cwd), [cwd]);
  const [choice, setChoice] = useState(0);
  const [note, setNote] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!item.decision) ref.current?.focus(); }, [item.decision]);
  const plan = <div className="plan-body md"><Markdown remarkPlugins={[remarkGfm]} rehypePlugins={mdRehype} components={md}>{item.input.plan}</Markdown></div>;
  if (item.decision) {
    return (
      <div className="perm-card plan-card">
        <div className="plan-head">{t("方案")}</div>
        {plan}
        <div className="perm-decided">
          {item.decision === "allow" ? <><Check size={13} /> {item.remembered || t("你批准了方案")}</>
            : <><MessageSquare size={13} /> {item.answer ? t("要求继续改:{{answer}}", { answer: item.answer }) : t("你拒绝了方案")}</>}
        </div>
      </div>
    );
  }
  const approve = (i: number) => {
    const a = PLAN_ACTIONS[i];
    onPermission(item.requestId, "allow", undefined, { updates: [{ type: "setMode", mode: a.mode, destination: "session" }], label: t(a.decided) });
  };
  // 意见为空也能点:等于"不行,再想想",agent 会自己追问
  const revise = () => onPermission(item.requestId, "deny", note.trim() || t("用户没有批准这份方案,请继续完善后再提交。"));
  const n = PLAN_ACTIONS.length + 1;
  const act = (c: number) => (c < PLAN_ACTIONS.length ? approve(c) : revise());
  function onKey(e: React.KeyboardEvent) {
    if (e.key === "ArrowUp" || e.key === "ArrowLeft") { e.preventDefault(); setChoice((c) => (c + n - 1) % n); }
    else if (e.key === "ArrowDown" || e.key === "ArrowRight") { e.preventDefault(); setChoice((c) => (c + 1) % n); }
    else if (e.key === "Enter") { e.preventDefault(); act(choice); }
  }
  return (
    <div className="perm-card plan-card" tabIndex={0} ref={ref} onKeyDown={onKey}>
      <div className="plan-head">{t("agent 做好了方案,等你批准后开始动手")}</div>
      {plan}
      <textarea className="plan-note" rows={2} value={note} placeholder={t("想改哪里写在这,点「继续改方案」发给 agent(可留空)")}
        onChange={(e) => setNote(e.target.value)}
        onFocus={() => setChoice(n - 1)}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); revise(); } }} />
      <div className="perm-actions vertical">
        {PLAN_ACTIONS.map((a, i) => (
          <button key={a.mode} className={`${i === 0 ? "primary" : "ghost"} ${choice === i ? "hi" : ""}`} {...btnPress(() => approve(i))}>
            {t(a.label)}{i === 0 ? " (⏎)" : ""}
          </button>
        ))}
        <button className={`ghost deny ${choice === n - 1 ? "hi" : ""}`} {...btnPress(revise)}>{t("继续改方案")}</button>
      </div>
    </div>
  );
}

// 普通权限卡(Bash 等):↑↓/←→ 选允许/拒绝、⏎ 确认、esc 拒绝,也可在下方输入框直接回复。
// SDK 可能会给同一次 Bash 请求多条可记住规则。它们共同描述当前这一次授权，
// 因此只提供一个“允许并记住全部”操作，避免用户误以为还需要逐条确认。
// 同一权限请求的所有 suggestion 由一次提交整合写入；每条 Bash 规则仍可在提交前调整。
// 三个操作竖向并列。有可记住规则时:允许并记住全部 / 允许 / 拒绝,且默认选中"记住";无则:允许 / 拒绝。↑↓ 选择、⏎ 确认、esc 拒绝。
export function PermissionCard({ item, cwd, onPermission }: {
  item: Extract<TimelineItem, { kind: "permission" }>;
  cwd: string;
  onPermission: OnPermission;
}) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!item.decision) ref.current?.focus(); }, [item.decision]);
  const usable = uniqueRememberSuggestions(item.suggestions ?? [], item.input);
  const [contents, setContents] = useState<Record<string, string>>(() => {
    const result: Record<string, string> = {};
    usable.forEach((s, i) => {
      if (s.type === "addRules") s.rules.forEach((rule, j) => {
        result[`${i}:${j}`] = defaultRuleContent(rule.toolName, rule.ruleContent, item.input);
      });
    });
    return result;
  });

  if (item.decision) {
    return (
      <div className="perm-card">
        <div>{t("agent 请求执行 {{tool}}", { tool: item.toolName })}</div>
        <PathMode.Provider value={item.toolName === "Bash" && /^\s*ssh\s/.test(String(item.input?.command ?? "")) ? "remote" : "local"}>
          <pre><Linkify text={summarizeInput(item.toolName, item.input) || JSON.stringify(item.input)} cwd={cwd} /></pre>
        </PathMode.Provider>
        <div className="perm-decided">
          {item.answer ? <><MessageSquare size={13} /> {t("你回复了:{{answer}}", { answer: item.answer })}</> : item.decision === "allow" ? <><Check size={13} /> {t("你允许了此操作")}</> : <><Ban size={13} /> {t("你拒绝了此操作")}</>}
        </div>
        {item.remembered && <div className="perm-decided muted"><Pin size={13} /> {t("已记住:{{value}}", { value: item.remembered })}</div>}
      </div>
    );
  }
  const hasBlankRule = usable.some((s, i) => s.type === "addRules" && s.rules.some((_, j) => !contents[`${i}:${j}`]?.trim()));
  const apply = () => {
    if (hasBlankRule) return;
    const updates = usable.map((s, i): PermissionSuggestion => s.type !== "addRules" ? s : ({
      ...s,
      rules: s.rules.map((rule, j) => ({ ...rule, ruleContent: contents[`${i}:${j}`].trim() })),
    }));
    const rules = updates.flatMap((s) => s.type === "addRules" ? s.rules.map((r) => `${r.toolName}(${r.ruleContent})`) : [suggestionLabel(s) ?? ""]);
    onPermission(item.requestId, "allow", undefined, { updates, label: rules.join("；") });
  };
  // 有可记住规则时把"记住"排第一(choice 0,默认选中):[记住, 允许, 拒绝];无则 [允许, 拒绝]
  const hasR = usable.length > 0;
  const n = hasR ? 3 : 2;
  const act = (c: number) => {
    if (hasR) { if (c === 0) apply(); else if (c === 1) onPermission(item.requestId, "allow"); else onPermission(item.requestId, "deny"); }
    else { if (c === 0) onPermission(item.requestId, "allow"); else onPermission(item.requestId, "deny"); }
  };
  function onKey(e: React.KeyboardEvent) {
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); setChoice((c) => (c + n - 1) % n); }
    else if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); setChoice((c) => (c + 1) % n); }
    else if (e.key === "Enter") { e.preventDefault(); act(choice); }
    // esc 不再等于拒绝:误按一下就把整轮改动废掉,代价太大。拒绝只能点按钮。
  }
  return (
    <div className="perm-card" tabIndex={0} ref={ref} onKeyDown={onKey}>
      <div>{t("agent 请求执行 {{tool}}", { tool: item.toolName })}</div>
      {item.input?.localProject && <strong>{item.input.description}</strong>}
      <pre>{item.input?.localProject ? item.input.command : summarizeInput(item.toolName, item.input) || JSON.stringify(item.input)}</pre>
      {/* 被拦是因为路径在项目目录之外:此时加命令规则没用,必须放行目录 */}
      {item.blockedPath && (
        <div className="perm-blocked"><TriangleAlert size={13} /> {t("{{path}} 在项目目录之外 —— 只加命令规则挡不住这个,需放行目录", { path: item.blockedPath })}</div>
      )}
      {usable.length > 0 && (
        <div className="perm-remember">
          <div className="perm-remember-head muted">{t('"允许并记住"将写入以下规则：')}</div>
          {usable.flatMap((suggestion, i) => {
            if (suggestion.type !== "addRules") {
              return <div className="perm-remember-row" key={i}>{suggestionLabel(suggestion)}</div>;
            }
            return suggestion.rules.map((rule, j) => (
              <div className="perm-remember-row" key={`${i}:${j}`}>
                <span className="perm-rule-tool">{rule.toolName}(</span>
                <input className="perm-rule-input" value={contents[`${i}:${j}`]} spellCheck={false}
                  onChange={(e) => setContents((old) => ({ ...old, [`${i}:${j}`]: e.target.value }))}
                  onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); apply(); } }} />
                <span className="perm-rule-tool">)</span>
                <span className="perm-dest muted">{destinationLabel(suggestion.destination)}</span>
              </div>
            ));
          })}
        </div>
      )}
      {/* 主操作(带底色)= 默认选中那个;其余走 ghost 弱化,拒绝再弱一档 */}
      <div className="perm-actions vertical">
        {hasR && (
          <button className={`primary ${choice === 0 ? "hi" : ""}`} disabled={hasBlankRule} {...btnPress(apply)}>
            {t("允许并记住全部（{{n}} 项）(⏎)", { n: rememberRuleCount(usable) })}
          </button>
        )}
        <button className={`${hasR ? "ghost" : "primary"} ${choice === (hasR ? 1 : 0) ? "hi" : ""}`} {...btnPress(() => onPermission(item.requestId, "allow"))}>{hasR ? t("允许") : t("允许 (⏎)")}</button>
        <button className={`ghost deny ${choice === n - 1 ? "hi" : ""}`} {...btnPress(() => onPermission(item.requestId, "deny"))}>{t("拒绝")}</button>
      </div>
    </div>
  );
}

// SDK 有时会在同一次请求里重复给出完全相同的 addRules。按最终会写入的规则去重，
// 以免用户看到多份一模一样的目录/命令规则，也避免把重复项落入 settings.local.json。
function uniqueRememberSuggestions(suggestions: PermissionSuggestion[], input: any): PermissionSuggestion[] {
  const seen = new Set<string>();
  return suggestions.flatMap((suggestion): PermissionSuggestion[] => {
    if (suggestion.type !== "addRules") {
      const label = suggestionLabel(suggestion);
      if (!label || seen.has(`${suggestion.type}:${label}`)) return [];
      seen.add(`${suggestion.type}:${label}`);
      return [suggestion];
    }
    const rules = suggestion.rules.filter((rule) => {
      const content = defaultRuleContent(rule.toolName, rule.ruleContent, input).trim();
      const key = `${suggestion.behavior}:${suggestion.destination}:${rule.toolName}:${content}`;
      if (!content || seen.has(key)) return false;
      seen.add(key); return true;
    });
    return rules.length ? [{ ...suggestion, rules }] : [];
  });
}
function rememberRuleCount(suggestions: PermissionSuggestion[]) {
  return suggestions.reduce((n, s) => n + (s.type === "addRules" ? s.rules.length : 1), 0);
}

// 问答卡草稿(选中项 + 自定义回复 + 当前题号):按 requestId 存到组件外。切到别的会话时卡片会卸载重挂,
// 不存的话用户填了一半的自定义回复 / 选择就丢了。答完(提交)或跳过后清掉。
const askDraftStore = new Map<string, { sel: (number | number[])[]; custom: string[]; qIdx: number }>();

// AskUserQuestion 交互卡:多问题用 ←→ 切换,选项用 ↑↓/数字键,空格/点击选中,可自定义回复,答完提交
function AskQuestionCard({ item, onSubmit, onCancel }: {
  item: Extract<TimelineItem, { kind: "permission" }>;
  onSubmit: (msg: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const questions: { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] }[] = item.input.questions;
  const draft = askDraftStore.get(item.requestId); // 切回会话时恢复上次填了一半的选择 / 自定义回复
  const [qIdx, setQIdx] = useState(() => draft?.qIdx ?? 0);
  const [optIdx, setOptIdx] = useState(0);
  const [sel, setSel] = useState<(number | number[])[]>(() => draft?.sel ?? questions.map((q) => (q.multiSelect ? [] : -1)));
  const [custom, setCustom] = useState<string[]>(() => draft?.custom ?? questions.map(() => "")); // 每题的自定义回复,非空则覆盖选项
  const cardRef = useRef<HTMLDivElement>(null);
  // sel/custom/qIdx 一变就把草稿写回 store;已作答(decision)后不再写。切走再切回即可原样还原。
  useEffect(() => { if (!item.decision) askDraftStore.set(item.requestId, { sel, custom, qIdx }); }, [sel, custom, qIdx, item.decision, item.requestId]);
  useEffect(() => { if (!item.decision) cardRef.current?.focus(); }, [item.decision]);

  const q = questions[qIdx];
  // 某题是否已作答:有自定义文本,或选了选项
  const answeredWith = (s: (number | number[])[], c: string[], i: number) =>
    c[i].trim() !== "" || (questions[i].multiSelect ? (s[i] as number[]).length > 0 : (s[i] as number) >= 0);
  const answered = (i: number) => answeredWith(sel, custom, i);
  const allAnswered = questions.every((_, i) => answered(i));
  const isSelected = (i: number, j: number) => custom[i].trim() === "" && (questions[i].multiSelect ? (sel[i] as number[]).includes(j) : sel[i] === j);

  function choose(j: number) {
    setCustom((prev) => { if (!prev[qIdx]) return prev; const cp = [...prev]; cp[qIdx] = ""; return cp; }); // 选了选项就清掉自定义
    setSel((prev) => {
      const cp = [...prev];
      if (q.multiSelect) {
        const s = new Set(cp[qIdx] as number[]);
        s.has(j) ? s.delete(j) : s.add(j);
        cp[qIdx] = [...s];
      } else cp[qIdx] = j;
      return cp;
    });
  }
  function setCustomFor(i: number, v: string) {
    setCustom((prev) => { const cp = [...prev]; cp[i] = v; return cp; });
    if (v.trim()) setSel((prev) => { const cp = [...prev]; cp[i] = questions[i].multiSelect ? [] : -1; return cp; }); // 有自定义就清掉选项
  }

  function submit(s = sel, c = custom) {
    if (!questions.every((_, i) => answeredWith(s, c, i))) return;
    const lines = questions.map((qq, i) => {
      const ans = c[i].trim() ? c[i].trim()
        : qq.multiSelect ? (s[i] as number[]).map((j) => qq.options[j].label).join("、") : qq.options[s[i] as number].label;
      return `${qq.header || qq.question}:${ans}`;
    });
    askDraftStore.delete(item.requestId); // 已提交,清掉草稿
    onSubmit(`用户已作出选择:\n${lines.join("\n")}\n请据此继续。`);
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === "ArrowRight") { e.preventDefault(); if (qIdx < questions.length - 1) { setQIdx(qIdx + 1); setOptIdx(0); } }
    else if (e.key === "ArrowLeft") { e.preventDefault(); if (qIdx > 0) { setQIdx(qIdx - 1); setOptIdx(0); } }
    else if (e.key === "ArrowDown") { e.preventDefault(); setOptIdx((i) => (i + 1) % q.options.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setOptIdx((i) => (i - 1 + q.options.length) % q.options.length); }
    else if (e.key >= "1" && e.key <= "9") { const j = +e.key - 1; if (j < q.options.length) { e.preventDefault(); setOptIdx(j); choose(j); } }
    else if (e.key === " ") { e.preventDefault(); choose(optIdx); }
    // 回车不再做任何事:等待作答时一律不响应回车,避免输入法确认候选词 / 想换行时误提交。
    // 提交与"下一题"都改为手动 —— 提交点按钮,切题用 ←→ 或点标签。
    else if (e.key === "Escape") { e.preventDefault(); askDraftStore.delete(item.requestId); onCancel(); }
  }

  // 已决定:只读展示用户的选择
  if (item.decision) {
    return (
      <div className="ask-card done">
        {item.answer ? <div className="ask-answer">{item.answer.replace(/^用户已作出选择:\n?/, "").replace(/\n请据此继续。$/, "")}</div>
          : <div className="perm-decided"><Ban size={13} /> {t("已跳过")}</div>}
      </div>
    );
  }

  return (
    <div className="ask-card" tabIndex={0} ref={cardRef} onKeyDown={onKey}>
      {questions.length > 1 && (
        <div className="ask-nav">
          {questions.map((qq, i) => (
            // 走 btnPress:点标签时焦点多半在下面那个自定义回复的 textarea 里,而 WKWebView 会把
            // 这种情况下的第一次 click 吞掉只拿去移焦点(见 lib/utils)—— 表现就是"点了没换题"。
            // btnPress 的 preventDefault 顺带把移焦点也拦了,所以自己把焦点收回卡片:←→ 切题、
            // ↑↓ 选项都挂在卡片的 onKeyDown 上,焦点留在 textarea 里这些键全被输入框吃掉。
            <span key={i} className={`ask-tab ${i === qIdx ? "cur" : ""} ${answered(i) ? "done" : ""}`}
              {...btnPress(() => { setQIdx(i); setOptIdx(0); cardRef.current?.focus(); })}>{qq.header || t("问题{{n}}", { n: i + 1 })}{answered(i) ? <> <Check size={11} /></> : ""}</span>
          ))}
        </div>
      )}
      <div className="ask-q">{q.header && <span className="ask-q-tag">{q.header}</span>}{q.question}{q.multiSelect && <span className="muted">{t(" · 可多选")}</span>}</div>
      <div className="ask-opts">
        {q.options.map((opt, j) => (
          // 同 .ask-tab:在 textarea 里打过字之后点选项,第一次 click 会被吞,得走 mousedown
          <div key={j} className={`ask-opt ${custom[qIdx].trim() === "" && j === optIdx ? "hi" : ""} ${isSelected(qIdx, j) ? "on" : ""}`}
            {...btnPress(() => { setOptIdx(j); choose(j); cardRef.current?.focus(); })}>
            <span className="ask-opt-n">{j + 1}</span>
            <div className="ask-opt-body"><b>{opt.label}</b>{opt.description && <div className="muted">{opt.description}</div>}</div>
            {isSelected(qIdx, j) && <span className="ask-check"><Check size={13} /></span>}
          </div>
        ))}
        {/* 自定义回复:输入即作为该题答案,覆盖选项 */}
        <div className={`ask-opt ask-custom ${custom[qIdx].trim() ? "on" : ""}`}>
          <span className="ask-opt-n"><Pencil size={12} /></span>
          {/* textarea 不是 input:答案常是一整句规则,单行输入框只能看见光标附近那一截,
              写到一半就没法回头核对自己写了什么。固定两行高(rows=2,不给拖拽把手),超出的部分在框内滚。 */}
          <textarea className="ask-custom-input" rows={2} placeholder={t("自定义回复…(直接输入你的答案)")}
            value={custom[qIdx]}
            onChange={(e) => setCustomFor(qIdx, e.target.value)}
            // 回车一律不提交:用户常按回车录入输入法候选词,误触提交时内容还没输完。提交只走"提交"按钮。
            // 这里回车是换行(textarea 本行为),正合用 —— 规则本来就常常分条写。
            // stopPropagation 拦住冒泡到卡片 onKey(那里也不再处理回车,双保险)。只保留 Esc 退出编辑。
            onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); (e.target as HTMLTextAreaElement).blur(); cardRef.current?.focus(); } }} />
          {custom[qIdx].trim() && <span className="ask-check"><Check size={13} /></span>}
        </div>
      </div>
      <div className="ask-foot">
        <button className="ask-submit" disabled={!allAnswered} {...btnPress(() => submit())}>{t("提交")}{allAnswered ? "" : t("(还剩 {{n}} 题)", { n: questions.filter((_, i) => !answered(i)).length })}</button>
        {/* 取消必须有个看得见的出口:esc 只有知道的人会按,不给按钮就等于逼着人必须选一个(HIG escape-routes) */}
        <button className="ask-skip" {...btnPress(() => { askDraftStore.delete(item.requestId); onCancel(); })}>{t("跳过")}</button>
        <span className="ask-hint">{t("←→ 切题 · ↑↓/数字 选项 · 空格 选中 · 提交请点按钮 · esc 跳过")}</span>
      </div>
    </div>
  );
}

