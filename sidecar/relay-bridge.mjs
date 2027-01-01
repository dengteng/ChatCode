// 步骤C：sidecar ⇄ relay 出站桥。
//
// relay（独立部署的中转服务）在手机与本机之间加了一层信封。本模块把
// 每个手机会话（cid）映射成一条**真实的 loopback ws 客户端**连到本机 sidecar
// （ws://127.0.0.1:PORT）。这样每个手机在 sidecar 眼里就是普通的一个"浏览器窗口"：
// 天然进入 wss.clients、天然收到 index/usage/广播，现有会话 handler 一行都不用改。
//
// 信封协议：
//   host 收：{t:"app_open"|"app_close", cid} / {t:"app_msg", cid, data}
//   host 发：{t:"to_app", cid, data}（回单个手机）/ {t:"broadcast", data}（回全部）
// 本桥只用 to_app（每条 sidecar 输出按 cid 精确回程；广播场景 sidecar 已逐 client 各发一份）。
import { WebSocket } from "ws";
import { createLan } from "./relay-lan.mjs";
import os from "os";
import { execFileSync } from "node:child_process";

// macOS 的 hostname 可能随 Wi-Fi 反查变成 bogon。沿用 Bonjour 名，匹配手机已有记录。
function defaultHostName() {
  if (process.platform === "darwin") {
    try {
      const local = execFileSync("/usr/sbin/scutil", ["--get", "LocalHostName"], {
        encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (local) return `${local}.local`;
    } catch { /* 未设置或 scutil 不可用，沿用系统名 */ }
  }
  return os.hostname();
}

export function startRelayBridge({ port, relayUrl, hostToken, hostName, hostId, getActiveSessions, workRoot }) {
  const HOST_URL = `${relayUrl.replace(/\/$/, "")}/host?token=${encodeURIComponent(hostToken)}`;
  // 回连本机 sidecar 也得带握手令牌(同一进程,直接读 env;没设 = 开发模式,不校验)
  const LOCAL_URL = `ws://127.0.0.1:${port}`
    + (process.env.CHAT_CODE_TOKEN ? `?token=${encodeURIComponent(process.env.CHAT_CODE_TOKEN)}` : "");
  // 手机端用来区分「当前连的是哪台电脑」。优先用显式配的名字，否则用机器名。
  const NAME = hostName || process.env.CHAT_CODE_HOST_NAME || defaultHostName();
  // 稳定机器 id(生成方:server.mjs 落盘 settings.json)。relay 按它去重 —— 机器名会被 macOS 网络环境改,
  // 按名字注册会把同一台记成多台;id 不变,名字只当显示用。没传就退回名字(旧 sidecar 行为)。
  const ID = hostId || NAME;
  const log = (...a) => console.log("[relay-bridge]", ...a);

  let relay = null;
  let retry = 0;
  let stopped = false;
  let reconnectAt = null;   // 待重连的定时器。stop() 不清它的话，关掉之后还会再连回来
  let lastActivityAt = 0; // activity 上报节流
  const locals = new Map(); // cid -> { ws, queue: string[] }

  const lan = HOST_URL.startsWith("wss://") ? createLan(relaySend, toLocal, NAME, workRoot, {
    open(cid, previous) {
      // Preserve in-flight loopback requests on a late upgrade. A relay close
      // can only tear down its old cid, not the new independent connection.
      const entry = locals.get(previous);
      if (!entry) return openLocal(cid, false, true);
      locals.delete(previous);
      clearTimeout(entry.timer);
      entry.independent = true;
      entry.cid = cid;
      locals.set(cid, entry);
      return entry;
    },
    close: closeLocal,
  }) : null;
  function closeLocal(cid) {
    const e = locals.get(cid);
    if (!e) return;
    locals.delete(cid);
    e.closed = true;
    clearTimeout(e.timer);
    e.direct?.ws.terminate();
    e.ws?.close();
  }
  function closeAllLocals(all = false) { for (const [cid, e] of locals) if (all || !e.independent) closeLocal(cid); }

  function openLocal(cid, wifi, independent = false) {
    if (locals.has(cid)) return;
    const entry = { cid, independent, ws: null, queue: [], start() {
      if (!entry.closed && !entry.ws) startLocal(entry.cid, entry);
    } };
    locals.set(cid, entry);
    // 给直连一次短暂的抢先机会，让第一份 index 也走本地；旧端不等待。
    if (independent) return entry;
    if (wifi && lan) {
      entry.timer = setTimeout(entry.start, 1200);
      lan.offer(cid, entry);
    } else entry.start();
  }
  function startLocal(cid, entry) {
    const lws = new WebSocket(LOCAL_URL);
    entry.ws = lws;
    lws.on("open", () => {
      for (const s of entry.queue.splice(0)) { try { lws.send(s); } catch {} }
    });
    // 两条路径共用同一个本地 ws，切换时不重复订阅或重发指令。
    lws.on("message", (buf) => {
      let data; try { data = JSON.parse(buf.toString()); } catch { return; }
      if (entry.closed) return;
      if (entry.direct?.ws.readyState === 1) {
        try { entry.direct.send({ data }); } catch { entry.direct.ws.terminate(); }
      } else if (!entry.independent) relaySend({ t: "to_app", cid, data });
      // 多 host 路由:有 SDK 轮就说明本会话活跃,上报当前活跃集合(节流,侧车逐 client 各发一份,会重复)
      if (data?.type === "sdk" && data.message) {
        const now = Date.now();
        if (now - lastActivityAt > 5000) { lastActivityAt = now; relaySend({ t: "activity", sessions: (getActiveSessions?.() ?? []) }); }
      }
    });
    lws.on("close", () => { if (locals.get(entry.cid) === entry) closeLocal(entry.cid); });
    lws.on("error", (e) => log(`本地 ws 出错 cid=${cid}:`, e.message));
  }

  function toLocal(cid, data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    if (["cli_update","device_action","worker_settings","project_models","allow_project_session"].includes(data?.type)) return; // 全局 CLI 更新只允许在本机界面发起。
    if (data?.type === "set_model") data.fromRelay = true;
    if (data?.projectPreset !== undefined) delete data.projectPreset; // 仅桌面可在创建或切换模型时授权
    const entry = locals.get(cid);
    if (!entry) return; // app_msg 早于 app_open：正常情况下 relay 保证顺序，忽略即可
    const s = JSON.stringify(data);
    if (entry.ws?.readyState === 1) { try { entry.ws.send(s); } catch {} }
    else entry.queue.push(s);
  }

  function relaySend(obj) {
    if (relay?.readyState === 1) { try { relay.send(JSON.stringify(obj)); } catch {} }
  }

  function connect() {
    log("连接 relay/host…");
    const ws = new WebSocket(HOST_URL);
    relay = ws;
    // 心跳。必须有:relay 那侧判死走的是 ws.terminate(),直接销毁 socket 不发 close
    // frame。网络路径已经断了(换 WiFi、NAT 超时)的话这边收不到 FIN,TCP 停在
    // ESTABLISHED —— on("close") 永远不触发,于是永不重连,手机那头就一直是「电脑离线」。
    // 间隔跟 relay 对齐(25s),判死条件同样是「上一轮 ping 没等到 pong」。env 只给测试调小用。
    const beatMs = Number(process.env.CHAT_CODE_RELAY_BEAT_MS) || 25000;
    let alive = true;
    ws.on("pong", () => { alive = true; });
    const beat = setInterval(() => {
      if (!alive) { log("relay 心跳超时，断开重连"); try { ws.terminate(); } catch {} return; }
      alive = false;
      try { ws.ping(); } catch {}
    }, beatMs);
    ws.on("open", () => { retry = 0; log(`已连上 relay（host 在线，机器名=${NAME}）`); relaySend({ t: "hello", id: ID, name: NAME, sessions: (getActiveSessions?.() ?? []) }); lan?.publish(); });
    ws.on("message", (buf) => {
      let m; try { m = JSON.parse(buf.toString()); } catch { return; }
      if (typeof m.cid === "string" && m.cid.startsWith("direct:")) return;
      if (m.t === "app_open") openLocal(m.cid, m.wifi);
      else if (m.t === "app_msg" && m.data?.__lan) lan?.offer(m.cid, locals.get(m.cid));
      else if (m.t === "app_msg") toLocal(m.cid, m.data);
      else if (m.t === "app_close") closeLocal(m.cid);
    });
    ws.on("close", () => {
      clearInterval(beat);   // 漏了就是每条死连接留一个定时器,还会 ping 已关闭的 ws
      relay = null;
      closeAllLocals(); // relay 重连后会补发全部 app_open，旧本地连接清掉避免重复
      if (stopped) return;
      const delay = Math.min(1000 * 2 ** retry++, 15000);
      log(`relay 断开，${delay}ms 后重连`);
      reconnectAt = setTimeout(connect, delay);
    });
    ws.on("error", (e) => { log("relay 连接出错:", e.message); try { ws.close(); } catch {} });
  }

  connect();
  return { stop() { stopped = true; lan?.stop(); clearTimeout(reconnectAt); try { relay?.close(); } catch {} closeAllLocals(true); } };
}
