import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  Bot,
  Globe,
  Laptop,
  SquareTerminal,
  ChevronDown,
  FileDown,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { remoteCall } from "../lib/remote";
import { useStore } from "../store";
import { revealPath } from "../native";
import type { SshHost, ModelInfo } from "../types";
import "./devices.css";

const action = (action: string, data: object = {}) => remoteCall({ type: "device_action", action, ...data });
type Edit = (host: SshHost) => void;
function Toggle({
  label,
  value,
  disabled,
  change,
}: {
  label: string;
  value: boolean;
  disabled?: boolean;
  change: () => void;
}) {
  return (
    <button
      className="dev-switch"
      aria-label={label}
      role="switch"
      aria-checked={value}
      disabled={disabled}
      onClick={change}
    />
  );
}
function Status({ ok, good, bad }: { ok?: boolean; good: string; bad: string }) {
  const { t } = useTranslation();
  return (
    <span className={"dev-state " + (ok === undefined ? "" : ok ? "good" : "bad")}>
      {ok === undefined ? t("未检测") : ok ? good : bad}
    </span>
  );
}
function Confirm({ text, accept, cancel }: { text: string; accept: () => void; cancel: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="dev-confirm" role="alert">
      <span>{text}</span>
      <button onClick={cancel}>{t("取消")}</button>
      <button className="primary" onClick={accept}>
        {t("确认")}
      </button>
    </div>
  );
}

function Device({
  host: h,
  edit,
  open,
  toggle,
}: {
  host: SshHost;
  edit: Edit;
  open: boolean;
  toggle: () => void;
}) {
  const { t } = useTranslation();
  const { deleteSshHost, saveSshHost } = useStore();
  const [ssh, setSSH] = useState<boolean>();
  const [models, setModels] = useState<ModelInfo[]>();
  const [ports, setPorts] = useState<Record<string, boolean>>({});
  const [view, setView] = useState(false);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState("");
  const [file, setFile] = useState("");
  const hostId = h.id!;
  const hasPorts = !!(h.httpPort || h.socksPort);
  const portOK = Object.values(ports).length ? Object.values(ports).every(Boolean) : undefined;
  const agentOK = models ? !!models.length : undefined;
  const checks = [ssh, agentOK, portOK].filter((x) => x !== undefined);
  const mixed = checks.includes(true) && checks.includes(false);
  async function lookup() {
    try {
      const r = await remoteCall<{ models: ModelInfo[] }>({ type: "project_models", hostId });
      setModels(r.models);
    } catch (e) {
      setModels([]);
      throw e;
    }
  }
  async function run(kind: string) {
    setError("");
    setPending(kind);
    setConfirm("");
    try {
      if (kind === "check") {
        setSSH(undefined);
        setPorts({});
        setModels(undefined);
        setView(false);
        const results = await Promise.allSettled([
          action("ssh", { hostId }).then(
            () => setSSH(true),
            (e) => {
              setSSH(false);
              throw e;
            },
          ),
          ...(hasPorts ? [action("probe", { hostId }).then((r) => setPorts(r.ports))] : []),
          ...(h.showModels || models ? [lookup()] : []),
        ]);
        setError(results.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : [])).join(" · "));
      } else if (kind === "models") {
        await lookup();
        setView(true);
      } else if (kind === "export") {
        setFile((await action("export", { hostId })).file);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setPending("");
    }
  }
  const busy = !!pending;
  return (
    <article className={"dev-card " + (open ? "expanded" : "")}>
      <div className="dev-line dev-title">
        <button className="dev-summary" onClick={toggle} aria-expanded={open}>
          <span className="dev-icon">
            <Laptop size={22} />
          </span>
          <span>
            <b>{h.label || h.host}</b>
            <small>
              {h.username ? h.username + "@" : ""}
              {h.host}:{h.port || 22} · SSH
            </small>
          </span>
        </button>
        <Status
          ok={checks.length ? checks.every(Boolean) : undefined}
          good={t("检测通过")}
          bad={mixed ? t("部分可用") : t("连接异常")}
        />
        {open && (
          <>
            <button disabled={busy} onClick={() => run("check")}>
              <RefreshCw size={14} />
              {busy ? t("处理中…") : t("检测")}
            </button>
            <button aria-label={t("编辑设备")} onClick={() => edit(h)}>
              <Pencil size={15} />
            </button>
          </>
        )}
        <button className="dev-flat" aria-label={t("展开或收起")} onClick={toggle} aria-expanded={open}>
          <ChevronDown size={16} style={{ transform: open ? "rotate(180deg)" : "" }} />
        </button>
      </div>
      {open && (
        <>
          <div className="dev-line">
            <SquareTerminal />
            <div>
              <b>{t("SSH 连接")}</b>
              <small>{t("密钥认证 · 终端与文件访问")}</small>
            </div>
            <Status ok={ssh} good={t("认证通过")} bad={t("未连接")} />
          </div>
          <div className="dev-line">
            <Bot />
            <div>
              <b>{t("远程 Agent")}</b>
              <small>
                {agentOK
                  ? t("已发现 {{n}} 个模型", { n: models!.length })
                  : t("使用设备上已启用的模型渠道")}
              </small>
            </div>
            {agentOK !== undefined && <Status ok={agentOK} good={t("可用")} bad={t("不可用")} />}
            <button disabled={busy} onClick={() => (view ? setView(false) : run("models"))}>
              {view ? t("收起") : t("查看模型")}
            </button>
          </div>
          {view &&
            models?.map((m) => (
              <div key={m.value} className="dev-model">
                {m.displayName}
                <small>{m.channelLabel} · {m.model}</small>
              </div>
            ))}
          <div className="dev-option">
            <div>
              {t("在模型菜单中显示")}
              <small>{t("命令在本机执行，默认本次会话全部放行，可随时更改。")}</small>
            </div>
            <Toggle
              label={t("在模型菜单中显示")}
              value={!!h.showModels}
              disabled={busy}
              change={() => saveSshHost({ ...h, showModels: !h.showModels })}
            />
          </div>
          <div className="dev-line">
            <Globe />
            <div>
              <b>{t("网络代理")}</b>
              <small>
                {hasPorts
                  ? [h.socksPort && "SOCKS5 " + h.socksPort, h.httpPort && "HTTP " + h.httpPort]
                      .filter(Boolean)
                      .join(" · ")
                  : t("未配置端口映射")}
              </small>
            </div>
            {hasPorts ? (
              <>
                <Status ok={portOK} good={t("端口响应")} bad={t("映射异常")} />
                <button disabled={busy} onClick={() => setConfirm("export")}>
                  <FileDown size={15} />
                  {t("Clash 配置")}
                </button>
              </>
            ) : (
              <button onClick={() => edit(h)}>{t("配置映射")}</button>
            )}
          </div>
          {file && (
            <button className="dev-flat" onClick={() => revealPath(file)}>
              {t("在访达中显示配置文件")}
            </button>
          )}
          <div className="dev-bottom">
            <details>
              <summary>{t("查看端口映射与诊断")}</summary>
              <p>
                SSH · {h.host}:{h.port || 22}
              </p>
              {(
                [
                  ["socks", h.socksPort, 10808],
                  ["http", h.httpPort, 10809],
                ] as const
              ).map(
                ([k, p, target]) =>
                  p && (
                    <p key={k}>
                      {k.toUpperCase()} · 127.0.0.1:{p} → {target}　
                      {ports[k] === undefined ? t("未检测") : ports[k] ? t("端口响应") : t("未响应")}
                    </p>
                  ),
              )}
              <small>{t("请在映射工具中设置端口。检测只验证协议响应，出口线路由 Clash 管理。")}</small>
            </details>
            <button className="dev-flat" aria-label={t("删除设备")} onClick={() => setConfirm("delete")}>
              <Trash2 size={15} />
            </button>
          </div>
          {confirm && (
            <Confirm
              text={
                confirm === "delete"
                  ? t("删除本机保存的设备？不会删除密钥或远端文件。")
                  : t("通过 SSH 读取远端代理密码，导出到下载目录。文件包含明文凭据，请勿分享。")
              }
              cancel={() => setConfirm("")}
              accept={() => (confirm === "delete" ? deleteSshHost(hostId) : run("export"))}
            />
          )}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </article>
  );
}
const names = { worker: "Agent Worker", socks: "SOCKS5", http: "HTTP / HTTPS" };
type Service = keyof typeof names;
type State = { loaded: boolean; running: boolean; installed?: boolean };
function Sharing() {
  const { t } = useTranslation();
  const [states, setStates] = useState<Partial<Record<Service, State>>>({});
  const [pending, setPending] = useState(false);
  const [ask, setAsk] = useState<Service>();
  const [error, setError] = useState("");
  async function refresh(kind?: Service) {
    setAsk(undefined);
    setPending(true);
    setError("");
    const enabled = kind ? !states[kind]?.loaded : undefined;
    const result = await Promise.allSettled([
      remoteCall({ type: "worker_settings", enabled: kind === "worker" ? enabled : undefined }).then((r) => {
        setStates((s) => ({ ...s, worker: { loaded: r.enabled, running: r.enabled } }));
        if (r.detail) throw Error(r.detail);
      }),
      (kind && kind !== "worker" ? action("toggle", { kind, enabled }) : action("shared")).then((r) =>
        setStates((s) => ({ ...s, http: r.http, socks: r.socks })),
      ),
    ]);
    setError(result.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : [])).join(" · "));
    setPending(false);
  }
  useEffect(() => {
    void refresh();
  }, []);
  return (
    <>
      <div className="dev-tools">
        <b>{t("允许其他设备使用这台电脑")}</b>
        <button disabled={pending} onClick={() => refresh()}>
          {t("刷新")}
        </button>
      </div>
      <article className="dev-card">
        {(Object.keys(names) as Service[]).map((k) => {
          const s = states[k];
          return (
            <div key={k} className="dev-line">
              {k === "worker" ? <Bot /> : <Globe />}
              <div>
                <b>{names[k]}</b>
                <small>
                  {k === "worker"
                    ? t("需保持 ChatCode 运行。SSH 登录设备可使用本机已启用的订阅和付费 API。")
                    : "127.0.0.1:" + (k === "http" ? 10809 : 10808) + " · " + t("密码认证 · 登录自启动")}
                </small>
              </div>
              <Status ok={s?.running} good={t("运行中")} bad={s?.loaded ? t("未响应") : t("已关闭")} />
              <Toggle label={names[k]} disabled={pending || !s} value={!!s?.loaded} change={() => setAsk(k)} />
            </div>
          );
        })}
      </article>
      {ask && (
        <Confirm
          text={
            names[ask] +
            " · " +
            (states[ask]?.loaded
              ? t("确认停止共享？使用中的连接可能中断。")
              : ask === "worker"
                ? t("允许通过 SSH 使用本机所有已启用的模型渠道，可能产生 API 费用。确认开启？")
                : t("开启独立代理并设置登录自启动。退出 ChatCode 后仍会运行。"))
          }
          accept={() => refresh(ask)}
          cancel={() => setAsk(undefined)}
        />
      )}
      {error && <p role="alert">{error}</p>}
      <p>{t("代理仅监听本机回环地址。请在使用端建立端口映射，并在对应设备卡片导出 Clash 配置。")}</p>
    </>
  );
}
type PhoneStatus = {
  candidate?: {value:string; key:string}; available: boolean; selected?: string; interfaces: string[]; running: boolean; devices: string[]; error?: string;
  hostId?: string; auto?: boolean; stats?: { latency?: number; up: number; down: number; online: string[] };
};
function PhoneGateway() {
  const { state: { sshHosts } } = useStore();
  const hosts = sshHosts.filter(h => h.id);
  const [status, setStatus] = useState<PhoneStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [choice, setChoice] = useState('');
  const [network, setNetwork] = useState('');
  const [auto, setAuto] = useState(true);
  const hostId = status?.hostId || choice || (hosts.length === 1 ? hosts[0].id : '');
  const host = hosts.find(h => h.id === hostId);
  const value = network || (status?.interfaces.length === 1 ? status.interfaces[0] : '');
  async function update(operation = 'status', target = '') {
    setBusy(true);
    try {
      setStatus(await action('phone_gateway', {operation, value:target, hostId, auto}));
      setConfirm(false); setError('');
    } catch (e) { setError(e instanceof Error ? e.message : '无法读取或更新手机网关'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void update(); }, []);
  useEffect(() => {
    if (!status?.selected || busy || error) return;
    const timer = setTimeout(() => void update(), status.running ? 4000 : 1800);
    return () => clearTimeout(timer);
  }, [status, busy, error]);
  if (!status?.available) return error ? <p role="alert">{error}</p> : null;
  const stats = status.stats;
  return <div className="dev-card">
    <div className="dev-line">
      <div><b>手机网络网关</b><small>{status.selected ? `${host?.label || host?.host || '设备已移除'} · ${status.selected} · ${status.running ? 'SSH 已连接' : status.error ? '已断开' : '连接中'}${status.auto ? ' · 随应用启动' : ''}` : '默认关闭 · 仅在可信局域网使用'}</small></div>
      <button disabled={busy} onClick={() => update()}>刷新</button>
      {status.selected && <>
        <button disabled={busy} onClick={() => update('reconnect')}>重新连接</button>
        <button disabled={busy} onClick={() => update('disable')}>关闭网关</button>
      </>}
    </div>
    {!status.selected && <>
      <p>使用已验证的 SSH 密钥连接，无需代理密码或端口映射。本机需 Python 3.11+，远端需 Python 3.9+。</p>
      {!hosts.length && <p>请先在「连接设备」中添加并验证 SSH 设备。</p>}
      <div className="dev-line">
        <label>网络出口 <select value={hostId} onChange={e => { setChoice(e.target.value); setConfirm(false); }}>
          <option value="">请选择 SSH 设备</option>
          {hosts.map(h => <option key={h.id} value={h.id}>{h.label ? `${h.label} · ` : ''}{h.host}</option>)}
        </select></label>
        <label>本机网络 <select value={value} onChange={e => { setNetwork(e.target.value); setConfirm(false); }}>
          <option value="">{status.interfaces.length ? '请选择私网接口' : '无可用私网接口'}</option>
          {status.interfaces.map(ip => <option key={ip}>{ip}</option>)}
        </select></label>
      </div>
      <div className="dev-line">
        <div><label><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} /> 随 ChatCode 启动自动连接</label></div>
        <button className="primary" disabled={busy || !host || !status.interfaces.includes(value)} onClick={() => setConfirm(true)}>开启手机网关</button>
      </div>
      {confirm && host && <div className="dev-confirm"><span>在 {host.host} 通过 SSH 临时运行转发程序，并在 {value} 监听 TCP 18443。已授权手机也能使用此出口。请勿在公共网络开启。</span>
        <button onClick={() => setConfirm(false)}>取消</button><button disabled={busy} className="primary" onClick={() => update('enable', value)}>确认开启</button></div>}
    </>}
    {status.running && <div className="dev-line"><div>在 TT Center → 网络加速 · VPN 请求配对，核对两端校验码。
      {stats && <small>{stats.latency != null && `SSH 往返 ${stats.latency} ms · `}活跃手机 {stats.online.length} 台 · 本次连接上传 {(stats.up/1048576).toFixed(2)} MB · 下载 {(stats.down/1048576).toFixed(2)} MB</small>}
    </div></div>}
    {(error || status.error) && <p role="alert">{error || status.error}</p>}
    {status.candidate && <div className="dev-line"><div>当前网络 {status.candidate.value} · 允许后将自动恢复共享。仅信任私人网络，关闭网关可清除信任列表。</div>
      <button disabled={busy} onClick={() => update('trust', status.candidate!.key)}>信任当前网络并连接</button></div>}
    {status.devices.map(id => <div key={id} className="dev-line"><div>已授权手机 · {id}{stats?.online.includes(id) ? ' · 活跃' : ''}</div><button disabled={busy} onClick={() => update('revoke', id)}>撤销授权</button></div>)}
  </div>;
}

export function Devices({ edit }: { edit: Edit }) {
  const { t } = useTranslation(),
    { state } = useStore();
  const [sharing, setSharing] = useState(false);
  const [id, setId] = useState<string>();
  return (
    <section className="settings-section devices">
      <div className="dev-tools">
        <div className="dev-tabs">
          {[t("连接设备"), t("本机共享")].map((name, i) => (
            <button aria-pressed={sharing === !!i} key={i} onClick={() => {
              if (i) setId(undefined);
              setSharing(!!i);
            }}>
              {name}
            </button>
          ))}
        </div>
        {!sharing && (
          <button className="primary" onClick={() => edit({ host: "" })}>
            <Plus size={15} />
            {t("添加设备")}
          </button>
        )}
      </div>
      {sharing ? (
        <><Sharing /><PhoneGateway /></>
      ) : (
        <>
          {!state.sshHosts.length && <p>{t("添加 SSH 设备后，可使用远程模型处理本机项目。")}</p>}
          {state.sshHosts.map((h) => (
            <Device
              key={JSON.stringify({ ...h, showModels: undefined })}
              host={h}
              edit={edit}
              open={id !== undefined && h.id === id}
              toggle={() => setId(current => current === h.id ? undefined : h.id)}
            />
          ))}
        </>
      )}
    </section>
  );
}
