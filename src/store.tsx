import { openUrl } from "./native";
import type { InstallRuntimePlugin, DiscoverExtensions, ExtensionEntry } from "./extensionAdapters";
import { createContext, useContext, useEffect, useMemo, useReducer, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import type { AccountUsage, AuthStatus, CliRuntime, ClosedEntry, ContextUsage, EffortLevel, GitCommitDetail, GitDiffData, GitInfo, GitLogData, IndexEntry, LimitUsage, ModelInfo, PermissionSuggestion, ResumeChoice, SearchResult, Session, SessionGroup, SessionInfo, Spend, SshHost, TimelineItem, Wallet } from "./types";
import { sessionProvider, modelName, modelLabel, modelInList, homeModelRow, modelProvider, ARCHIVE_ID } from "./types";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { toast, dismissToast } from "./components/Toast";
import i18n, { getLang } from "./i18n";
import { PERMISSION_PRESETS, type PermissionMode, type ProjectPreset } from "./permissions";
import { COMMIT_HOLD_MS, FLOW_HOLD_MS } from "./lib/gitcmd";
import { pickAutoModel } from "./lib/automodel";
import { recheckOf } from "./lib/timeline";
import { loadFavorites, applyRemoteFavorite, FAV_EVT } from "./lib/favorites";

// 把顶级会话 sessionId 移动到 groupId(null=移出分组),插到 beforeId 之前(null=该组末尾)。
// 前端乐观更新与后端持久化用同一套语义,保证拖拽后立即到位、广播回来不跳动。
function applyMove(index: IndexEntry[], sessionId: string, groupId: string | null, beforeId: string | null): IndexEntry[] {
  const arr = index.slice();
  const i = arr.findIndex((e) => e.id === sessionId);
  if (i < 0) return index;
  const entry = { ...arr[i], groupId: groupId ?? null };
  arr.splice(i, 1);
  const isRoot = (e: IndexEntry) => !e.inheritFrom || !arr.some((p) => p.id === e.inheritFrom);
  let j = beforeId ? arr.findIndex((e) => e.id === beforeId) : -1;
  if (j < 0) { // 落到该组末尾:找同组最后一个顶级条目,插其后;没有就压到数组尾
    let last = -1;
    for (let k = 0; k < arr.length; k++) if ((arr[k].groupId ?? null) === (groupId ?? null) && isRoot(arr[k])) last = k;
    j = last < 0 ? arr.length : last + 1;
  }
  arr.splice(j, 0, entry);
  return arr;
}

// 跑完要给 toast 的 git 写操作。只认真正改仓库状态的这几个 —— status/log/diff 之类读命令不吵人。
// commit 排在最前:顶栏的提交命令是 `git add -A && git commit -m '…'`,message 里带 "git push" 字样时优先按提交算。
const GIT_OPS: [RegExp, string][] = [
  // 「关联 Git 仓库」那条链子以 git init 打头。不认它的话,整条命令失败也只在消息流里留几行 git 报错,
  // 顶栏/面板一声不吭 —— 用户只看得到"关联完还是没仓库"。
  [/\bgit\s+init\b/, "关联仓库"],
  [/\bgit\s+commit\b/, "提交"],
  [/\bgit\s+push\b/, "推送"],
  [/\bgit\s+pull\b/, "拉取"],
  [/\bgit\s+merge\b/, "合并"],
  [/\bgit\s+rebase\b/, "变基"],
];
const gitOpLabel = (cmd: string) => GIT_OPS.find(([re]) => re.test(cmd))?.[1];
// 命令发出的时刻,terminal_result 据此算"离流光最短亮完还差多久"。键 = 会话 + 命令原文。
const opStart = new Map<string, number>();

// 点“允许并记住”时带回来的全部规则建议；同一次授权只会恢复 agent 一次。
export interface RememberChoice { updates: PermissionSuggestion[]; label: string }

// 开发时 sidecar 由 npm run dev 起在 8975;打包后由 Rust 起在 8976。
// 端口分开,装好的 app 和正在跑的 tauri dev 才能并存,不会 EADDRINUSE。
export const SIDECAR_PORT = import.meta.env?.DEV ? 8975 : 8976; // ?.: node 里跑 scripts/store-replay.check.ts 时没有 import.meta.env
const WS_DOWN = "ws-down"; // 断连常驻 toast 的 key,重连时按它收掉
const CATALOG_TOAST = "catalog-refresh"; // 手动刷模型清单的进度 toast:回包到了按它收掉换成结果

// ws 握手令牌:Rust 每次启动随机生成,只经 tauri command 发给自家 webview —— 浏览器网页调不到 IPC,
// 也就连不上这个固定的 loopback 端口(WebSocket 不受同源策略约束,不校验等于本机任意网页可执行命令)。
// 只取一次,重连复用。拿不到(开发时浏览器直连 / 老 sidecar)就空串,不带 token —— sidecar 侧同样不校验。
const sidecarToken = invoke<string>("sidecar_token").catch(() => "");

// ---------- state ----------
// 会话 provider 的订阅额度:各家各取各的,绝不拿 Claude 的额度去显示别家
export const usageFor = (s: Pick<State, "usage" | "usageKimi" | "usageCodex">, prov: string) =>
  prov === "kimi" ? s.usageKimi : prov === "codex" ? s.usageCodex : s.usage;

interface State {
  gitRuns: Record<string, {id: string; command: string}>;
  connected: boolean;
  index: IndexEntry[];
  groups: SessionGroup[];
  closed: ClosedEntry[]; // 已关闭会话(首页「最近历史」),sidecar 随 index 一起下发
  sessions: Record<string, Session>;
  activeId: string | null;
  usage: AccountUsage; // 账号级订阅限额(所有会话共享)
  usageKimi: AccountUsage; // Kimi 编程订阅限额(5h/周,独立接口)
  usageCodex: AccountUsage; // ChatGPT 订阅(Codex)限额(5h/周,codex app-server 读)
  search: Record<string, SearchResult[]>; // 按 tag 分开存:全局搜索弹窗和会话内搜索侧栏可同时开着
  git: Record<string, GitInfo>;
  gitLog: Record<string, GitLogData>;   // 分支 Tab:提交拓扑图数据(按会话)
  gitDiff: Record<string, GitDiffData>; // 分支 Tab:最近一次两 ref 对比结果(按会话)
  gitCommitDetail: Record<string, GitCommitDetail>; // 拓扑图点开的那个提交的详情(按会话)
  gitFileDiff: Record<string, { from: string; to: string; file: string; patch: string; clipped?: boolean; error?: string }>; // 对比视图点开的单文件 patch(clipped=文件太大,只给了改动附近的上下文)
  cliJob: {
    id: string; runtime: CliRuntime; started: number;
    stage: "check" | "install" | "verify" | "cancelling" | "done";
    before?: string; version?: string; error?: string; code?: number; restart?: boolean;
  } | null;
  auth: AuthStatus | null;                          // 设置:账号登录状态
  sshHosts: SshHost[];                              // 设置:全局 SSH 主机预设
  sshTests: Record<string, { ok: boolean; detail: string }>; // 预设连通性测试结果(按 host id)
  autoAllow: Record<string, boolean>; // 会话级"自动同意":授权请求自动放行(仅本次运行,不落盘)
  permMode: Record<string, PermissionMode>; // 会话级 SDK 权限模式;与 autoAllow 合起来推导出「权限档位」
  spend: Record<string, Spend>;             // 会话累计花费(按量计费的 provider 用量条显示它)
  wallet: Record<string, Wallet>;           // 按 provider:账户余额 + 今日/本月消费(按量计费的用量条显示它)
  justCreatedId: string | null; // 刚从首页新建的会话 id:侧栏该项播一次入场动效,其余项/首屏不播
  homeModels: ModelInfo[]; // 首页模型切换器的可选列表(无会话,走缓存的 Claude 列表 + 已配置 provider)
  homeModel: string;       // 首页选中的模型:新建会话即以此启动(持久化在 localStorage)
  homeEffort: EffortLevel | null; // 新建会话的默认 effort 档位,null = 自动(设置 › 大模型里改,持久化在 localStorage)
}
// 待发队列上限。再多屏上就排成一列看不清自己排了啥,而且排得越久越可能已经不是当时想问的了。
export const PENDING_MAX = 3;
const HOME_MODELS_ID = "__home__"; // 首页 get_models 的哨兵 sessionId
const HOME_MODEL_KEY = "cc-home-model";
const HOME_EFFORT_KEY = "cc-home-effort";
const emptyUsage: AccountUsage = { session: { usedPct: null, resetAt: null }, weekly: { usedPct: null, resetAt: null }, fetchedAt: null, stale: false };
const initial: State = {
  gitRuns: {},
  connected: false, index: [], groups: [], closed: [], sessions: {}, activeId: null,
  usage: emptyUsage, usageKimi: emptyUsage, usageCodex: emptyUsage,
  search: {}, git: {}, gitLog: {}, gitDiff: {}, gitCommitDetail: {}, gitFileDiff: {},
  auth: null, cliJob: null, sshHosts: [], sshTests: {}, autoAllow: {}, permMode: {}, spend: {}, wallet: {}, justCreatedId: null,
  homeModels: [], homeModel: (() => { try { return localStorage.getItem(HOME_MODEL_KEY) || "default"; } catch { return "default"; } })(),
  homeEffort: (() => { try { return (localStorage.getItem(HOME_EFFORT_KEY) || null) as EffortLevel | null; } catch { return null; } })(),
};

type Action =
  | { type: "git_run"; runId: string; run?: {id:string; command:string} }
  | { type: "connected"; v: boolean }
  | { type: "index"; index: IndexEntry[]; groups?: SessionGroup[]; closed?: ClosedEntry[] }
  | { type: "groups"; groups: SessionGroup[] }
  | { type: "move_session"; sessionId: string; groupId: string | null; beforeId: string | null }
  | { type: "open"; session: Session }
  | { type: "activate"; id: string }
  | { type: "go_home" }
  | { type: "mark_created"; id: string | null } // 标记/清除刚新建会话(驱动侧栏入场动效)
  | { type: "patch"; id: string; patch: Partial<Session> }
  | { type: "revive"; id: string }   // 断连的会话重新起来了(只解除 closed,不碰运行中的状态)
  | { type: "sdk_init"; id: string; info: SessionInfo; keepModel: boolean } // 回放历史 init 时保留已选模型(旧 init 记的是当时的模型)
  | { type: "append"; id: string; item: TimelineItem }
  | { type: "batch"; id: string; actions: Action[] } // 历史回放:一次吃下整份,见 reducer 里的 batch
  | { type: "prepend_history"; id: string; items: TimelineItem[]; more: Session["histMore"] } // 往上翻要回来的更早一段
  | { type: "tool_result"; id: string; toolUseId: string; result: any; isError?: boolean }
  | { type: "decide_permission"; id: string; requestId: string; decision: "allow" | "deny"; answer?: string; remembered?: string }
  | { type: "add_usage"; id: string; costUsd: number; inputTokens: number; outputTokens: number; cacheWrite: number; cacheRead: number; workMs?: number }
  | { type: "stream_start"; id: string }               // 开一个流式 agent_text
  | { type: "stream_delta"; id: string; text: string } // 增量追加
  | { type: "stream_stop"; id: string }                // 结束流式
  | { type: "agent_text_dedup"; id: string; text: string; model?: string } // 实时补显 assistant 文本,与刚流式过的去重(本地命令输出无流式);顺带给流式那条回填 model
  | { type: "set_context"; id: string; contextTokens?: number; contextWindow?: number; fromModel?: string; allowShrink?: boolean } // 两者都可省,省的那个保持原值;fromModel = 本次 message_start 的模型,与主模型不符时丢弃;allowShrink = 允许下降(仅压缩用,主流单调递增)
  | { type: "attach_tokens"; id: string; tokensIn: number; tokensInUncached: number; tokensOut: number }
  | { type: "set_usage"; usage: AccountUsage | null; kimiUsage?: AccountUsage | null; codexUsage?: AccountUsage | null }
  | { type: "search_results"; tag: string; results: SearchResult[] }
  | { type: "auth_status"; status: AuthStatus }
  | { type: "cli_update_state"; job: State["cliJob"]; snapshot?: boolean }
  | { type: "ssh_hosts"; hosts: SshHost[] }
  | { type: "ssh_test"; id: string; ok: boolean; detail: string }
  | { type: "set_auto_allow"; id: string; on: boolean }
  | { type: "set_perm_mode"; id: string; mode: PermissionMode }
  | { type: "set_spend"; id: string; spend: Spend }
  | { type: "set_wallet"; wallet: Record<string, Wallet> }
  | { type: "git_info"; id: string; info: GitInfo }
  | { type: "git_log"; id: string; data: GitLogData }
  | { type: "git_diff"; id: string; data: GitDiffData }
  | { type: "git_commit_detail"; id: string; data: GitCommitDetail }
  | { type: "git_file_diff"; id: string; data: { from: string; to: string; file: string; patch: string; clipped?: boolean; error?: string } }
  | { type: "rename"; id: string; title: string }
  | { type: "clear_timeline"; id: string }             // /clear:清空可见对话
  | { type: "terminal_start"; runId?: string; id: string; command: string; cwd: string } // ! 命令乐观回显
  | { type: "terminal_chunk"; runId?: string; id: string; command: string; text: string } // 跑着时的增量输出
  | { type: "resolve_terminal"; runId?: string; id: string; command: string; cwd: string; cwdChanged: boolean; output: string; exitCode: number } // 结果回填
  | { type: "compact_start"; id: string; auto?: boolean; ts?: number }  // 开始压缩上下文;ts:回放时用日志时间
  | { type: "compact_finish"; id: string; ts?: number; patch: Partial<Extract<TimelineItem, { kind: "compact" }>> } // 收尾并回填 token 数
  | { type: "compact_settle"; id: string }                 // 兜底:没等到结束信号就把进度条停下
  | { type: "enqueue_pending"; id: string; item: import("./types").PendingMsg } // 待发入队
  | { type: "remove_pending"; id: string; pid: string }    // 移除某条待发(取消 / 已发出)
  | { type: "set_peer_queue"; id: string; items: { pid: string; text: string }[] } // 别端排在该会话的待发(只读镜像)
  | { type: "remove_session"; id: string }
  | { type: "home_models"; models: ModelInfo[] } // 首页模型列表到货
  | { type: "set_home_model"; model: string }
  | { type: "set_home_effort"; effort: EffortLevel | null };    // 首页选中模型

// 历史回放的批处理。逐条 dispatch 时每条 append 拷一遍整份 timeline、每个 tool_result 再 map 一遍,
// 是 O(n²):8 千条 timeline + 6 千个工具结果的会话,重开时主线程卡死 4~6 秒,输入框点不动。
// 这里 timeline 只拷一次,append / tool_result 原地改(中间态不外泄,只有最后那份进 React);
// 其余 action 照走普通 reducer —— 它若换了 timeline,新数组也是刚造的、归我们独占,接着原地改即可。
function replayBatch(s: State, id: string, actions: Action[]): State {
  if (!s.sessions[id]) return s;
  let st = s;
  let tl = [...s.sessions[id].timeline];
  const toolAt = new Map<string, number>();
  const reindex = () => { toolAt.clear(); tl.forEach((t, i) => { if (t.kind === "tool") toolAt.set(t.id, i); }); };
  reindex();
  const commit = () => { st = { ...st, sessions: { ...st.sessions, [id]: { ...st.sessions[id], timeline: tl } } }; };
  for (const x of actions) {
    if (x.type === "append" && x.id === id) {
      if (x.item.kind === "tool") {
        // 同 markLastAgentProgress,原地版
        for (let i = tl.length - 1; i >= 0; i--) {
          const t = tl[i];
          if (t.kind === "agent_text") { tl[i] = { ...t, phase: "progress" }; break; }
          if (t.kind === "user" || t.kind === "result") break;
        }
        toolAt.set(x.item.id, tl.length);
      }
      tl.push(x.item);
    } else if (x.type === "tool_result" && x.id === id) {
      const i = toolAt.get(x.toolUseId);
      if (i !== undefined) { const t = tl[i] as Extract<TimelineItem, { kind: "tool" }>; tl[i] = { ...t, result: x.result, isError: x.isError }; }
    } else {
      commit();
      st = reducer(st, x);
      const next = st.sessions[id]?.timeline;
      // attach_tokens / compact_settle 这类只就地替换条目(拷了新数组但位置不变),索引照用;长度变了才重建
      if (next && next !== tl) { const moved = next.length !== tl.length; tl = next; if (moved) reindex(); }
    }
  }
  commit();
  return st;
}

function reducer(s: State, a: Action): State {
  const upd = (id: string, f: (sess: Session) => Session) =>
    s.sessions[id] ? { ...s, sessions: { ...s.sessions, [id]: f(s.sessions[id]) } } : s;
  switch (a.type) {
    case "git_run": {
      const gitRuns = { ...s.gitRuns };
      if (a.run) gitRuns[a.runId] = a.run;
      else delete gitRuns[a.runId];
      return { ...s, gitRuns };
    }
    case "connected": return { ...s, connected: a.v };
    case "index": return { ...s, index: a.index, ...(a.groups ? { groups: a.groups } : {}), ...(a.closed ? { closed: a.closed } : {}) };
    case "groups": return { ...s, groups: a.groups };
    case "move_session": return { ...s, index: applyMove(s.index, a.sessionId, a.groupId, a.beforeId) };
    case "rename": {
      const index = s.index.map((e) => (e.id === a.id ? { ...e, title: a.title } : e));
      const sessions = s.sessions[a.id] ? { ...s.sessions, [a.id]: { ...s.sessions[a.id], title: a.title } } : s.sessions;
      return { ...s, index, sessions };
    }
    case "set_usage": {
      // 广播偶尔拿不到额度(usedPct=null)时,保留上一次的有效值,别让用量条突然空掉。
      // 但 fetchedAt/stale 一定要用新的 —— 界面靠它告诉用户"这个数字是几分钟前的了"。
      const keep = (prev: LimitUsage, next: LimitUsage) => next.usedPct === null && !next.absent && prev.usedPct !== null ? prev : next;
      // undefined = 这条消息没带这个 provider(不动);null = 后端明确清掉(如 key 已删)
      const mergeU = (prev: AccountUsage, next: AccountUsage | null | undefined) =>
        next === undefined ? prev : next === null ? emptyUsage : {
          session: keep(prev.session, next.session), weekly: keep(prev.weekly, next.weekly),
          fetchedAt: next.fetchedAt ?? prev.fetchedAt, stale: next.stale ?? false,
        };
      return { ...s, usage: mergeU(s.usage, a.usage), usageKimi: mergeU(s.usageKimi, a.kimiUsage), usageCodex: mergeU(s.usageCodex, a.codexUsage) };
    }
    case "search_results": return { ...s, search: { ...s.search, [a.tag]: a.results } };
    case "auth_status": return { ...s, auth: a.status };
    case "cli_update_state": {
      const job = a.job;
      // 重连时补回错过的结果，不重复弹出已关闭的任务。
      if (a.snapshot && job?.stage === "done" && job.id !== s.cliJob?.id) return { ...s, cliJob: null };
      const account = job && s.auth?.[job.runtime];
      const auth = account && job?.version
        ? { ...s.auth!, [job.runtime]: { ...account, version: job.version } }
        : s.auth;
      return { ...s, auth, cliJob: job };
    }
    case "home_models": return { ...s, homeModels: a.models };
    case "set_home_effort": { try { a.effort ? localStorage.setItem(HOME_EFFORT_KEY, a.effort) : localStorage.removeItem(HOME_EFFORT_KEY); } catch { /* 隐私模式 */ } return { ...s, homeEffort: a.effort }; }
    case "set_home_model": { try { localStorage.setItem(HOME_MODEL_KEY, a.model); } catch { /* 隐私模式 */ } return { ...s, homeModel: a.model }; }
    case "ssh_hosts": return { ...s, sshHosts: a.hosts };
    case "ssh_test": return { ...s, sshTests: { ...s.sshTests, [a.id]: { ok: a.ok, detail: a.detail } } };
    case "set_auto_allow": return { ...s, autoAllow: { ...s.autoAllow, [a.id]: a.on } };
    case "set_perm_mode": return { ...s, permMode: { ...s.permMode, [a.id]: a.mode } };
    case "set_spend": return { ...s, spend: { ...s.spend, [a.id]: a.spend } };
    case "set_wallet": return { ...s, wallet: a.wallet };
    case "git_info": return { ...s, git: { ...s.git, [a.id]: a.info } };
    case "git_log": return { ...s, gitLog: { ...s.gitLog, [a.id]: a.data } };
    case "git_diff": return { ...s, gitDiff: { ...s.gitDiff, [a.id]: a.data } };
    case "git_commit_detail": return { ...s, gitCommitDetail: { ...s.gitCommitDetail, [a.id]: a.data } };
    case "git_file_diff": return { ...s, gitFileDiff: { ...s.gitFileDiff, [a.id]: a.data } };
    // /clear:清空可见对话,index 里落盘的 lastUser 一并抹掉 —— 否则列表副标题还挂着清空前的最近消息
    case "clear_timeline": {
      const next = upd(a.id, (x) => ({ ...x, timeline: [], todos: [], contextTokens: 0 }));
      return { ...next, index: next.index.map((e) => (e.id === a.id ? { ...e, lastUser: undefined } : e)) };
    }
    case "set_peer_queue": return upd(a.id, (x) => ({ ...x, peerQueue: a.items }));
    case "enqueue_pending": return upd(a.id, (x) => ((x.pending?.length ?? 0) >= PENDING_MAX ? x : { ...x, pending: [...(x.pending ?? []), a.item] }));
    case "remove_pending": return upd(a.id, (x) => ({ ...x, pending: (x.pending ?? []).filter((p) => p.pid !== a.pid) }));
    case "terminal_start":
      return upd(a.id, (x) => ({
        ...x,
        timeline: [...x.timeline, { kind: "terminal", runId:a.runId, command: a.command, cwd: a.cwd, output: "", exitCode: 0, pending: true, ts: Date.now() }],
      }));
    // 命令跑着时往待回填那条上追加输出。命令结束后 resolve_terminal 会用完整输出整条覆盖,
    // 所以这里丢包/截断都不会留下痕迹。
    case "terminal_chunk":
      return upd(a.id, (x) => {
        const tl = [...x.timeline];
        for (let i = tl.length - 1; i >= 0; i--) {
          const t = tl[i];
          if (t.kind === "terminal" && t.pending && (!a.runId || t.runId === a.runId) && t.command === a.command) {
            tl[i] = { ...t, output: t.output + a.text };
            return { ...x, timeline: tl };
          }
        }
        return x;
      });
    case "resolve_terminal":
      return upd(a.id, (x) => {
        const tl = [...x.timeline];
        for (let i = tl.length - 1; i >= 0; i--) {
          const t = tl[i];
          if (t.kind === "terminal" && t.pending && (!a.runId || t.runId === a.runId) && t.command === a.command) {
            tl[i] = { ...t, cwd: a.cwd, cwdChanged: a.cwdChanged, output: a.output, exitCode: a.exitCode, pending: false };
            return { ...x, timeline: tl };
          }
        }
        // 没找到待回填项(异常):直接追加
        return { ...x, timeline: [...tl, { kind: "terminal", runId:a.runId, command: a.command, cwd: a.cwd, cwdChanged: a.cwdChanged, output: a.output, exitCode: a.exitCode, ts: Date.now() }] };
      });
    case "compact_start":
      return upd(a.id, (x) => {
        if (runningCompactAt(x.timeline) >= 0) return x; // 已在压缩中(乐观回显与 SDK status 各来一次)
        return { ...x, timeline: [...x.timeline, { kind: "compact", running: true, auto: a.auto, ts: a.ts ?? Date.now() }] };
      });
    // 收尾:压缩中的那条就地回填;若没有(比如自动压缩没经过 status),补一条已完成的
    case "compact_finish":
      return upd(a.id, (x) => {
        const i = runningCompactAt(x.timeline);
        if (i < 0) return { ...x, timeline: [...x.timeline, { kind: "compact", running: false, ts: a.ts ?? Date.now(), ...a.patch }] };
        const tl = [...x.timeline];
        tl[i] = { ...tl[i], running: false, ...a.patch } as TimelineItem;
        // 真压成了(有 preTokens)→ 解除重发闩锁,下次再被并轮还能重发一次
        return { ...x, timeline: tl, ...(a.patch.preTokens != null ? { compactRetried: false } : {}) };
      });
    case "compact_settle":
      return upd(a.id, (x) => {
        const i = runningCompactAt(x.timeline);
        if (i < 0) return x;
        const tl = [...x.timeline];
        const t = tl[i] as Extract<TimelineItem, { kind: "compact" }>;
        // 一轮跑完了、压缩却没收到 compact_boundary(没有 preTokens)→ 它压根没执行。
        // 之前这里一律收成"上下文已压缩",配上乐观显示的进度条,等于凭空编了一次成功的压缩:
        // 用户以为压完了,上下文条却纹丝不动。宁可说没做,别谎报。
        const missed = t.preTokens == null;
        // CLI 是按**读取时刻**判定斜杠命令的,不是送达时刻:会话空闲时送进去的 /compact,若正赶上
        // 后台任务把 CLI 唤醒续跑,就会被那一轮读走,记成 queued_command(commandMode:"prompt")当纯文本用掉。
        // 这个窗口在 CLI 那侧,前端的闸关不严。result 到达 = 干净的轮次边界,把它塞回待发队列重发一次
        // (队列的出队条件本就是"彻底空闲")。只重发一次,压缩真做成了才解锁,否则死循环。
        // 队列满了就重发不了(reducer 会把它吞掉)。这种时候必须在错误里说清楚,否则用户看到的是
        // "没执行"而没有下文,不知道自己清一条待发就能重来。
        const full = (x.pending?.length ?? 0) >= PENDING_MAX;
        const retry = missed && !x.compactRetried && !full;
        tl[i] = { ...t, running: false, ...(missed ? { error: i18n.t(
          retry ? "命令被并入了正在跑的那一轮，正在自动重发"
            : full ? "命令被并入了正在跑的那一轮；待发队列已满，没能自动重发 —— 清掉一条待发再试"
            : "命令被并入了正在跑的那一轮，未作为斜杠命令执行") } : {}) };
        if (!retry) return { ...x, timeline: tl };
        return { ...x, timeline: tl, compactRetried: true,
          pending: [...(x.pending ?? []), { pid: "compact-retry", blocks: [{ type: "text", text: "/compact" }], text: "/compact" }] };
      });
    case "remove_session": {
      const { [a.id]: _drop, ...rest } = s.sessions;
      const index = s.index.filter((e) => e.id !== a.id);
      const activeId = s.activeId === a.id ? (index[0]?.id ?? null) : s.activeId;
      return { ...s, sessions: rest, index, activeId };
    }
    case "open":
      return { ...s, sessions: { ...s.sessions, [a.session.id]: a.session }, activeId: a.session.id };
    case "activate":
      return { ...s, activeId: a.id };
    case "go_home":
      return { ...s, activeId: null }; // 回首页(空态):新建按钮不再弹窗,直接展示带背景图的空页面
    case "mark_created":
      return { ...s, justCreatedId: a.id };
    case "patch": return upd(a.id, (x) => ({ ...x, ...a.patch }));
    // 只把「已断开」抬回空闲:此刻可能正有一轮在跑(重连后立刻续跑),别把 running 抹平
    case "revive": return upd(a.id, (x) => (x.status === "closed" ? { ...x, status: "idle" } : x));
    case "sdk_init":
      return upd(a.id, (x) => {
        // 保留带 provider 前缀的第三方选择(kimi/…, deepseek/…):SDK init 只回裸模型 id(如 kimi-k3),
        // 拿它覆盖会丢掉 provider 归属 → sessionProvider 误判成 claude、上下文窗口和 5h/周用量条全串成 Claude 的。
        // 回放历史(keepModel)同样保留已选模型。Claude 原生 id 无斜杠,照常随 init 更新。
        const keep = a.keepModel || !!x.info.model?.includes("/");
        return { ...x, info: { ...a.info, model: keep && x.info.model ? x.info.model : a.info.model } };
      });
    case "batch": return replayBatch(s, a.id, a.actions);
    case "prepend_history": return upd(a.id, (x) => ({ ...x, timeline: [...a.items, ...x.timeline], histMore: a.more }));
    case "append":
      return upd(a.id, (x) => {
        // 一段文字后若紧接工具调用,它是执行中的说明，不是最终交付。
        const timeline = a.item.kind === "tool" ? markLastAgentProgress(x.timeline) : x.timeline;
        return { ...x, timeline: [...timeline, a.item] };
      });
    case "tool_result":
      return upd(a.id, (x) => ({
        ...x,
        timeline: x.timeline.map((t) =>
          t.kind === "tool" && t.id === a.toolUseId ? { ...t, result: a.result, isError: a.isError } : t),
      }));
    case "decide_permission":
      return upd(a.id, (x) => ({
        ...x,
        timeline: x.timeline.map((t) =>
          t.kind === "permission" && t.requestId === a.requestId
            // decidedTs = 被决定的时刻,和 ts(请求时刻)之差 = 用户在这张卡上"做选择"花的等待,
            // 用来从本轮耗时里扣掉。?? 兜底避免重复决定(如 respondPermission 后又收到 permission_resolved 回声)被改晚。
            // answer/remembered 也用 ?? 保底:回声那条 decide_permission 不带 answer,不能拿 undefined 把本地已存的选择冲掉
            // (否则 AskUserQuestion 的作答会显示成"已跳过,未作选择")。
            ? { ...t, decision: a.decision, answer: a.answer ?? t.answer, remembered: a.remembered ?? t.remembered, decidedTs: t.decidedTs ?? Date.now() } : t),
      }));
    case "add_usage":
      return upd(a.id, (x) => ({
        ...x,
        costUsd: x.costUsd + a.costUsd,
        inputTokens: x.inputTokens + a.inputTokens,
        outputTokens: x.outputTokens + a.outputTokens,
        cacheWriteTokens: (x.cacheWriteTokens ?? 0) + a.cacheWrite,
        cacheReadTokens: (x.cacheReadTokens ?? 0) + a.cacheRead,
        workMs: (x.workMs ?? 0) + (a.workMs ?? 0),
      }));
    case "stream_start":
      return upd(a.id, (x) => ({
        ...x,
        timeline: [...x.timeline, { kind: "agent_text", text: "", streaming: true, ts: Date.now() }],
      }));
    case "stream_delta":
      return upd(a.id, (x) => ({
        ...x,
        timeline: mapLastStreaming(x.timeline, (t) => ({ ...t, text: t.text + a.text })),
      }));
    case "stream_stop":
      return upd(a.id, (x) => ({
        ...x,
        timeline: mapLastStreaming(x.timeline, (t) => ({ ...t, streaming: false, phase: "final" })),
      }));
    case "agent_text_dedup":
      return upd(a.id, (x) => {
        // 要在"本轮"内回查,不能只看末尾一条:一条 assistant 消息可以带多个 text block(中间夹 tool_use),
        // 而流式早把这些文本按顺序全铺进 timeline 了。只比末尾 → 靠前的 block 认不出来,又追加一遍,
        // 气泡里每段话就出现两遍。
        for (let i = x.timeline.length - 1; i >= 0; i--) {
          const t = x.timeline[i];
          if (t.kind === "user" || t.kind === "result") break; // 越过本轮边界就不用找了
          if (t.kind === "agent_text" && t.text.trim() === a.text.trim()) {
            // 已由流式铺过:只补 model(流式时拿不到),文本不动
            if (a.model && !t.model) {
              const tl = [...x.timeline]; tl[i] = { ...t, model: a.model };
              return { ...x, timeline: tl };
            }
            return x;
          }
        }
        return { ...x, timeline: [...x.timeline, { kind: "agent_text", text: a.text, ts: Date.now(), phase: "final", model: a.model }] };
      });
    case "set_context":
      return upd(a.id, (x) => {
        // 后台微调用(haiku 摘要/安全检查等)也走同一条流,message_start 的上下文比主对话小一个量级,
        // 会把进度条打回 1% 并写坏 localStorage 缓存 —— 模型和主对话不一致的一律丢弃。
        // 1M 模型 id 带 "[1m]" 后缀而 message_start 里是裸 id,比对前剥掉。
        const norm = (s: string) => s.replace(/\[1m\]$/, "");
        if (a.contextTokens != null && a.fromModel && x.info.model && norm(a.fromModel) !== norm(x.info.model)) return x;
        // 单调守卫:后台微调用可能用同一主模型(躲过上面的 model 检查),但它的上下文远小于主对话。
        // 主对话上下文只增不减;唯一合法下降是压缩(allowShrink,走独立路径带 post_tokens)和 /clear(置 0)。
        // 所以非压缩的、比现值小的更新一律当后台噪声丢弃 —— 正是"缓存好值一会儿被打回 1%"的根因。
        if (a.contextTokens != null && !a.allowShrink && a.contextTokens < x.contextTokens) return x;
        // 缓存写入收拢到这里:被丢弃的值不落盘,重开会话回填的才是主对话的真实体积
        if (a.contextTokens != null) saveCtx(a.id, { t: a.contextTokens });
        if (a.contextWindow != null) saveCtx(a.id, { w: a.contextWindow });
        return {
          ...x,
          contextTokens: a.contextTokens ?? x.contextTokens,
          contextWindow: a.contextWindow ?? x.contextWindow,
        };
      });
    case "attach_tokens":
      return upd(a.id, (x) => {
        const tl = [...x.timeline];
        for (let i = tl.length - 1; i >= 0; i--) {
          if (tl[i].kind === "agent_text" && (tl[i] as any).tokensOut === undefined) {
            tl[i] = { ...tl[i], tokensOut: a.tokensOut } as TimelineItem; break;
          }
        }
        for (let i = tl.length - 1; i >= 0; i--) {
          if (tl[i].kind === "user" && (tl[i] as any).tokensIn === undefined) {
            tl[i] = { ...tl[i], tokensIn: a.tokensIn, tokensInUncached: a.tokensInUncached } as TimelineItem; break;
          }
        }
        return { ...x, timeline: tl };
      });
  }
}

function markLastAgentProgress(tl: TimelineItem[]) {
  for (let i = tl.length - 1; i >= 0; i--) {
    const t = tl[i];
    if (t.kind === "agent_text") {
      const copy = [...tl]; copy[i] = { ...t, phase: "progress" }; return copy;
    }
    if (t.kind === "user" || t.kind === "result") break;
  }
  return tl;
}

// 正在压缩中的那条的下标(只可能有一条),没有则 -1
function runningCompactAt(tl: TimelineItem[]) {
  for (let i = tl.length - 1; i >= 0; i--) {
    const t = tl[i];
    if (t.kind === "compact" && t.running) return i;
  }
  return -1;
}

/** 这一轮还没了结吗?任何"发消息"的入口都得先问它一遍,忙就该进待发队列而不是直发。
 *  三个口子缺一不可:status 只在模型说话时是 running,后台任务续跑(bgResuming)和压缩中它都已回到 idle。
 *  漏掉压缩那个尤其致命 —— 消息直打进 SDK 会把整个压缩中断掉(Request was aborted)。
 *  后台任务**还在跑**不算忙:那时 CLI 是空闲的,新消息、斜杠命令照常开一轮,任务不受影响,跑完照样续跑。 */
export const sessionBusy = (s: Session) =>
  s.status === "running" || bgResuming(s) || runningCompactAt(s.timeline) >= 0;

/** 真正要等的后台任务:剔掉常驻服务(dev server 之类监听端口的,永远不会自己结束,等它就是等到超时被杀)。
 *  所有「还有后台任务吗」的判据都走这里,别直接数 bgTasks。 */
export const blockingBg = (s: Session) =>
  s.bgServices?.length ? (s.bgTasks ?? []).filter((id) => !s.bgServices!.includes(id)) : (s.bgTasks ?? []);

/** 后台任务刚跑完、续跑轮马上要来的那一小会儿。这时送进去的消息会被并进续跑轮(/compact 会被当纯文本读掉),得等。 */
export const bgResuming = (s: Session) => !!s.bgWait && blockingBg(s).length === 0;

// 更新时间线里最后一个 streaming 的 agent_text
function mapLastStreaming(tl: TimelineItem[], f: (t: any) => any): TimelineItem[] {
  for (let i = tl.length - 1; i >= 0; i--) {
    if (tl[i].kind === "agent_text" && (tl[i] as any).streaming) {
      const copy = [...tl];
      copy[i] = f(tl[i]);
      return copy;
    }
  }
  return tl;
}

// 上下文体积(contextTokens/contextWindow)只在实时 message_start 时能拿到,历史回放拿不到 ——
// 重开会话进度条会掉回 0。缓存到 localStorage,重开时先回填缓存值,等下一轮实时数据再刷新。
function ctxKey(id: string) { return `cc-ctx-${id}`; }
function readCtx(id: string): { t?: number; w?: number } { try { return JSON.parse(localStorage.getItem(ctxKey(id)) || "{}"); } catch { return {}; } }
function saveCtx(id: string, patch: { t?: number; w?: number }) { try { localStorage.setItem(ctxKey(id), JSON.stringify({ ...readCtx(id), ...patch })); } catch {} }

// ---------- SDK 消息 -> 时间线 ----------
function emptySession(id: string, title: string, cwd: string, inheritFrom?: string | null, casual?: boolean): Session {
  const cached = readCtx(id); // 重开时回填上次的上下文体积,进度条不再掉到 0
  return {
    id, title, cwd, termCwd: cwd, ssh: null, resumePrompt: null, status: "idle", timeline: [], todos: [], info: {}, models: [],
    costUsd: 0, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0,
    contextTokens: cached.t ?? 0, contextWindow: cached.w ?? 200000,
    sessionLimit: { usedPct: null, resetAt: null },
    weeklyLimit: { usedPct: null, resetAt: null },
    inheritFrom, casual,
    bgTasks: [], bgWait: false,
  };
}

// 单调时间戳:历史回放在一个同步循环里跑,多条 Date.now() 会撞同一毫秒,导致多条 user 消息 ts 相同、
// 抽屉按 ts 定位回合时命中第一条而错乱。保证严格递增即可唯一。
// 回放时优先用日志里的真实 timestamp(at) —— 否则重开过的会话,历史消息 ts 全是"回放那一刻",
// 搜索结果(按日志时间)点进来就定位不到,只能落到最后一条。按会话各自单调:全局单调会把旧日志的
// 早时间全顶成"现在+1",等于没用。
const tsSeq = new Map<string, number>();
const olderInflight = new Map<string, number>(); // 正在要更早历史的会话 → 发出时刻,防重复请求
function nextTs(id: string, at?: string) {
  const raw = at ? +new Date(at) : Date.now();
  const prev = tsSeq.get(id) ?? 0;
  const n = Number.isFinite(raw) && raw > prev ? raw : prev + 1;
  tsSeq.set(id, n);
  return n;
}

function handleSdkMessage(dispatch: (a: Action) => void, id: string, msg: any, live: boolean, stateRef?: MutableRefObject<State>) {
  const ts = nextTs(id, msg.timestamp);
  if (msg.type === "rate_limit_event") return; // 额度被拒的续跑由 sidecar 排(见 server.mjs armAutoResume)
  if (msg.type === "system" && msg.subtype === "init") {
    dispatch({ type: "sdk_init", id, keepModel: !live, info: {
      model: msg.model, tools: msg.tools, mcp_servers: msg.mcp_servers, initAt: (msg.timestamp && Date.parse(msg.timestamp)) || Date.now(),
      slash_commands: msg.slash_commands, skills: msg.skills,
    } });
    // 新的 CLI 进程:SDK 不会在启动时补发后台任务电平,必须重置为空,等下次 membership 变化再填充。
    // 但**不能**顺手清 bgWait:后台任务的续跑轮自己也会先发一条 init,清了就等于在续跑刚起步时开闸,
    // 待发队列立刻放一条进去 → 撞进那一轮被当纯文本读掉(/compact 于是压根没执行)。
    // 闩锁照旧由续跑的 result 清;进程真的换了、续跑不会来了,有下面 20 秒空闲兜底放闸。
    // 只有换了进程(sidecar 标 freshProcess)才清。同进程每轮都发 init,子 agent 回报后的续跑轮也发:
    // 那时还有别的子 agent 在跑,清了的话这轮 result 读到空清单,就点绿✅、响「任务完成」,气泡也变完成态。
    if (msg.freshProcess !== false) dispatch({ type: "patch", id, patch: { bgTasks: [] } });
    // 实时 init = CLI 真的跑起来了,断连状态到此解除。少了这一步,重连成功后底部仍挂着
    // 「会话已断开 · 点此重连」(输入框根本不渲染),用户只能得出"点了没反应"的结论 ——
    // status 得等下一条 result 才会变,而没有输入框就永远发不出下一轮。
    if (live) dispatch({ type: "revive", id });
    return;
  }
  // 后台任务电平信号(REPLACE 语义):有任务在跑 → 挂上闩锁。任务在跑期间照常收发,清空后到续跑的 result 之间才拦(见 bgResuming)。
  // 空任务集不清闩锁 —— 空信号意味着续跑即将开始,闩锁要等续跑自己的 result 来清,否则又会在续跑前把队列放出去。
  if (msg.type === "system" && msg.subtype === "background_tasks_changed") {
    // 回放历史(!live)必须跳过:日志里的任务早就跑完了,电平没有意义。更要命的是清闩锁的代码在 result 的
    // `if (live)` 分支里 —— 回放会一路把 bgWait 置 true 却永远没人清,重开会话后每条消息都卡在待发区。
    // (SDK 的 resume 是懒的:起进程 + 跑 SessionStart hook,能重置的新 init 要等第一条 prompt 才来。)
    if (!live) return;
    const tasks = Array.isArray(msg.tasks) ? msg.tasks.map((t: any) => String(t.task_id)) : [];
    // 已认出是常驻服务的不挂闩锁:否则电平一变(比如另起了个服务),空闲会话又被锁 20 秒
    const svc = stateRef?.current.sessions[id]?.bgServices ?? [];
    // 一句话进度跟着电平剪:结束了的任务不留
    const prevSum = stateRef?.current.sessions[id]?.bgSummary;
    const bgSummary = prevSum && Object.fromEntries(Object.entries(prevSum).filter(([k]) => tasks.includes(k)));
    dispatch({ type: "patch", id, patch: { bgTasks: tasks, ...(prevSum ? { bgSummary } : {}), ...(tasks.some((x: string) => !svc.includes(x)) ? { bgWait: true } : {}) } });
    return;
  }
  // 后台任务的一句话进度:子 agent 由 sidecar 开的 agentProgressSummaries 每 ~30 秒总结一次;
  // 转去后台的 MCP 调用带服务端自己的进度消息。没有输出文件可读的任务,后台任务栏就靠这句。
  // 不落盘(sidecar KEEP_SYSTEM 不收 task_*),回放也用不上。
  if (msg.type === "system" && msg.subtype === "task_progress") {
    if (!live || !msg.summary || !msg.task_id) return;
    const prevSum = stateRef?.current.sessions[id]?.bgSummary ?? {};
    dispatch({ type: "patch", id, patch: { bgSummary: { ...prevSum, [String(msg.task_id)]: String(msg.summary) } } });
    return;
  }
  // API 退避重发:SDK 每次撞上可重试错误(529 过载、超时…)都会先发这条,再等 retry_delay_ms 重发。
  // 以前这条没人接,于是整个退避期界面上只有一句"正在思考…"(实测 529 能连着退避 3 分多钟),
  // 用户看到的是彻底静默的卡死 —— 只能靠反复重试碰运气。接住它,把"第几次重试"摆到气泡上。
  if (msg.type === "system" && msg.subtype === "api_retry") {
    if (!live) return; // 回放历史没意义:那次重试早有结论了
    dispatch({ type: "patch", id, patch: { apiRetry: { attempt: msg.attempt, max: msg.max_retries, status: msg.error_status ?? null } } });
    return;
  }
  // 压缩上下文:status 报开始,compact_boundary 报压缩前后的 token 数。
  // 注意 status(compact_result:"success") 早于 compact_boundary 到达 —— 不能在它上面收尾,
  // 否则 boundary 带来的 token 数就没有归属,会另起一条空的压缩记录。
  if (msg.type === "system" && msg.subtype === "status") {
    // ts 用这条消息的时间(nextTs):Date.now() 在回放时是「现在」,压缩卡片夹在旧历史中间,
    // 搜索跳转按 ts 找回合时遇到它就提前停,落点错到压缩点之前
    if (msg.status === "compacting") dispatch({ type: "compact_start", id, ts });
    else if (msg.compact_result === "failed") dispatch({ type: "compact_finish", id, ts, patch: { error: msg.compact_error || i18n.t("压缩失败") } });
    return;
  }
  if (msg.type === "system" && msg.subtype === "compact_boundary") {
    const md = msg.compact_metadata ?? {};
    dispatch({ type: "compact_finish", id, ts, patch: {
      auto: md.trigger === "auto",
      preTokens: md.pre_tokens, postTokens: md.post_tokens, durationMs: md.duration_ms,
    } });
    if (md.post_tokens != null || md.context_usage_pending)
      dispatch({ type: "set_context", id, contextTokens: md.post_tokens ?? 0, allowShrink: true });
    return;
  }
  if (msg.type === "system" && msg.subtype === "codex_context_usage") {
    dispatch({ type: "set_context", id, contextTokens: msg.tokens, contextWindow: msg.contextWindow ?? undefined, allowShrink: true });
    if (live && stateRef?.current.sessions[id]?.apiRetry) dispatch({ type: "patch", id, patch: { apiRetry: null } });
    return;
  }
  // 流式:文本增量走 stream_event(仅实时会话)。回放历史(!live)必须跳过——旧日志里存了 stream_event,
  // 若照样回放会把流式文本重建一遍,再叠加下面 assistant 的最终文本 → 每段回复显示两次(重复消息根因)。
  if (msg.type === "stream_event") {
    if (!live) return;
    // 子 agent 的流式增量:文本会窜进主气泡,message_start 的小上下文会把进度条打回 1%,整条跳过
    if (msg.parent_tool_use_id) return;
    const ev = msg.event;
    if (ev.type === "message_start") {
      // 请求真的通了 → 退避结束,撤掉"第 N 次重试"提示(重试期间不会有 message_start)
      if (stateRef?.current.sessions[id]?.apiRetry) dispatch({ type: "patch", id, patch: { apiRetry: null } });
      const u = ev.message?.usage;
      if (u) {
        const ctx = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        dispatch({ type: "set_context", id, contextTokens: ctx, fromModel: ev.message?.model });
      }
    } else if (ev.type === "content_block_start" && ev.content_block?.type === "text") {
      dispatch({ type: "stream_start", id });
    } else if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") {
      dispatch({ type: "stream_delta", id, text: ev.delta.text });
    } else if (ev.type === "content_block_stop") {
      dispatch({ type: "stream_stop", id });
    }
    return;
  }
  if (msg.type === "assistant") {
    // 这条消息由哪个模型产生(会话中途切模型时,逐条据此选头像/名称)。流式先建的 agent_text 无 model,靠 dedup 回填。
    // SDK 给"合成消息"(API 报错等自己造的回复)填的 model 是字面量 "<synthetic>",不是模型 id ——
    // 原样存进时间线,这一轮的头像就按它渲染成绿圈里一个 "<",名字也退回默认品牌名。
    // 当没有 model 处理,交给 groupModel 回退到本会话当前模型(报错那轮用的就是它)。
    const model = msg.message?.model?.startsWith("<") ? undefined : msg.message?.model;
    for (const block of msg.message?.content ?? []) {
      // 实时:正常回复已由 stream_event 显示;但本地命令(/cost /context)只来最终 assistant 消息、无流式,需补显(去重防和流式重复)。回放历史(!live)时直接补完整文本。
      if (block.type === "text" && block.text.trim()) {
        if (live) dispatch({ type: "agent_text_dedup", id, text: block.text, model });
        else dispatch({ type: "append", id, item: { kind: "agent_text", text: block.text, ts, phase: "final", model } });
      } else if (block.type === "tool_use") {
        if (block.name === "TodoWrite" && block.input?.todos) {
          dispatch({ type: "patch", id, patch: { todos: block.input.todos } }); // d: 任务进度
        }
        dispatch({ type: "append", id, item: { kind: "tool", id: block.id, name: block.name, input: block.input, ts, model } });
      } else if (block.type === "fallback" && block.from?.model && block.to?.model) {
        dispatch({ type: "append", id, item: { kind: "fallback", from: block.from.model, to: block.to.model, ts } });
      }
    }
    if (live) dispatch({ type: "patch", id, patch: { status: "running" } });
    return;
  }
  if (msg.type === "user") {
    const content = msg.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === "tool_result") {
          dispatch({ type: "tool_result", id, toolUseId: block.tool_use_id, result: block.content, isError: block.is_error });
        }
      }
      // 恢复用户消息:回放历史(!live)时是自己发的;实时(live)时是**另一端**发的(sidecar 回显，
      // 已排除发送方，所以不会重复自己的乐观消息)。两种都要渲染，否则手机发的字电脑看不到。
      if (content.some((b: any) => b.type === "text" || b.type === "image")) {
        dispatch({ type: "append", id, item: { kind: "user", blocks: content, ts } });
      }
    }
    return;
  }
  if (msg.type === "result") {
    dispatch({ type: "compact_settle", id }); // 压缩没等到结束信号时兜底收尾,别让进度条一直转
    dispatch({ type: "append", id, item: {
      kind: "result", costUsd: msg.total_cost_usd ?? 0, durationMs: msg.duration_ms ?? 0,
      usage: msg.usage, isError: msg.is_error ?? false, aborted: msg.aborted ?? false, changes: msg.changes, ts,
    } });
    const inTok = (msg.usage?.input_tokens ?? 0) + (msg.usage?.cache_read_input_tokens ?? 0) + (msg.usage?.cache_creation_input_tokens ?? 0);
    const outTok = msg.usage?.output_tokens ?? 0;
    // 静默回合:usage 全 0 的 result —— 压缩、控制指令这类根本没调模型的轮次也会发一条。
    // 它必须整条跳过,不能拿去标记消息:发出消息后马上会收到这么一条,气泡上就挂出"输入 0 tokens";
    // 等真正的 result 回来时,这条 user 已经被标记过了(attach_tokens 只认最近一条"没标记过"的),
    // 真实数字于是错记到更早的消息上 —— 一条假 0 会把后面所有消息的 token 全串一位。
    // (AgentTurnCard 的 aggregateRound 早就按这条规矩把静默回合当不存在,这里之前漏了。)
    const silent = inTok === 0 && outTok === 0 && !msg.aborted && !msg.is_error;
    if (!silent) {
      dispatch({ type: "add_usage", id, costUsd: msg.total_cost_usd ?? 0, inputTokens: inTok, outputTokens: outTok,
        cacheWrite: msg.usage?.cache_creation_input_tokens ?? 0, cacheRead: msg.usage?.cache_read_input_tokens ?? 0,
        workMs: msg.duration_ms ?? 0 });
      // 每条消息 token(2.4):本轮 in 记到最近 user,out 记到最近 agent
      // 未命中缓存的输入 = 新读 + 新建缓存(cache_read 才是命中,不计)
      const inUncached = (msg.usage?.input_tokens ?? 0) + (msg.usage?.cache_creation_input_tokens ?? 0);
      dispatch({ type: "attach_tokens", id, tokensIn: inTok, tokensInUncached: inUncached, tokensOut: outTok });
    }
    // 上下文窗口大小(2.1)。modelUsage 按模型名分桶,子 agent 用的小模型(haiku 200k)也会占一个桶,
    // 取第一个可能拿到 200k 而不是主模型的 1M —— 取最大值。
    // 这里只更新窗口,不动 contextTokens:result.usage 是整轮所有 API 调用(含子 agent)的累加,
    // 能轻松超过上下文窗口,拿它填进度条会爆表。上下文体积由 message_start / compact_boundary 负责。
    const windows = Object.values(msg.modelUsage ?? {}).map((mu: any) => mu?.contextWindow).filter(Boolean) as number[];
    if (windows.length) dispatch({ type: "set_context", id, contextWindow: Math.max(...windows) });
    if (live) {
      // freshDone: 仅本次启动软件后真正完成的轮次才置 true,驱动列表绿色✅;历史 reopen 的 idle 不点亮
      // 本轮若还挂着后台任务(bgTasks 非空)→ 轮次未完全了结,bgWait 保持;后台任务清空后的续跑 result 才放行队列。
      // 用户中断(aborted)时必清闩锁:SDK 可能先回 result 再发后台任务清空信号,不清的话闩锁会卡死队列。
      // 还挂着后台任务 = 这一轮压根没完:绿✅ 和"任务完成"提醒都得压住,等后台任务清空后的续跑 result 再放。
      // (不压的话:列表里画着 ✅、dock 跳一下、"叮"一声,可用户点进去看到的是"后台任务运行中·已跑 3min")
      const cur = stateRef?.current.sessions[id];
      const hasBg = !!cur && blockingBg(cur).length > 0;
      const done = !msg.aborted && !hasBg;
      dispatch({ type: "patch", id, patch: { status: "idle", freshDone: done, apiRetry: null, ...(msg.aborted || !hasBg ? { bgWait: false } : {}) } });
      // quiet:启动后自动压缩那一轮(sidecar 标的),不是用户交办的活,压完不响不跳
      if (done && !msg.quiet) { notify(i18n.t("任务完成"), i18n.t("花费 ${{cost}}", { cost: (msg.total_cost_usd ?? 0).toFixed(4) })); alertUser(); } // d: 完成提醒 + dock 跳动(不在前台时才跳) + 提示音
    }
  }
}

const rechecked = new Set<string>(); // 定时回查已处理过的轮次,见 StoreProvider 里那个 effect
// 已发出打断、还没等到 sidecar 回执(turn_ended / result)的会话。回执到之前不出队:
// 本地放闸后队列会立刻发下一条,而回执晚到一步,会把刚起的新一轮 status 打回 idle ——
// 消息其实在跑,界面却不转圈、没有打断按钮,看着像没执行。
const interruptAcks = new Set<string>();
// dock 跳动提醒(窗口在前台时系统本来就不跳)。用户可在设置里关掉,默认开 ——
// 只有显式存过 "0" 才算关,不然第一次启动读到 null 就成了默认关。
// 所有跳动都必须走 bounceDock:直接 invoke 会绕开这个开关,新增提醒点时最容易漏(自检盯着这条)。
export const DOCK_BOUNCE_KEY = "ChatCode-dock-bounce";
export const dockBounceOn = () => localStorage.getItem(DOCK_BOUNCE_KEY) !== "0";
const bounceDock = () => { if (dockBounceOn()) invoke("bounce_dock").catch(() => {}); };

// 提示音。WebAudio 现场合成两声「叮」,不带音频文件 —— 少一个要打进包、要管路径的资产。
// 不需要任何系统权限(放音不是录音,TCC 不管),也不受「系统设置 › 通知」里那个播放声音开关摆布,
// 所以它比挂在桌面通知上的声音更听话:用户在这儿关了就是关了。
// 前台也响,正好补上 dock 跳动的空档 —— 窗口在最前时 macOS 根本不跳。
export const SOUND_KEY = "ChatCode-alert-sound";
export const soundOn = () => localStorage.getItem(SOUND_KEY) !== "0";
let actx: AudioContext | null = null;
export const playDing = () => {
  if (!soundOn()) return;
  try {
    actx ??= new AudioContext();
    // 用户还没碰过界面时 AudioContext 是 suspended,这会儿排的音会攒着、等 resume 的瞬间一起炸响。
    // 所以先 resume 再排音;已经 running 的话这个 promise 立即 resolve,不多花一帧。
    actx.resume().then(() => {
      const at = actx!.currentTime;
      [[880, at], [1320, at + 0.09]].forEach(([f, t0]) => {
        const o = actx!.createOscillator(), g = actx!.createGain();
        o.frequency.value = f;                                  // sine 是默认波形
        g.gain.setValueAtTime(0.0001, t0);                      // 指数斜坡碰不得 0,从极小值起
        g.gain.exponentialRampToValueAtTime(0.18, t0 + 0.01);   // 1ms 太冲会「啪」,10ms 起音干净
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.35);
        o.connect(g).connect(actx!.destination);
        o.start(t0); o.stop(t0 + 0.36);
      });
    }).catch(() => {});
  } catch { /* WebAudio 不可用就安静点,不值得为提示音报错 */ }
};

// 提醒统一出口:再加提醒点时调这一个,不会漏掉任何一路开关(同 sessionBusy 那次的教训)。
const alertUser = () => { bounceDock(); playDing(); };

function notify(title: string, body: string) {
  try {
    if (Notification.permission === "granted") new Notification(title, { body });
    else if (Notification.permission !== "denied") Notification.requestPermission();
  } catch { /* Tauri webview 里需要 notification 插件,骨架先降级为角标 */ }
}

// ---------- context ----------
// 只放方法(state 走 StateCtx)。这里每一个都必须只吃 ref / dispatch / setState 这类稳定引用 ——
// 一旦有谁直接闭包捕获了 state,下面那个 useMemo([]) 就会把它冻在首帧的旧值上。要读实时状态走 stateRef。
interface Api {
  dispatch: (a: Action) => void;
  createSession: (cwd: string, resume?: string | null, title?: string, inheritFrom?: string | null, casual?: boolean, model?: string, projectPreset?: ProjectPreset) => void;
  // 空态输入框:建会话并把首条消息暂存,等 session_created 回来自动发出。cwd 为空 = 闲聊会话。
  startSessionWithMessage: (cwd: string, blocks: any[], projectPreset?: ProjectPreset) => void;
  requestHomeModels: () => void;        // 首页拉取模型列表
  setHomeModel: (model: string) => void; // 首页选中模型(持久化,新会话以此启动)
  setHomeEffort: (effort: EffortLevel | null) => void; // 新会话默认 effort,null = 自动
  setEffort: (id: string, effort: EffortLevel | null) => void; // 会话 effort 档位,null = 自动
  reopenSession: (id: string) => void;
  restoreSession: (id: string) => void;
  restartSession: (id: string) => void;
  chooseResume: (id: string, choice: ResumeChoice) => void;
  // 返回 false = 与 sidecar 断连、这条没发出去。调用方必须据此保住原文(别清输入框)。
  sendMessage: (id: string, blocks: any[], meta?: { html?: string; imgs?: Record<string, { media_type: string; data: string }> }) => boolean;
  // 返回 false = 队列已满、这条没进去。调用方必须据此提示用户并保住原文(别清输入框)。
  // at:定时发送的时刻(ms),到点前不出队;不给就是普通排队(agent 一空闲就发)
  enqueuePending: (id: string, item: { blocks: any[]; text: string; html?: string; imgs?: Record<string, { media_type: string; data: string }>; at?: number }) => boolean;
  cancelPending: (id: string, pid: string) => void;
  sendPendingNow: (id: string, pid: string) => void;   // 跳过出队闸(后台任务续跑等待 / 定时未到点),立刻发出这条待发
  cancelQueued: (id: string, pid: string) => void; // 取消 sidecar 队列里的待发(额度续跑 / 手机排的)
  setCollab: (on: boolean) => void; // 协作模式开关(存 sidecar,对之后新起的会话生效)
  setAutoResume: (on: boolean) => void; // 额度恢复时自动接着跑(存 sidecar)
  respondPermission: (id: string, requestId: string, behavior: "allow" | "deny", message?: string, remember?: RememberChoice) => void;
  interrupt: (id: string) => void;
  setModel: (id: string, model: string, label?: string, projectPreset?: ProjectPreset) => void; // label:模型表还没到时(刚配好 key)由调用方给出显示名
  requestModels: (id: string) => void;
  loadOlderHistory: (id: string, untilTs?: number) => void; // 历史分页:向 sidecar 要更早一段;untilTs = 至少取到这一刻(搜索跳转)
  clearContext: (id: string) => void;
  cancelGit: (runId: string) => void;
  runTerminal: (id: string, command: string) => void;
  sshReconnect: (id: string) => void;
  sshClose: (id: string) => void;
  configureSsh: (id: string, config: { host: string; username?: string; port?: string; keyPath?: string }) => void;
  bindProjectDir: (id: string, cwd: string) => void; // 闲聊会话挂上项目目录,变成项目会话
  searchMessages: (query: string, sessionId?: string, kind?: "all" | "user" | "agent", tag?: string) => void;
  requestAuthStatus: () => void;
  updateCli: (runtime: CliRuntime) => void;
  cancelCliUpdate: () => void;
  dismissCliUpdate: () => void;
  syncUiLang: (lang: string) => void; // 语言切换后同步给 sidecar
  refreshUsage: () => void; // 限额窗口重置时即时拉一次新用量
  refreshModelCatalog: () => void; // 设置里手动拉远程模型清单(绕过一天的 TTL)
  authAction: (provider: "claude" | "github" | "codex", action: "login" | "logout") => void;
  setProviderKey: (provider: string, apiKey: string) => void; // 存/清 其他 LLM provider 的 API key(本地 settings)
  setProviderConfig: (provider: string, config: { baseUrl?: string; smallFast?: string; models?: any[] } | null) => void; // 覆盖/重置 provider 的 baseUrl/模型表
  setCnEndpoint: (on: boolean) => void;                       // 国内节点总开关(GLM/Qwen/MiniMax 换国内域名)
  setDebugBrowser: (id: string) => void; // 全局调试浏览器(对之后新起的会话生效)
  setResumeMode: (mode: import("./types").ResumeMode) => void; // 重开大会话的恢复方式(存 sidecar,电脑和手机共用)
  listSshHosts: () => void;
  saveSshHost: (host: SshHost) => void;
  deleteSshHost: (id: string) => void;
  testSshHost: (host: SshHost) => void;
  requestGitInfo: (id: string) => void;
  stopTask: (id: string, taskId: string) => void; // 停 agent 起的后台任务(SDK 侧,没有 pid 可杀)
  requestGitLog: (id: string) => void;
  requestGitDiff: (id: string, from: string, to: string) => void;
  requestGitCommitDetail: (id: string, hash: string) => void;
  requestGitFileDiff: (id: string, from: string, to: string, file: string, tree?: boolean) => void; // tree:from/to 是每轮改动卡片的快照 tree,不是提交
  contextUsage: (id: string, preview: boolean) => Promise<ContextUsage>;
  compareBranches: (id: string, base: string, head: string) => void;
  suggestCommit: (id: string, force?: boolean, ai?: boolean, hints?: string) => Promise<{ message: string; merge?: boolean }>; // commit 弹窗:总结待提交改动;无新对话复用缓存,force 强制重跑;ai = 让模型读 diff 重写;hints = 给 AI 参考的小结初稿
  discoverExtensions: DiscoverExtensions;
  installRuntimePlugin: InstallRuntimePlugin;
  extUsage: () => Promise<string[][] | null>; // 近30天每轮用到的 skill / MCP / agent 键(设置页「近30天使用N次」);拿不到回 null
  favExists: (id: string, text: string) => Promise<boolean>; // 收藏的原消息是否还在会话日志里(/clear 会清掉)
  archiveSession: (id: string) => void; // 放进「归档」组顶部
  purgeSession: (id: string) => void; // 彻底删除:不进「最近历史」,本地文件全删
  renameSession: (id: string, title: string) => void;
  allowProjectSession: (id: string, model: string) => void;
  setAutoAllow: (id: string, on: boolean) => void; // 会话级"自动同意"
  setPermissionPreset: (id: string, key: string) => void; // 权限档位:一次写「自动同意」+ SDK 权限模式两个旋钮
  moveSession: (sessionId: string, groupId: string | null, beforeId: string | null) => void; // 拖拽排序 / 进出分组
  createGroup: (name: string) => void;
  renameGroup: (id: string, name: string) => void;
  deleteGroup: (id: string) => void; // 删组:组内会话回落到未分组
}
// 状态和方法分两个 context。方法那半身份永远不变(见下面 api 的 useMemo),所以只调方法的组件
// 用 useApi() 订阅它,就彻底不跟着 state 走了 —— 以前它俩挤在一个 context 里,
// 想要一个 authAction 也得连着整个 state 一起订上,任何一次 dispatch(用量 15s 一拍、别的会话在流式、
// 钱包 60s 一拍)都把这些组件重渲一遍。
const StateCtx = createContext<State>(null!);
const ApiCtx = createContext<Api>(null!);
// 既要 state 又要方法:照旧。返回的对象每次新建不要紧,重渲染只由 useContext 的订阅决定。
export const useStore = () => ({ ...useContext(ApiCtx), state: useContext(StateCtx) });
// 只要方法:用这个。少订一个 context,state 再怎么变也不惊动。
export const useApi = () => useContext(ApiCtx);

// ---------- 历史图片按需取 ----------
// 历史里的图片只有引用(见 ContentBlock 的 cc_blob),真数据留在 sidecar。这里给非 React 处
// (ImgTag 的 hover/点击)一条不经 context 的取数通道:模块级持有 ws 的 send + 一张 promise 缓存,
// 同一张图取多少次都只发一次请求、只在内存留一份 dataURL。
let blobSend: ((o: any) => void) | null = null;
const blobCache = new Map<string, Promise<string | null>>();       // 只放缩略图:一张几 KB,命中频繁(滚动来回划),留着划算
let fullHit: { id: string; p: Promise<string | null> } | null = null; // 原图一张能到几 MB,全缓下来内存只涨不降 —— 只留最近看的那张
const blobWaiters = new Map<string, (v: string | null) => void>();
const dropBlob = (id: string, full: boolean) => { if (full) { if (fullHit?.id === id) fullHit = null; } else blobCache.delete(id); };

/** 前端现场追加进 sidecar 的 ~/.ChatCode/client-diag.log(不随重启覆盖)。只给偶发、难复现的问题留证据用。 */
export const clientDiag = (text: string) => blobSend?.({ type: "client_diag", text });

// 主线程卡顿:1s 一拍,拍子迟到 >2s 就是 JS 被占住(按钮点了不响、计时停走)。后台节流也会迟到,只记可见时的。
// ponytail: 查清「打断/取消定时没反应」(2026-12-19)后删掉
{
  let last = performance.now();
  setInterval(() => {
    const now = performance.now(), gap = now - last;
    last = now;
    if (gap > 3000 && document.visibilityState === "visible") clientDiag(`main-stall ${Math.round(gap)}ms`);
  }, 1000);
}

export function fetchBlob(key: string, mediaType: string, full: boolean): Promise<string | null> {
  const id = `${key}:${full ? "full" : "thumb"}`;
  // 原图这一格同时兼作"飞行中"去重:连点两下不会发两次请求
  const hit = full ? (fullHit?.id === id ? fullHit.p : undefined) : blobCache.get(id);
  if (hit) return hit;
  const p = new Promise<string | null>((resolve) => {
    if (!blobSend) { resolve(null); return; }
    blobWaiters.set(id, resolve);
    blobSend({ type: "blob_get", key, mediaType, full });
    // 兜底:sidecar 没回(重启/断线)就当取不到,别让 hover 一直转圈。缓存也一并清掉,下次可重试。
    setTimeout(() => { if (blobWaiters.delete(id)) { dropBlob(id, full); resolve(null); } }, 20000);
  });
  if (full) fullHit = { id, p }; else blobCache.set(id, p);
  return p;
}

// 已要历史、还没到的会话。请求发在断线里 / 回包丢了,会话就一直空白(2026-12-19 重启后点开 ChatCode 会话只剩压缩卡片),
// 见 StoreProvider 里按它补要的那个 effect
const histWant = new Set<string>();
// 历史已回放进 timeline 的会话(新建会话没有历史,建时也记上)。不在这里的 = 还空着,切过去就补要
const histDone = new Set<string>();
let switchPerf = null as { id: string; t0: number; frame: number; hist: number; lag: number } | null; // 见 StoreProvider 里的切会话计时
export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initial);
  const wsRef = useRef<WebSocket | null>(null);
  const stateRef = useRef(state);
  // 默认模型被菜单过滤后，跟随当前可用列表的默认项。
  const homeModelArg = (): string | undefined => {
    const { homeModel, homeModels } = stateRef.current;
    if (homeModel !== "default" && (!homeModels.length || modelInList(homeModels, homeModel))) return homeModel;
    const fallback = homeModelRow(homeModels, homeModel);
    return fallback && (fallback.explicitDefault || modelProvider(fallback) !== "claude") ? fallback.value : undefined;
  };
  stateRef.current = state;
  // commit 自动总结的待响应 promise(按 sessionId 存,一个会话同时最多一个弹窗)
  const commitWaiters = useRef(new Map<string, { resolve: (r: { message: string; merge?: boolean }) => void; reject: (e: Error) => void }>());
  const favWaiters = useRef(new Map<string, (ok: boolean) => void>());
  const pluginInstallWaiters = useRef(new Map<string, (authorized: boolean | null) => void>());
  const extensionWaiters = useRef(new Map<string, (items: ExtensionEntry[] | null) => void>());
  const usageWaiters = useRef(new Map<string, (turns: string[][] | null) => void>());
  const ctxWaiters = useRef(new Map<string, { resolve: (d: ContextUsage) => void; reject: (e: Error) => void }>()); // 按请求匹配，避免刷新后拿到旧快照
  // 启动预取只做一次:连上后首个 index 到达时,异步暖各会话 git 分支状态 + 5h/周用量。断线重连会重置。
  const prefetched = useRef(false);
  // 重连后待对表:下一份 index 用来把本地"运行中"和 sidecar 的真状态校齐(见 index 分支)。
  const resync = useRef(false);
  const everConnected = useRef(false);
  // 空态输入框"发消息即建会话":会话 id 由 sidecar 生成、异步回来,先把首条消息暂存,等 session_created 到了再补发。
  const pendingFirst = useRef<any[] | null>(null);
  // 同目录重复建会话的拦截:标题只取目录 basename,同一目录建两次就是两条同名会话,
  // 侧栏根本分不出谁是谁。新建前先问一句,给"打开已有"的出口。
  const [dupAsk, setDupAsk] = useState<{ existing: IndexEntry; count: number; proceed: () => void } | null>(null);

  // 自动放行一条授权请求(等价于点"允许",不写规则文件)。函数声明,给下面 [] 依赖的 ws 回调闭包用。
  function autoAllowNow(id: string, requestId: string) {
    dispatch({ type: "decide_permission", id, requestId, decision: "allow" });
    dispatch({ type: "patch", id, patch: { status: "running" } });
    send({ type: "permission_response", sessionId: id, requestId, behavior: "allow" });
  }

  useEffect(() => {
    let stop = false, downTries = 0;
    async function connect() {
      const token = await sidecarToken;
      if (stop) return;
      const ws = new WebSocket(`ws://127.0.0.1:${SIDECAR_PORT}${token ? `?token=${encodeURIComponent(token)}` : ""}`);
      wsRef.current = ws;
      ws.onopen = () => {
        dispatch({ type: "connected", v: true });
        everConnected.current = true;
        downTries = 0;
        resync.current = true; // 见下面 index 分支:重连后拿 sidecar 的真状态校一次
        dismissToast(WS_DOWN);
        send({ type: "set_lang", lang: getLang() }); // 让 sidecar 一上来就按当前语言出消息
        syncFavorites(); // 断线期间改过的收藏补一份给 sidecar
      };
      ws.onerror = () => console.warn("[ws] 出错 readyState=", ws.readyState); // 紧跟着必有 onclose,这里只留个痕
      ws.onclose = (ev) => {
        console.warn(`[ws] 断开 code=${ev.code} reason=${ev.reason || "(空)"} wasClean=${ev.wasClean}`);
        dispatch({ type: "connected", v: false });
        interruptAcks.clear(); // 回执随连接一起丢了,别把队列永远按住
        prefetched.current = false;
        olderInflight.clear(); // 要更早历史的请求跟着断线丢了,不清的话往上翻永远停在"加载中"
        // 断连当下就把转圈停掉:那轮的 turn_ended 会丢在断线里,不停就一直转到天荒地老,
        // 而用户要等到手动发下一条才知道断了。真相以重连后的第一份 index 为准 ——
        // 那边会把「其实还在跑」的会话恢复回 running(见下面 resync 的两个方向)。
        for (const s of Object.values(stateRef.current.sessions))
          if (s.status === "running") dispatch({ type: "patch", id: s.id, patch: { status: "idle" } });
        // 启动时 sidecar 还在起(Rust 后台线程拉起,要 1~2 秒),这时连不上是正常加载,不弹;连上过再断才弹
        if (everConnected.current) toast(i18n.t("与后端断开 —— 正在重连,这期间发不出消息"), "error", WS_DOWN); // 带 key = 常驻,重连时收掉
        // sidecar 进程死了没人拉,重连只会一直失败、只能重启 app。连不上第 2 次起让 Rust 补起来(还活着时是空操作)
        if (everConnected.current && ++downTries >= 2) invoke("start_sidecar").catch(() => {});
        if (!stop) setTimeout(connect, 1500);
      };
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        switch (m.type) {
          case "fav_changed": // 手机长按收藏/取消。存完照常触发 favorites_sync,sidecar 那份跟着对齐
            applyRemoteFavorite(m.fav, m.id, !!m.on);
            break;
          case "index": {
            const act: Action = { type: "index", index: m.sessions, groups: m.groups, closed: m.closed };
            // 顺手同步进 ref,别只 dispatch:紧跟其后的 session_restored 要在新 index 里找刚恢复的那条,
            // 而 stateRef 要等 re-render 才更新。两条消息挨着到时就会扑空 —— 条目已经搬回列表了,
            // 却没人激活它,点「最近历史」看着像完全没反应。
            stateRef.current = reducer(stateRef.current, act);
            dispatch(act);
            // 重连后的第一份 index 兼作状态对表:断线期间那轮多半已经结束,turn_ended 却丢在断线里,
            // 界面就一直转圈。只在重连这一次做 —— 平时 index 可能比 user_message 先到,
            // 会把刚起的轮次错判成空闲,把待发队列提前放出去。
            if (resync.current) {
              resync.current = false;
              for (const e of m.sessions) {
                const s = stateRef.current.sessions[e.id];
                if (!s) continue;
                if (s.status === "running" && e.status !== "running")
                  dispatch({ type: "patch", id: e.id, patch: { status: "idle", bgWait: false, bgTasks: [] } });
                // 反向也要校:onclose 把转圈一律停了,可 sidecar 那边这轮多半还在跑 —— 不恢复就成了
                // 「界面空闲、后台在跑」,待发队列会当成空闲把下一条插进去。
                else if (s.status !== "running" && e.status === "running")
                  dispatch({ type: "patch", id: e.id, patch: { status: "running" } });
              }
            }
            // 启动后异步暖缓存:切到哪个会话都不再"Git…"闪一下,底部用量条也立刻有数。只在首个 index 触发。
            if (!prefetched.current) {
              prefetched.current = true;
              send({ type: "usage_refresh" }); // 5h / 周用量即时拉一次,不等下一拍轮询
              for (const e of m.sessions) if (!e.casual && e.cwd) send({ type: "git_info", sessionId: e.id });
            }
            break;
          }
          case "usage": dispatch({ type: "set_usage", usage: m.usage, kimiUsage: m.kimiUsage, codexUsage: m.codexUsage }); break;
          // 别端排在这个会话上的待发,只读显示。手机走 sidecar 真队列(msg_queue),别的前端走镜像(peer_pending),
          // 两条通路都指向「对端队列」这一栏 —— 本机自己的队列是前端 pending,不会经这两条回来,不重复。
          case "msg_queue": dispatch({ type: "set_peer_queue", id: m.sessionId, items: (m.items || []).map((x: any) => ({ ...x, srv: true })) }); break; // srv:sidecar 真队列,能取消
          case "peer_pending": dispatch({ type: "set_peer_queue", id: m.sessionId, items: m.items || [] }); break;
          case "cli_update_state":
            dispatch({ type: "cli_update_state", job: m.job ?? null, snapshot: m.snapshot });
            break;
          case "auth_status": {
            // 旧版开关存在 localStorage(只这台电脑的前端能用);搬进 sidecar 后让它一次性迁过去
            if (localStorage.getItem("ChatCode-auto-resume-quota") !== null) {
              if (localStorage.getItem("ChatCode-auto-resume-quota") === "1" && !m.status?.autoResume) send({ type: "set_auto_resume", on: true });
              localStorage.removeItem("ChatCode-auto-resume-quota");
            }
            const prev = stateRef.current.auth;
            dispatch({ type: "auth_status", status: m.status });
            // 刚配好第一把第三方 key → 自动选中这家的模型(判断见 pickAutoModel)
            const pick = pickAutoModel(prev, m.status, stateRef.current.homeModel);
            if (pick) {
              dispatch({ type: "set_home_model", model: pick.value }); // 新会话以此启动
              send({ type: "get_models", sessionId: HOME_MODELS_ID }); // 首页选择器的列表补上这家
              // 打开着的会话也顺手切过去(displayName 直接给:models 广播可能还没到,否则条子会显示原始 id)
              const aid = stateRef.current.activeId;
              if (aid) api.setModel(aid, pick.value, modelName(stateRef.current.homeModels, pick));
            }
            break;
          }
          case "catalog_refreshed": {
            dismissToast(CATALOG_TOAST);
            // "没变化"不是失败:多数时候各家确实没上新,说清楚是「已是最新」而不是让人以为没生效。
            if (!m.ok) toast(i18n.t("模型列表拉取失败：{{err}}", { err: m.error || i18n.t("网络不通") }), "error");
            else if (m.changed) toast(i18n.t("模型列表已更新（{{n}} 个）", { n: m.count }), "success");
            else toast(i18n.t("模型列表已是最新"), "success");
            break;
          }
          case "ssh_hosts": dispatch({ type: "ssh_hosts", hosts: m.hosts }); break;
          case "ssh_host_test":
            dismissToast(`ssh-test:${m.id}`); // 结果到了,收掉「正在测试…」
            dispatch({ type: "ssh_test", id: m.id, ok: m.ok, detail: m.detail });
            break;
          case "auth_action_result":
            if (m.manual) window.alert(`本机无法自动拉起登录窗口,请在终端手动执行:\n${m.manual}`);
            break;
          case "search_results": dispatch({ type: "search_results", tag: m.tag || "panel", results: m.results }); break;
          case "git_info": dispatch({ type: "git_info", id: m.sessionId, info: m.info }); break;
          case "git_log": dispatch({ type: "git_log", id: m.sessionId, data: { commits: m.commits, heads: m.heads } }); break;
          case "git_diff": dispatch({ type: "git_diff", id: m.sessionId, data: { from: m.from, to: m.to, ahead: m.ahead, behind: m.behind, files: m.files, error: m.error } }); break;
          case "commit_suggest": {
            const w = commitWaiters.current.get(m.sessionId);
            if (w) { commitWaiters.current.delete(m.sessionId); m.ok ? w.resolve({ message: m.message, merge: m.merge }) : w.reject(new Error(m.error || i18n.t("生成失败"))); }
            break;
          }
          case "context_usage": {
            const w = ctxWaiters.current.get(m.rid);
            if (w) { ctxWaiters.current.delete(m.rid); m.error ? w.reject(new Error(m.error)) : w.resolve(m.data); }
            break;
          }
          case "extension_plugin_install":
            pluginInstallWaiters.current.get(m.rid)?.(typeof m.authorized === "boolean" ? m.authorized : null);
            pluginInstallWaiters.current.delete(m.rid);
            break;
          case "extension_inventory":
            extensionWaiters.current.get(m.rid)?.(Array.isArray(m.items) ? m.items : null);
            extensionWaiters.current.delete(m.rid);
            break;
          case "ext_usage": usageWaiters.current.get(m.rid)?.(Array.isArray(m.turns) ? m.turns : null); usageWaiters.current.delete(m.rid); break;
          case "fav_exists": favWaiters.current.get(m.rid)?.(m.exists); favWaiters.current.delete(m.rid); break;
          // clipped 要带上:漏了的话「文件较大,只显示改动附近」那行提示永远不显示,用户会以为看到的是全文
          case "git_file_diff": dispatch({ type: "git_file_diff", id: m.sessionId, data: { from: m.from, to: m.to, file: m.file, patch: m.patch, clipped: m.clipped, error: m.error } }); break;
          case "git_commit_detail": dispatch({ type: "git_commit_detail", id: m.sessionId, data: {
            hash: m.hash, parents: m.parents, author: m.author, email: m.email, date: m.date,
            subject: m.subject, body: m.body, files: m.files || [], error: m.error } }); break;
          case "git_compare":
            dispatch({ type: "append", id: m.sessionId, item: { kind: "system", text: m.text, ts: Date.now() } }); break;
          // effort:用户选的档位 + CLI 实际要发的档位(降档后)。切档/切模型/plan 升降/会话启动时都会来
          case "effort": dispatch({ type: "patch", id: m.sessionId, patch: { effort: m.effort ?? null, effortApplied: m.applied } }); break;
          case "models":
            if (m.sessionId === HOME_MODELS_ID) dispatch({ type: "home_models", models: m.models });
            else dispatch({ type: "patch", id: m.sessionId, patch: { models: m.models } });
            break;
          case "session_deleted":
            if (m.parentId && stateRef.current.activeId === m.sessionId) api.reopenSession(m.parentId);
            dispatch({ type: "remove_session", id: m.sessionId }); break;
          // 「最近历史」恢复完成:条目已随前一条 index 回到列表,这里照常走重开(拉历史/接上下文)
          case "session_restored": api.reopenSession(m.sessionId); break;
          // 连上远程后 termCwd 会被远程命令写成 "user@host:/path";一断开就得清掉,
          // 否则目录栏一直挂着远程路径。清空即回落到本地项目目录(各处都按 termCwd || cwd 取)。
          case "ssh_status": dispatch({ type: "patch", id: m.sessionId,
            patch: { ssh: m.ssh, ...(m.ssh?.status === "connected" ? {} : { termCwd: undefined }) } }); break;
          case "resume_prompt":
            dispatch({ type: "patch", id: m.sessionId, patch: { resumePrompt: { tokens: m.tokens, ageMs: m.ageMs } } });
            break;
          case "tt_center_authorize":
            if (typeof m.authorizationUrl === "string" && m.authorizationUrl.startsWith("https://")) {
              toast(i18n.t("请在浏览器完成 TT Center 授权"));
              void openUrl(m.authorizationUrl);
            }
            break;
          case "system_note":
            dispatch({ type: "append", id: m.sessionId, item: { kind: "system", text: m.text, ts: Date.now() } });
            break;
          case "git_started":
            dispatch({type:"git_run", runId:m.runId, run:{id:m.sessionId, command:m.command}});
            break;
          case "terminal_chunk":
            dispatch({ type: "terminal_chunk", runId:m.runId, id: m.sessionId, command: m.command, text: m.text });
            break;
          case "terminal_result": {
            if (m.runId) dispatch({type:"git_run", runId:m.runId});
            // git 写操作跑完给一句反馈。顶栏按钮、分支面板、节点菜单发的命令都汇到这条通路,
            // 一处覆盖所有入口(各按钮自己盯 busy 标志的老做法总有漏的,而且失败也会谎报成功)。
            const opRaw = gitOpLabel(m.command);
            const op = opRaw ? i18n.t(opRaw) : "";
            // 失败取第一条关键行:git 的根因在前(Permission denied / [rejected] / CONFLICT),
            // 末行常是「…and the repository exists.」这类套话
            const lines: string[] = (m.output || "").trim().split("\n");
            const tail = (m.exitCode !== 0 && lines.find(l => /denied|rejected|CONFLICT|^\s*(fatal|error):/i.test(l))?.trim()) || lines.pop() || m.command;
            // 成功的这句压后到流光跑完再说(分支页那条线从发命令起最短亮 COMMIT_HOLD_MS / FLOW_HOLD_MS)——
            // 命令常常几百毫秒就完事,提示先弹、线还在跑,读起来像"说完成了但还没完"。
            // 慢命令(推几秒)早过了最短时长,wait ≤ 0 立刻弹。失败不压:错误要立刻见人。
            const key = `${m.sessionId}\n${m.command}`;
            const holdMs = /\bgit\s+commit\b/.test(m.command) ? COMMIT_HOLD_MS : /\bgit\s+(push|pull|fetch)\b/.test(m.command) ? FLOW_HOLD_MS : 0;
            const wait = holdMs - (Date.now() - (opStart.get(key) ?? 0));
            opStart.delete(key);
            const say = () => toast(m.exitCode === 0 ? i18n.t("已{{op}}", { op }) : i18n.t("{{op}}失败：{{tail}}", { op, tail }), m.exitCode === 0 ? "success" : "error");
            if (op) { if (m.exitCode === 0 && wait > 0) setTimeout(say, wait); else say(); }
            // 首页分支页(id 形如 home:<路径>)没有消息流可打印输出,失败会静默 —— 用 toast 兜一下
            else if (m.sessionId.startsWith("home:") && m.exitCode !== 0)
              toast(i18n.t("命令失败({{code}})：{{tail}}", { code: m.exitCode, tail }), "error");
            dispatch({ type: "resolve_terminal", runId:m.runId, id: m.sessionId, command: m.command, cwd: m.cwd, cwdChanged: m.cwdChanged, output: m.output, exitCode: m.exitCode });
            if (m.cwd) dispatch({ type: "patch", id: m.sessionId, patch: { termCwd: m.cwd } }); // 目录栏跟随 !cd
            send({ type: "git_info", sessionId: m.sessionId }); // 命令(commit/pull…)后立刻刷新,别等 15s 轮询
            send({ type: "git_log", sessionId: m.sessionId }); // 分支 Tab 的拓扑图同步刷新(merge/commit 会改变图)
            break;
          }
          case "session_created": {
            const name = m.title || (m.cwd || "").split("/").filter(Boolean).pop() || i18n.t("新会话");
            const sess = emptySession(m.sessionId, name, m.cwd, m.inheritFrom, m.casual);
            histDone.add(m.sessionId);
            // 首页选的模型要立刻落进 info.model(同 reopenSession 的做法)。不落的话这里是空,
            // 随后 sdk_init 只回裸 id(deepseek-v4-flash),sdk_init 里那个"带斜杠才保留"的判断就守不住,
            // provider 归属丢失 → sessionProvider 兜底判成 claude → DeepSeek 会话也显示 5h/周用量条。
            const homeModel = m.model ?? homeModelArg();
            sess.projectApproval = m.projectApproval ?? null;
            if (homeModel) sess.info.model = homeModel;
            const fromEmpty = !!pendingFirst.current; // 这条会话来自空态输入框(有暂存的首条消息)
            // 空态 → 会话:让空态输入框"变形扩宽"成会话输入框。用浏览器原生 View Transition(合成器 morph,
            // 不动 width、不 layout thrashing),两个输入框共享 view-transition-name 由浏览器配对插值。
            // flushSync 逼 React 在 VT 回调里同步换好 DOM,VT 才能抓到"新"快照。曲线/时长在 CSS 里调。
            const openNow = () => dispatch({ type: "open", session: sess });
            // 暂存的首条消息必须在 open 之后再发:sendMessage 往 sessions[id] 追加用户气泡,
            // 而 open 会用空 timeline 的 emptySession 覆盖该会话。fromEmpty 走异步 VT 回调时,
            // 若在回调外同步发,append 会先于 open 落地(或落到还不存在的会话上),随后被 open 抹掉 → 首条消息丢失。
            const sendFirst = () => { if (pendingFirst.current) { api.sendMessage(m.sessionId, pendingFirst.current); pendingFirst.current = null; } };
            // reduced-motion 不在这里拦截:仍走 VT,但 CSS 会把它降级成"只淡入淡出、无位移"(gentler, not zero)。
            const startVT = fromEmpty ? document.startViewTransition?.bind(document) : undefined;
            if (startVT) startVT(() => flushSync(() => { openNow(); sendFirst(); }));
            else { openNow(); sendFirst(); }
            // 模型列表补一次:sidecar 起 agent 时就广播过 models,但 fromEmpty 时 open 被推迟到
            // View Transition 回调里执行,那条广播往往先到、落在还不存在的会话上被 upd 丢掉,而且不会重发。
            // 列表空了,模型显示名/上下文窗口/provider 判定全部退化。
            send({ type: "get_models", sessionId: m.sessionId });
            dispatch({ type: "index", index: [
              { id: m.sessionId, title: name, cwd: m.cwd, sdkSessionId: null, createdAt: Date.now(), inheritFrom: m.inheritFrom ?? null, casual: m.casual ?? false, model: sess.info.model },
              ...stateRef.current.index,
            ] });
            // 首页新建的会话:侧栏顶部那条播一次入场动效(仅新项,不打扰已有项)。900ms 后清标记,防 stale 重播。
            if (fromEmpty) { dispatch({ type: "mark_created", id: m.sessionId }); setTimeout(() => dispatch({ type: "mark_created", id: null }), 900); }
            break;
          }
          case "history":
          {
            if (!histWant.delete(m.sessionId)) break; // 补要过一次时两份回包都会到,第二份再回放就是满屏重复
            try {
              // 先收齐再一次 dispatch,别逐条进 React(逐条是 O(n²),大会话重开卡死几秒,见 replayBatch)
              const acts: Action[] = [];
              // 晚到的(补要来的):实时事件(压缩卡片等)已先进了 timeline。它们 sidecar 都落了日志、history 里本就有,
              // 接在后面回放 = 重复 + 新旧颠倒。整段换掉
              if (stateRef.current.sessions[m.sessionId]?.timeline.length) acts.push({ type: "patch", id: m.sessionId, patch: { timeline: [] } });
              // 分页:没发过来的那段用量由 sidecar 合计好(base),先记上当底数,token 总数才是整个会话的
              if (m.base) acts.push({ type: "add_usage", id: m.sessionId, ...m.base });
              // 整段回放从头起算游标。会话关掉再重开(或删后恢复)时,模块级 tsSeq 还留着上次最后一条的时间,
              // 不清的话整段历史都比它早、全被顶成「那一刻+k」:气泡时间全错,搜索结果按真实时间跳过来落到第一条
              tsSeq.delete(m.sessionId);
              for (const msg of m.messages) handleSdkMessage((x) => acts.push(x), m.sessionId, msg, false, stateRef);
              acts.push({ type: "patch", id: m.sessionId, patch: { histMore: m.more ?? null } });
              dispatch({ type: "batch", id: m.sessionId, actions: acts });
              histDone.add(m.sessionId);
              const sp = switchPerf;
              if (sp && sp.id === m.sessionId && !sp.hist) sp.hist = performance.now() - sp.t0;
            } catch (e) { clientDiag(`history-throw ${m.sessionId.slice(0, 8)} n=${m.messages?.length} ${(e as Error)?.stack?.slice(0, 600)}`); }
          }
            dispatch({ type: "patch", id: m.sessionId, patch: { loadingHistory: false } }); // 回放完毕,撤下"加载中"
            break;
          case "history_older": {
            // 更早的一段:在临时会话里回放,只取它的 timeline 拼到前面。用量/上下文/模型这些
            // 状态类 action 一概不要 —— 用量已在 base 里算过,其余以最新那段为准。
            // 临时 id 的时间戳游标单独起算:共用本会话的游标会把这些旧消息的时间全顶成"现在"
            olderInflight.delete(m.sessionId);
            const tmp = `${m.sessionId}#older`;
            tsSeq.delete(tmp);
            try {
              const acts: Action[] = [];
              for (const msg of m.messages) handleSdkMessage((x) => acts.push(x), tmp, msg, false);
              const st = replayBatch({ ...initial, sessions: { [tmp]: emptySession(tmp, "", "") } }, tmp, acts);
              dispatch({ type: "prepend_history", id: m.sessionId, items: st.sessions[tmp].timeline, more: m.more ?? null });
            } catch (e) { clientDiag(`older-throw ${m.sessionId.slice(0, 8)} n=${m.messages?.length} ${(e as Error)?.stack?.slice(0, 600)}`); }
            break;
          }
          case "blob": { // 历史图片的按需取数回包(见 fetchBlob)
            const id = `${m.key}:${m.full ? "full" : "thumb"}`;
            const w = blobWaiters.get(id);
            if (w) { blobWaiters.delete(id); w(m.data ? `data:${m.media_type};base64,${m.data}` : null); }
            break;
          }
          case "session_ctx": // 重开时日志实算的上下文体积,回填进度条(单调守卫挡掉比现值小的);reset = 起了全新上下文,归零
            dispatch({ type: "set_context", id: m.sessionId, contextTokens: m.tokens, allowShrink: !!m.reset });
            break;
          case "sdk":
            if (m.message?.type === "result") interruptAcks.delete(m.sessionId);
            handleSdkMessage(dispatch, m.sessionId, m.message, true, stateRef);
            break;
          case "permission_request": {
            dispatch({ type: "append", id: m.sessionId, item: {
              kind: "permission", requestId: m.requestId, toolName: m.toolName, input: m.input,
              suggestions: m.suggestions, blockedPath: m.blockedPath, ts: Date.now(),
            } });
            // "自动同意"在这里落地(而不是在界面里),后台会话——没被打开、没在渲染——才同样生效。
            // AskUserQuestion 是要人选处理方案的提问卡,永远不自动答。
            if (stateRef.current.autoAllow[m.sessionId] && !m.input?.localProject && m.toolName !== "AskUserQuestion") {
              autoAllowNow(m.sessionId, m.requestId);
              break;
            }
            dispatch({ type: "patch", id: m.sessionId, patch: { status: "waiting" } });
            notify(i18n.t("需要你确认"), i18n.t("{{tool}} 等待授权", { tool: m.toolName }));
            alertUser(); // 会话待处理,dock 跳动 + 提示音
            break;
          }
          case "project_approval":
            dispatch({ type: "patch", id: m.sessionId, patch: { projectApproval: m.model } });
            break;
          case "auto_approve": // sidecar 广播的开关状态(任一端切换都同步过来)
            dispatch({ type: "set_auto_allow", id: m.sessionId, on: !!m.on });
            break;
          case "bg_services": { // 常驻服务清单(sidecar lsof 探测,变了才发),见 blockingBg
            const ids: string[] = m.ids ?? [];
            dispatch({ type: "patch", id: m.sessionId, patch: { bgServices: ids, bgWatch: m.watch ?? [] } });
            // 本轮已说完、只剩常驻服务挂着:续跑不会来了,当场放闸,不等 20 秒兜底。
            // 上面 result 那次被「还有后台任务」压住的完成提醒,在这里补(同兜底那条)。
            const s = stateRef.current.sessions[m.sessionId];
            if (s?.bgWait && s.status === "idle" && blockingBg({ ...s, bgServices: ids }).length === 0) {
              dispatch({ type: "patch", id: m.sessionId, patch: { bgWait: false, freshDone: true } });
              const w: string[] = m.watch ?? [];
              notify(i18n.t("任务完成"), ids.every((x) => w.includes(x)) ? i18n.t("监视命令在后台运行,可以继续对话") : i18n.t("常驻服务在后台运行,可以继续对话"));
              alertUser();
            }
            break;
          }
          case "perm_mode": // 权限模式:自己切的、CLI 启动时报的、另一端切的,都从这里回来
            dispatch({ type: "set_perm_mode", id: m.sessionId, mode: m.mode });
            break;
          case "spend": // 会话累计花费(sidecar 逐轮累加并落盘,重开会话会补发一条)
            dispatch({ type: "set_spend", id: m.sessionId, spend: m.spend });
            break;
          case "wallet": // 账户余额 + 今日/本月消费(按 provider),连上即发一次,之后随消费/轮询更新
            dispatch({ type: "set_wallet", wallet: m.wallet || {} });
            break;
          case "permission_resolved": // 另一端已处理这条授权,关掉本端还挂着的卡片
            dispatch({ type: "decide_permission", id: m.sessionId, requestId: m.requestId,
              decision: m.behavior === "deny" ? "deny" : "allow" });
            break;
          case "session_error":
            dispatch({ type: "append", id: m.sessionId, item: { kind: "system", text: i18n.t("错误: {{err}}", { err: m.error }), ts: Date.now() } });
            dispatch({ type: "patch", id: m.sessionId, patch: { status: "closed", loadingHistory: false } });
            break;
          // sidecar 那轮已经没了(重建 query / 打断兜底),但不会再有 result 来解锁 —— 手动放闸,
          // 否则 status 永远卡在运行中:打断点了没反应、待发队列也永远发不出去
          case "turn_ended":
            interruptAcks.delete(m.sessionId);
            dispatch({ type: "patch", id: m.sessionId, patch: { status: "idle", bgWait: false, bgTasks: m.bgTasks ?? [] } });
            break;
          case "session_converted":
            dispatch({ type: "patch", id: m.sessionId, patch: { casual: false, cwd: m.cwd, termCwd: m.cwd, title: m.title } });
            break;
          case "session_closed":
            dispatch({ type: "patch", id: m.sessionId, patch: { status: "closed" } });
            break;
        }
      };
    }
    connect();
    return () => { stop = true; wsRef.current?.close(); };
  }, []);

  // 只在 OPEN 时发。`?.` 只挡了 null:socket 还在 CONNECTING 时 send() 会抛
  // InvalidStateError("The object is in an invalid state."),冒到 React 里就是整屏错误页
  // (InfoPanel 挂载即调 requestGitInfo,重连窗口期一撞就炸)。发不出去就丢——
  // git_info/用量这类都是轮询,下一轮自己会补上。
  // 返回值 = 到底发出去没有:发消息/打断这种"一次性、丢了就没了"的调用必须看它,
  // 否则界面按发成功往下演(气泡贴上、转圈),而 sidecar 根本没收到。
  const send = (obj: any) => {
    const ws = wsRef.current;
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(obj));
    return true;
  };
  blobSend = send; // 给 fetchBlob 用(ImgTag 在 context 外调)

  // 收藏夹整份抄给 sidecar(~/.ChatCode/favorites.json),手机端经 relay 读这份。真身仍是 localStorage。
  const syncFavorites = () => send({ type: "favorites_sync", list: loadFavorites() });
  useEffect(() => {
    window.addEventListener(FAV_EVT, syncFavorites);
    return () => window.removeEventListener(FAV_EVT, syncFavorites);
  }, []);

  // 后台会话每 3 分钟刷一次 git 状态,顺带触发 sidecar 的节流 fetch —— 否则后台会话的「领先/落后」
  // 只在启动时刷一次,要切过去才更新。前台会话 Chat.tsx 已 15s 一轮,跳过。闭包里的 send 只读 wsRef,捕获首帧无妨。
  useEffect(() => {
    const t = window.setInterval(() => {
      const s = stateRef.current;
      for (const e of s.index) if (!e.casual && e.cwd && e.id !== s.activeId) send({ type: "git_info", sessionId: e.id });
    }, 180_000);
    return () => window.clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 依赖数组空的:下面这些方法只碰 send / dispatch / stateRef / 各 waiters ref / setDupAsk,全是稳定引用。
  // 身份一变就白拆 context 了(消费者照样每次重渲染),所以这里宁可 disable 掉 exhaustive-deps
  // 也不让 state 溜进依赖 —— 要读实时状态一律走 stateRef.current。
  const api = useMemo<Api>(() => ({
    dispatch,
    createSession(cwd, resume, title, inheritFrom, casual, model, projectPreset) {
      // resume = 要接续的 SDK 会话(恢复上下文);inheritFrom = 母会话条目 id(仅用于列表树形归属)
      const fire = () => send({ type: "create_session", cwd, resume, title, inheritFrom, casual, model, projectPreset, effort: stateRef.current.homeEffort ?? undefined });
      // 「开启子会话」(带 resume/inheritFrom)和闲聊(无目录)本就该新开,不拦;只拦"同目录再来一条平级新会话"
      const dup = cwd && !resume && !inheritFrom && !casual
        ? stateRef.current.index.filter((e) => e.cwd === cwd && !e.casual)
        : [];
      if (dup.length) { setDupAsk({ existing: dup[0], count: dup.length, proceed: fire }); return; }
      fire();
    },
    startSessionWithMessage(cwd, blocks, projectPreset) {
      const base = cwd.trim();
      pendingFirst.current = blocks;
      api.createSession(base, null, undefined, null, !base, homeModelArg(), projectPreset); // 无目录 = 闲聊会话
    },
    // sidecar 要知道用户的默认模型:菜单里的「默认」标记、新会话的 default 都由它定。先告知再要列表,列表里的标记才是新的
    requestHomeModels() { send({ type: "set_default_model", model: stateRef.current.homeModel }); send({ type: "get_models", sessionId: HOME_MODELS_ID }); },
    setHomeModel(model) { dispatch({ type: "set_home_model", model }); send({ type: "set_default_model", model }); send({ type: "get_models", sessionId: HOME_MODELS_ID }); },
    setHomeEffort(effort) { dispatch({ type: "set_home_effort", effort }); },
    setEffort(id, effort) {
      dispatch({ type: "patch", id, patch: { effort } }); // 乐观更新;sidecar 读回 CLI 实际档位后广播 effort 对齐
      send({ type: "set_effort", sessionId: id, effort });
    },
    reopenSession(id) {
      const entry = stateRef.current.index.find((e) => e.id === id);
      // 找不到就别闷声退出:以前这里 return 掉,用户点了「最近历史」界面纹丝不动,
      // 连是点丢了还是没点上都看不出来。说一声,至少知道该重试。
      if (!entry) { toast(i18n.t("这条会话没能打开,列表里已经找不到它了"), "error"); return; }
      // 前端已有该会话 timeline 时别再要 history:否则每次重新选中已打开的会话都会把整段历史再 append 一遍 → 满屏重复消息
      const haveHistory = !!stateRef.current.sessions[id];
      if (!haveHistory) {
        const sess = emptySession(id, entry.title, entry.cwd, entry.inheritFrom, entry.casual);
        if (entry.model) sess.info.model = entry.model; // 显示上次选的模型,不等 init
        if (entry.effort) sess.effort = entry.effort;
        // 有过历史(index 存了 lastUser)才标"加载中";全新空会话 timeline 本就该空,不显示 spinner
        if (entry.lastUser) sess.loadingHistory = true;
        dispatch({ type: "open", session: sess });
      } else {
        dispatch({ type: "activate", id });
      }
      // 送达即解除断开态:sidecar 会当场起进程,出错会回 session_error/closed 再关上。
      // 不能等 init —— SDK resume 是懒的,init 要等第一条消息才来,而断开态下输入框不渲染,发不出消息。
      if (!haveHistory) { histWant.add(id); histDone.delete(id); }
      if (send({ type: "reopen_session", sessionId: id, haveHistory, paged: true })) dispatch({ type: "revive", id }); // paged:只要最近几十轮,更早的 loadOlderHistory 按需要
      // 模型列表平时由 CLI 起来后上报。老会话要先选恢复方式(resume_prompt)才起 CLI,这期间列表是空的,
      // 底部模型名只能显示存着的原始值(opus[1m]),档位也出不来。先要一份缓存列表,不用等 CLI。
      if (!haveHistory) send({ type: "get_models", sessionId: id });
    },
    // 首页「最近历史」点一条:sidecar 把条目搬回 index 后回 session_restored,那时再 reopen
    // (要等新 index 到了,reopenSession 才在 state.index 里找得到这条)
    restoreSession(id) {
      send({ type: "restore_session", sessionId: id });
    },
    restartSession(id) {
      send({ type: "restart_session", sessionId: id });
    },
    chooseResume(id, choice) {
      dispatch({ type: "patch", id, patch: { resumePrompt: null } });
      if (choice === "summary") dispatch({ type: "compact_start", id }); // 立刻给反馈,不等 SDK 的 status
      // 取消 = 只是不把历史当上下文发给模型(sidecar 侧 resume=undefined),前端历史照常留着给用户看
      send({ type: "reopen_session", sessionId: id, choice });
    },
    sendMessage(id, blocks, meta) {
      // 恢复选项菜单还开着就直接发消息 = 完整恢复:先补发 choice=full 让 sidecar 起会话,再发消息
      // (sidecar 按序处理 ws 消息,reopen 会同步 sessions.set,后到的 user_message 一定能命中)
      if (stateRef.current.sessions[id]?.resumePrompt) {
        dispatch({ type: "patch", id, patch: { resumePrompt: null } });
        send({ type: "reopen_session", sessionId: id, choice: "full" });
      }
      // 先发再记账。反过来(先贴气泡 + 置 running 再发)在断连时就是那个"卡住"的样子:
      // 消息静默丢了,界面却一直转圈,点打断也没人收 —— 只能重启 app 才解得开。
      if (!send({ type: "user_message", sessionId: id, content: blocks })) {
        dispatch({ type: "append", id, item: { kind: "system", text: i18n.t("⚠ 与后端断开,这条没发出去 —— 正在重连,请稍后重发"), ts: nextTs(id) } });
        return false;
      }
      // composerHtml/Imgs:仅前端留存,给"编辑"按钮完整还原图片/引用 chip(blocks 里引用已并进纯文本,不可逆)
      dispatch({ type: "append", id, item: { kind: "user", blocks, ts: nextTs(id), composerHtml: meta?.html, composerImgs: meta?.imgs } });
      dispatch({ type: "patch", id, patch: { status: "running" } });
      return true;
    },
    enqueuePending(id, item) {
      // 满没满在这里判(读实时 state),不让调用方拿渲染快照自己判 —— 快照过期时 reducer 会
      // 静默吞掉这条,而调用方已经清空了输入框,用户写的东西就凭空没了。
      if ((stateRef.current.sessions[id]?.pending?.length ?? 0) >= PENDING_MAX) return false;
      dispatch({ type: "enqueue_pending", id, item: { pid: String(nextTs(id)), ...item } });
      return true;
    },
    cancelQueued(id, pid) { send({ type: "cancel_queued", sessionId: id, pid }); },
    setAutoResume(on) { send({ type: "set_auto_resume", on }); },
    setCollab(on) { send({ type: "set_collab", on }); },
    cancelPending(id, pid) {
      dispatch({ type: "remove_pending", id, pid });
    },
    // 定时未到点、或在等后台任务续跑时,点一下直接放行。模型正在说话时不放:会并进当前轮。
    sendPendingNow(id, pid) {
      const s = stateRef.current.sessions[id];
      const p = s?.pending?.find((x) => x.pid === pid);
      if (!p || s?.status === "running") return;
      dispatch({ type: "remove_pending", id, pid });
      api.sendMessage(id, p.blocks, { html: p.html, imgs: p.imgs });
    },
    respondPermission(id, requestId, behavior, message, remember) {
      // message:deny 时回给 agent 的文本(AskUserQuestion 用它把用户的选择传回)
      // remember:把当前授权对应的全部 suggestion 一次性回填给 SDK 落成规则
      dispatch({ type: "decide_permission", id, requestId, decision: behavior,
        answer: behavior === "deny" ? message : undefined, remembered: remember?.label });
      dispatch({ type: "patch", id, patch: { status: "running" } });
      send({ type: "permission_response", sessionId: id, requestId, behavior, message,
        updatedPermissions: remember?.updates });
      // 授权卡片里的 setMode 建议(如"本次会话自动接受所有文件编辑")是在 SDK 内部改模式的,
      // 它不回报,我们不记就永远不知道 —— 权限档位会一直显示旧档。跟着记一份,档位才推得准。
      const modeSug = remember?.updates.find((u) => u.type === "setMode");
      if (modeSug?.type === "setMode") {
        dispatch({ type: "set_perm_mode", id, mode: modeSug.mode as PermissionMode });
        send({ type: "set_perm_mode", sessionId: id, mode: modeSug.mode });
      }
    },
    allowProjectSession(id, model) {
      send({ type: "allow_project_session", sessionId: id, model });
    },
    setAutoAllow(id, on) {
      dispatch({ type: "set_auto_allow", id, on }); // 乐观更新;sidecar 会广播 auto_approve 回来对齐
      // 自动同意的执行下沉到 sidecar:开启后它对本会话所有授权请求直接放行(桌面/手机都不弹卡片),
      // 并把当下卡着的待授权一并放行 + 广播 permission_resolved 关掉各端卡片。
      send({ type: "set_auto_approve", sessionId: id, on });
    },
    // 档位只是"一次写两个旋钮"的快捷方式:各自仍走各自的正规入口,不另开一条状态。
    // 所以任何单独改动(比如授权卡片里点"本次会话自动接受所有文件编辑")照样能被推导成新档位或 custom。
    setPermissionPreset(id, key) {
      const preset = PERMISSION_PRESETS.find((p) => p.key === key);
      if (!preset) return; // custom 是推导态,不是可选项
      dispatch({ type: "set_auto_allow", id, on: preset.auto }); // 两处都乐观更新;sidecar 随后广播回来对齐
      dispatch({ type: "set_perm_mode", id, mode: preset.mode });
      send({ type: "set_auto_approve", sessionId: id, on: preset.auto });
      send({ type: "set_perm_mode", sessionId: id, mode: preset.mode });
    },
    // 轮次已经 idle、只是在等续跑时,SDK 那边没有正在跑的 query,interrupt 是空操作 ——
    // bgWait 闩锁就再也没人清了(它只由 result 清,而 result 不会再来)。所以本地必须同时放闸。
    // bgTasks 不动:打断只停这一轮,后台任务还在跑(sidecar 声明了 perTaskStopAffordance),停它走进程面板。
    interrupt(id) {
      const sent = send({ type: "interrupt", sessionId: id });
      if (sent) interruptAcks.add(id); // 等 sidecar 回执再出队,见 interruptAcks
      dispatch({ type: "patch", id, patch: { bgWait: false } });
      // 断连时 sidecar 收不到,那"打断"就必须在本地兑现:否则按钮点下去毫无反应,
      // 而这个态恰恰是最容易点它的时候(界面转圈不动就是因为断了)。
      if (!sent) {
        dispatch({ type: "patch", id, patch: { status: "idle" } });
        dispatch({ type: "append", id, item: { kind: "system", text: i18n.t("⚠ 与后端断开,已就地停止 —— 正在重连,请稍后重发"), ts: nextTs(id) } });
      }
    },
    setModel(id, model, labelHint, projectPreset) {
      const sess = stateRef.current.sessions[id];
      const hit = sess?.models?.find((m) => m.value === model);
      const name = labelHint ?? (hit && sess ? modelName(sess.models, hit) : model);
      const label = hit?.channelLabel ? name + " · " + hit.channelLabel : name;
      dispatch({ type: "append", id, item: { kind: "system", text: i18n.t("⚙ 模型已切换为 {{label}}", { label }), ts: Date.now() } });
      if (sess) dispatch({ type: "patch", id, patch: { info: { ...sess.info, model } } });
      send({ type: "set_model", sessionId: id, model, projectPreset });
      // 切到有订阅额度的 provider(Claude/Kimi):5h/周用量条这才显示,立刻探一次,别等下一轮广播才有数
      if (sess && ["claude", "kimi"].includes(sessionProvider({ ...sess, info: { ...sess.info, model } }))) send({ type: "usage_refresh" });
    },
    requestModels(id) { send({ type: "get_models", sessionId: id }); },
    loadOlderHistory(id, untilTs) {
      const more = stateRef.current.sessions[id]?.histMore;
      // 一次只要一段:滚动/跳转会连着触发。sidecar 正常几十毫秒就回,10s 没回当丢了,放行重发 ——
      // 不然一次丢包(没发出去也记了在途、回包没到)之后往上翻永远停在「正在加载」
      const t0 = olderInflight.get(id);
      if (!more || (t0 && Date.now() - t0 < 10_000)) return;
      if (t0) clientDiag(`older-retry ${id.slice(0, 8)} before=${more.before} age=${Date.now() - t0}`);
      if (send({ type: "history_older", sessionId: id, before: more.before, untilTs })) olderInflight.set(id, Date.now());
    },
    clearContext(id) {
      saveCtx(id, { t: 0 }); // 上下文清空,缓存也归零,重开别回填旧值
      dispatch({ type: "clear_timeline", id }); // 清空可见对话,匹配 CLI /clear
      send({ type: "clear_context", sessionId: id });
    },
    cancelGit(runId) { send({type:"cancel_git", runId}); },
    runTerminal(id, command) {
      const runId = crypto.randomUUID();
      const cwd = stateRef.current.sessions[id]?.termCwd || stateRef.current.sessions[id]?.cwd || "";
      dispatch({ type: "terminal_start", runId, id, command, cwd }); // 乐观回显,不等 sidecar
      // 分支图要在 commit/push/pull 期间点亮连线流光。命令从顶栏、分支面板、节点菜单三处发起,
      // 这里是唯一汇合点 —— 统一广播一次,免得每个入口各自设一遍状态(总有漏的)。
      window.dispatchEvent(new CustomEvent("cc-git-op", { detail: { id, command } }));
      opStart.set(`${id}\n${command}`, Date.now());
      // 气泡只等 terminal_result 收尾,而结果只回发命令的那条 ws:没发出去 / 等的时候断线重连,就永远「运行中」。
      const fail = (output: string) => {
        if (stateRef.current.gitRuns[runId]) dispatch({type:"git_run", runId});
        dispatch({ type: "resolve_terminal", runId, id, command, cwd, cwdChanged: false, output, exitCode: -1 });
      };
      if (!send({ type: "terminal_command", runId, sessionId: id, command })) fail(i18n.t("⚠ 与后端断开,命令没有发出"));
      else {
        // Git can spend 12s waiting for a background fetch before its 120s runtime.
        const check = (seconds: number) => {
          const current = stateRef.current;
          if (seconds === 60 && current.gitRuns[runId]) return setTimeout(() => check(150), 90_000);
          if (current.gitRuns[runId] || current.sessions[id]?.timeline.some(t => t.kind === "terminal" && t.pending && t.runId === runId))
            fail(i18n.t("⚠ {{n}} 秒没收到结果,命令是否执行未知", { n:seconds }));
        };
        setTimeout(() => check(60), 60_000);
      }
    },
    sshReconnect(id) { send({ type: "ssh_reconnect", sessionId: id }); },
    sshClose(id) { send({ type: "ssh_close", sessionId: id }); },
    configureSsh(id, config) { send({ type: "ssh_configure", sessionId: id, ...config }); },
    bindProjectDir(id, cwd) { send({ type: "casual_to_project", sessionId: id, cwd }); },
    searchMessages(query, sessionId, kind, tag = "panel") { send({ type: "search_messages", query, sessionId, kind, tag }); },
    requestAuthStatus() { send({ type: "auth_status" }); },
    updateCli(runtime) {
      if (!stateRef.current.cliJob) send({ type: "cli_update", runtime });
    },
    cancelCliUpdate() {
      const job = stateRef.current.cliJob;
      if (job) send({ type: "cli_update", runtime: job.runtime, action: "cancel", id: job.id });
    },
    dismissCliUpdate() {
      dispatch({ type: "cli_update_state", job: null });
    },
    syncUiLang(lang) { send({ type: "set_lang", lang }); }, // 语言切换后让 sidecar 同步出消息
    refreshUsage() { send({ type: "usage_refresh" }); },
    refreshModelCatalog() {
      toast(i18n.t("正在拉取模型列表…"), "info", CATALOG_TOAST); // 带 key:回包到了就地替换,不叠两条
      send({ type: "refresh_catalog" });
    },
    authAction(provider, action) { send({ type: "auth_action", provider, action }); },
    setProviderKey(provider, apiKey) { send({ type: "set_provider_key", provider, apiKey }); },
    setProviderConfig(provider, config) { send({ type: "set_provider_config", provider, config: config ?? {} }); },
    setCnEndpoint(on) { send({ type: "set_cn_endpoint", on }); },
    setResumeMode(mode) { send({ type: "set_resume_mode", mode }); },
    setDebugBrowser(id) { send({ type: "set_debug_browser", id }); },
    listSshHosts() { send({ type: "ssh_hosts" }); },
    saveSshHost(host) { send({ type: "ssh_host_save", host }); },
    deleteSshHost(id) { send({ type: "ssh_host_delete", id }); },
    // 测一次要三四秒,期间界面没任何反应 —— 挂个常驻 toast,收到结果时按 host id 精确收掉
    testSshHost(host) {
      if (host.id) {
        toast(i18n.t("正在测试…"), "info", `ssh-test:${host.id}`);
        // 兜底:ssh 那边最长 15s 就回包,但连接断了就永远回不来 —— 别让常驻 toast 挂死在屏上
        setTimeout(() => dismissToast(`ssh-test:${host.id}`), 20000);
      }
      send({ type: "ssh_host_test", host });
    },
    requestGitInfo(id) { send({ type: "git_info", sessionId: id }); },
    stopTask(id, taskId) { send({ type: "stop_task", sessionId: id, taskId }); },
    requestGitLog(id) { send({ type: "git_log", sessionId: id }); },
    requestGitDiff(id, from, to) { send({ type: "git_diff", sessionId: id, from, to }); },
    requestGitCommitDetail(id, hash) { send({ type: "git_commit_detail", sessionId: id, hash }); },
    requestGitFileDiff(id, from, to, file, tree) { send({ type: "git_file_diff", sessionId: id, from, to, file, tree: !!tree }); },
    contextUsage(id, preview) {
      return new Promise<ContextUsage>((resolve, reject) => {
        const rid = crypto.randomUUID();
        ctxWaiters.current.set(rid, { resolve, reject });
        send({ type: "context_usage", sessionId: id, rid, preview });
        setTimeout(() => { if (ctxWaiters.current.delete(rid)) reject(new Error(i18n.t("等待回答超时"))); }, 20000);
      });
    },
    compareBranches(id, base, head) { send({ type: "git_compare", sessionId: id, base, head }); },
    suggestCommit(id, force, ai, hints) {
      return new Promise<{ message: string; merge?: boolean }>((resolve, reject) => {
        commitWaiters.current.get(id)?.reject(new Error(i18n.t("已被新的请求取代"))); // 旧的未决请求作废
        commitWaiters.current.set(id, { resolve, reject });
        send({ type: "commit_suggest", sessionId: id, force: !!force, ai: !!ai, hints });
      });
    },
    installRuntimePlugin(runtime, target) {
      return new Promise((resolve) => {
        const rid = crypto.randomUUID();
        pluginInstallWaiters.current.set(rid, resolve);
        if (!send({ type: "extension_plugin_install", rid, runtime, target })) {
          pluginInstallWaiters.current.delete(rid);
          resolve(null);
          return;
        }
        setTimeout(() => { if (pluginInstallWaiters.current.delete(rid)) resolve(null); }, 95000);
      });
    },
    discoverExtensions(runtime, kind, cwds) {
      return new Promise((resolve) => {
        const rid = crypto.randomUUID();
        extensionWaiters.current.set(rid, resolve);
        if (!send({ type: "extension_inventory", rid, runtime, kind, cwds })) {
          extensionWaiters.current.delete(rid);
          resolve(null);
          return;
        }
        setTimeout(() => { if (extensionWaiters.current.delete(rid)) resolve(null); }, 16000);
      });
    },
    extUsage() {
      return new Promise<string[][] | null>((resolve) => {
        const rid = crypto.randomUUID();
        usageWaiters.current.set(rid, resolve);
        if (!send({ type: "ext_usage", rid })) { usageWaiters.current.delete(rid); resolve(null); return; }
        setTimeout(() => { if (usageWaiters.current.delete(rid)) resolve(null); }, 60000); // 首次全扫转录要几秒
      });
    },
    favExists(id, text) {
      return new Promise<boolean>((resolve) => {
        const rid = crypto.randomUUID();
        favWaiters.current.set(rid, resolve);
        // 没连上 / 等不到回包:当作还在,照常跳(最坏落到最近一条),别把人卡在设置页
        if (!send({ type: "fav_exists", sessionId: id, rid, text })) { favWaiters.current.delete(rid); resolve(true); return; }
        setTimeout(() => { if (favWaiters.current.delete(rid)) resolve(true); }, 8000);
      });
    },
    archiveSession(id) {
      const idx = stateRef.current.index;
      const top = idx.find((e) => e.groupId === ARCHIVE_ID && e.id !== id && (!e.inheritFrom || !idx.some((p) => p.id === e.inheritFrom)));
      dispatch({ type: "move_session", sessionId: id, groupId: ARCHIVE_ID, beforeId: top?.id ?? null }); // 乐观,sidecar 广播确认
      send({ type: "archive_session", sessionId: id });
    },
    purgeSession(id) {
      try { localStorage.removeItem(ctxKey(id)); } catch {} // 会话没了,缓存的上下文体积跟着走(id 不复用,留着永远读不到)
      dispatch({ type: "remove_session", id }); // 乐观移除,sidecar 再广播确认
      send({ type: "purge_session", sessionId: id });
    },
    renameSession(id, title) {
      dispatch({ type: "rename", id, title }); // 乐观改名,sidecar 落盘后再广播 index
      send({ type: "rename_session", sessionId: id, title });
    },
    moveSession(sessionId, groupId, beforeId) {
      dispatch({ type: "move_session", sessionId, groupId, beforeId }); // 乐观重排,sidecar 落盘后广播确认
      send({ type: "move_session", sessionId, groupId, beforeId });
    },
    createGroup(name) { send({ type: "create_group", name }); }, // 组的增删改直接以 sidecar 广播为准
    renameGroup(id, name) {
      dispatch({ type: "groups", groups: stateRef.current.groups.map((g) => g.id === id ? { ...g, name } : g) });
      send({ type: "rename_group", id, name });
    },
    deleteGroup(id) {
      dispatch({ type: "groups", groups: stateRef.current.groups.filter((g) => g.id !== id) });
      send({ type: "delete_group", id });
    },
  }), []); // eslint-disable-line react-hooks/exhaustive-deps -- 见上:身份必须永远不变

  // 定时待发到点的那一刻没有任何 state 变化,下面的出队 effect 不会自己重跑 —— 有定时项时每 15s 打一拍。
  // 用 interval 而不是精确 setTimeout:睡一夜那种长定时会被后台节流/系统睡眠掐停,醒来根本不响;
  // interval 在唤醒后立刻补一拍,最多晚一拍就发出去。
  const [timedTick, setTimedTick] = useState(0);
  const hasTimedPending = Object.values(state.sessions).some((s) => s.pending?.some((p) => p.at));
  useEffect(() => {
    if (!hasTimedPending) return;
    const iv = setInterval(() => setTimedTick((n) => n + 1), 15_000);
    return () => clearInterval(iv);
  }, [hasTimedPending]);

  // 当前会话有历史、8s 了 timeline 还没回放上(请求发在断线里 / 回包丢了 / 回放出错)就再要一次。sidecar 正常 1s 内回齐。
  // 切走再切回来会再查一次。clientDiag 留现场:2026-12-19 两次重启后会话空白,根因没抓到
  useEffect(() => {
    const id = state.activeId;
    if (!id || !state.connected) return;
    const t = setTimeout(() => {
      const s = stateRef.current, e = s.index.find((x) => x.id === id);
      if (!s.sessions[id] || histDone.has(id) || !e?.lastUser) return;
      clientDiag(`history-retry ${id.slice(0, 8)} want=${histWant.has(id)} items=${s.sessions[id].timeline.length}`);
      histWant.add(id);
      send({ type: "reopen_session", sessionId: id, haveHistory: false, paged: true });
    }, 8000);
    return () => clearTimeout(t);
  }, [state.activeId, state.connected]); // eslint-disable-line react-hooks/exhaustive-deps

  // 切会话计时:点击→首帧、→历史到达、期间主线程最长卡顿,一行写进 sidecar.log([perf] 切会话)。
  // 用来查"切过去输入框点不动"。WKWebView 没有 longtask API,卡顿用 50ms 定时器的迟到量估。
  useEffect(() => {
    const id = state.activeId;
    if (!id) return;
    const p = { id, t0: performance.now(), frame: 0, hist: 0, lag: 0 };
    switchPerf = p;
    requestAnimationFrame(() => requestAnimationFrame(() => { p.frame = performance.now() - p.t0; }));
    let last = performance.now();
    const iv = setInterval(() => { const n = performance.now(); p.lag = Math.max(p.lag, n - last - 50); last = n; }, 50);
    const done = setTimeout(() => {
      clearInterval(iv);
      const s = stateRef.current.sessions[id];
      send({ type: "perf_log", sessionId: id, frame: Math.round(p.frame), hist: Math.round(p.hist), lag: Math.round(p.lag), items: s?.timeline.length ?? 0, compacting: !!s?.timeline.some((t) => t.kind === "compact" && t.running) });
    }, 6000);
    return () => { clearInterval(iv); clearTimeout(done); };
  }, [state.activeId]); // eslint-disable-line react-hooks/exhaustive-deps

  // 退出前二次确认:有会话在跑(含后台任务、压缩)就把提示推给 Rust,关窗 / ⌘Q 时它弹原生确认框。
  // 常驻服务不算:dev server 一挂一整天,算上就每次退出都要点一下。
  const busyCount = Object.values(state.sessions).filter((s) => sessionBusy(s) || blockingBg(s).length > 0).length;
  useEffect(() => {
    const guard = busyCount ? [i18n.t("有 {{n}} 个会话还在运行，退出会中断它们。确定退出吗？", { n: busyCount }), i18n.t("退出"), i18n.t("取消")] : null;
    invoke("set_quit_guard", { guard }).catch(() => {});
  }, [busyCount]);

  // 待发队列自动出队:某会话变空闲(agent 完成上一轮)时发出队首。后台任务还在跑不拦,
  // 只拦它刚跑完、续跑轮马上要来的那一小会儿(bgResuming),否则消息会被并进续跑轮。
  // 压缩上下文期间 status 也是 idle,同样要按住:压到一半插进新一轮,压缩就白做了。
  // sendMessage 会把 status 立即置回 running,所以本 effect 不会对同一会话重复触发。
  useEffect(() => {
    for (const s of Object.values(state.sessions)) {
      const compacting = s.timeline.some((t) => t.kind === "compact" && t.running);
      // 断连时不出队:sendMessage 会失败,而这条已经从队列里摘掉了 —— 用户排的消息就凭空没了。
      if (state.connected && s.status === "idle" && !bgResuming(s) && !compacting && !interruptAcks.has(s.id) && s.pending && s.pending.length > 0) {
        // 定时消息没到点就跳过它,取后面第一条到点的 —— 否则一条约在凌晨的消息会把整条队列堵到凌晨
        const next = s.pending.find((p) => !p.at || p.at <= Date.now());
        if (!next) continue;
        dispatch({ type: "remove_pending", id: s.id, pid: next.pid });
        api.sendMessage(s.id, next.blocks, { html: next.html, imgs: next.imgs });
        // 排队发出的 /compact 也要起进度条:它同时是"这轮到底压没压成"的判据 —— 没有这条,
        // result 上的 compact_settle 找不到进行中的压缩,既不报"被并入了正在跑的那一轮",也不会自动重发。
        if (next.blocks.length === 1 && next.blocks[0]?.type === "text" && next.blocks[0].text === "/compact")
          dispatch({ type: "compact_start", id: s.id });
      }
    }
  }, [state.sessions, state.connected, timedTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // 定时回查:本次启动后真正跑完的一轮(freshDone)末尾带「定时回查」行 → 排一条到点自动发的定时消息。
  // 放 effect 不放 result 分支:result 到达时 stateRef 里可能还没有这一轮最后的正文。
  // 按「会话 + 最后一段正文的 ts」去重:用户取消后不会再被排回来;历史 reopen 的轮次 freshDone 为假,不会补排。
  // 排给 sidecar 而不是前端待发队列:前端队列在内存里,关窗口/重启就丢(见 sidecar 的 timed-queue.json)。
  useEffect(() => {
    for (const s of Object.values(state.sessions)) {
      if (!s.freshDone || s.status !== "idle" || s.bgWait) continue;
      let i = s.timeline.length - 1;
      while (i >= 0 && s.timeline[i].kind !== "user") i--;
      const turn = s.timeline.slice(i + 1);
      const last = [...turn].reverse().find((t) => t.kind === "agent_text");
      const key = `${s.id}:${last?.ts}`;
      if (!last || rechecked.has(key)) continue;
      rechecked.add(key);
      const r = recheckOf(turn);
      if (!r) continue;
      const time = new Date(r.at).toLocaleString();
      // 排进 sidecar 的 msgQueue(落盘,关窗口/重启照样到点发)。上限 3 条,和 sidecar 的 MSG_QUEUE_MAX 一致
      if ((s.peerQueue?.length ?? 0) >= 3) {
        dispatch({ type: "append", id: s.id, item: { kind: "system", ts: Date.now(), text: i18n.t("待发队列已满,没排上 {{time}} 的定时回查", { time }) } });
        continue;
      }
      if (!send({ type: "user_message", sessionId: s.id, content: [{ type: "text", text: r.text }], at: r.at })) continue;
      dispatch({ type: "append", id: s.id, item: { kind: "system", ts: Date.now(), text: i18n.t("已排到 {{time}} 定时回查,这期间会话空闲,可以继续聊别的", { time }) } });
    }
  }, [state.sessions]);

  // 带定时的待发(额度续跑、定时回查)落 localStorage:队列本身只在前端内存,重启 ChatCode 就丢 ——
  // 01:34 排了 02:21 的「继续」,01:47 重启,额度恢复了却没人发。只存纯文本项(图片 base64 太大);
  // 会话还没出现在 state 里(重启后只开了一部分)的条目原样保留,等它出现再恢复;超 12h 的当过期丢掉。
  // 恢复那一拍不写盘:dispatch 还没落进 state,此刻写会把刚恢复的又擦掉。
  const timedRestored = useRef(new Set<string>());
  useEffect(() => {
    const KEY = "ChatCode-timed-pending", stale = Date.now() - 12 * 3600_000;
    let saved: Record<string, import("./types").PendingMsg[]> = {};
    try { saved = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch {}
    let restoring = false;
    for (const s of Object.values(state.sessions)) {
      if (timedRestored.current.has(s.id)) continue;
      timedRestored.current.add(s.id);
      for (const p of saved[s.id] ?? []) {
        if (p.at && p.at > stale && !s.pending?.some((x) => x.pid === p.pid)) { dispatch({ type: "enqueue_pending", id: s.id, item: p }); restoring = true; }
      }
    }
    if (restoring) return;
    const next: Record<string, import("./types").PendingMsg[]> = {};
    for (const [id, items] of Object.entries(saved)) {
      const keep = items.filter((p) => p.at && p.at > stale);
      if (keep.length && !state.sessions[id]) next[id] = keep;
    }
    for (const s of Object.values(state.sessions)) {
      if (!timedRestored.current.has(s.id)) continue;
      const items = (s.pending ?? []).filter((p) => p.at && !p.imgs && p.blocks.every((b) => b.type === "text"));
      if (items.length) next[s.id] = items;
    }
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch {}
  }, [state.sessions]); // eslint-disable-line react-hooks/exhaustive-deps

  // 把本机待发队列镜像广播给别端(手机/另一台电脑)只读显示。本机队列是纯前端 pending,
  // 不进 sidecar,不广播的话别端根本不知道 —— 就是「手机看不到 PC 排队」那个问题。
  // 放这个 effect 里而不是逐个 enqueue/cancel/出队点手动发:pending 变化的入口太多(入队、取消、
  // 自动出队、断线重连后重建),一处监听全覆盖。空快照只在「刚从非空清空」时补一次,让对端清掉那栏;
  // 平时(一直空)不发,免得每次 state 刷新给每个会话刷一串空包。
  const peerSentSig = useRef(new Map<string, string>());
  useEffect(() => {
    for (const s of Object.values(state.sessions)) {
      const items = (s.pending ?? []).map((p) => ({ pid: p.pid, text: p.text }));
      const sig = JSON.stringify(items);
      const prev = peerSentSig.current.get(s.id);
      if (sig === prev) continue;                       // 内容没变,别重发
      if (items.length === 0 && prev === undefined) continue; // 从没发过又是空的:跳过,不刷空包
      peerSentSig.current.set(s.id, sig);
      send({ type: "peer_pending", sessionId: s.id, items });
    }
  }, [state.sessions]); // eslint-disable-line react-hooks/exhaustive-deps

  // bgWait 闩锁兜底。闩锁只由「后台任务续跑的 result」清,可后台任务退出后 SDK 不一定再起一轮 ——
  // 那条 result 永远不来,闩锁就把待发队列锁死:界面上 status 是 idle、后台任务条也没了(bgTasks 已被
  // 空电平清空),用户看着完全空闲,发出去的每条消息却都进排队区,只能手点「打断」才解得开。
  // 空闲 + 无后台任务连续 20 秒就认定续跑不会来了,自己放闸(真有续跑时它的第一条 assistant 就把
  // status 打回 running,计时器随即被下面的 else 撤掉)。
  // 计时器按会话存在 ref 里,不用 effect 的 cleanup 重建:state.sessions 会被别的会话的流式刷新
  // 带着变,cleanup 版每次刷新都重置计时,20 秒永远等不到。
  const bgWaitTimers = useRef(new Map<string, number>());
  useEffect(() => {
    const timers = bgWaitTimers.current;
    for (const s of Object.values(state.sessions)) {
      const stuck = s.status === "idle" && bgResuming(s);
      if (stuck && !timers.has(s.id)) {
        timers.set(s.id, window.setTimeout(() => {
          timers.delete(s.id);
          const cur = stateRef.current.sessions[s.id];
          if (cur && cur.status === "idle" && bgResuming(cur)) {
            // 走到这儿说明续跑轮确实不会来了 —— 那"轮次完成"就是此刻。
            // 上面 result 那次因为挂着后台任务把 ✅ 和提醒压住了(见 hasBg),欠的这一次在这里补,
            // 否则这种会话永远不点亮、也永远不响,用户以为还在跑。
            // 能走到 stuck 就一定欠着:用户中断(aborted)那条路会当场清掉 bgWait,压根进不来。
            dispatch({ type: "patch", id: s.id, patch: { bgWait: false, freshDone: true } });
            notify(i18n.t("任务完成"), i18n.t("后台任务已结束"));
            alertUser();
          }
        }, 20_000));
      } else if (!stuck && timers.has(s.id)) {
        clearTimeout(timers.get(s.id)); timers.delete(s.id);
      }
    }
    for (const id of [...timers.keys()]) // 会话被删/关掉,计时器一起收
      if (!state.sessions[id]) { clearTimeout(timers.get(id)); timers.delete(id); }
  }, [state.sessions]); // eslint-disable-line react-hooks/exhaustive-deps

  // 打开该目录已有的会话(而不是再建一条同名的)。空态输入框暂存的首条消息一并送进去。
  const openExisting = (id: string) => {
    setDupAsk(null);
    if (stateRef.current.sessions[id]) dispatch({ type: "activate", id });
    else api.reopenSession(id);
    const blocks = pendingFirst.current;
    pendingFirst.current = null;
    if (blocks) api.sendMessage(id, blocks);
  };

  // ApiCtx 在外、StateCtx 在内:api 的 value 永不变,state 变时 React 只需要重跑内层那个 Provider。
  return <ApiCtx.Provider value={api}><StateCtx.Provider value={state}>
    {children}
    {dupAsk && <ConfirmDialog
      title={i18n.t("该目录已有 {{count}} 个会话", { count: dupAsk.count })}
      body={<>{i18n.t("「{{title}}」", { title: dupAsk.existing.title })}{dupAsk.existing.lastUser ? <>{i18n.t("·最近：{{text}}", { text: dupAsk.existing.lastUser.slice(0, 40) })}</> : null}<br />
        {i18n.t("新建会话标题同样取目录名,建出来两条重名、上下文各自独立。")}</>}
      cancelLabel={i18n.t("打开已有")} confirmLabel={i18n.t("仍要新建")} danger={false}
      onCancel={() => openExisting(dupAsk.existing.id)}
      onConfirm={() => { setDupAsk(null); dupAsk.proceed(); }} />}
  </StateCtx.Provider></ApiCtx.Provider>;
}

export { emptySession };

// 给 scripts/store-replay.check.ts 用:回放批处理要和逐条 reducer 结果一致
export const __test = { reducer, emptySession, handleSdkMessage, initial };
