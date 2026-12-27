import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  Braces,
  Cable,
  Check,
  Cloud,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
  Image,
  Pencil,
  ChevronRight,
} from "lucide-react";
import { remoteCall } from "../lib/remote";
import { useStore } from "../store";
import { ModelLogo } from "./Avatar";
import { modelName, type ModelInfo } from "../types";
import { capacityLabel, priceLabel } from "./ModelRoutes";
import "./channels.css";

type Row = Partial<ModelInfo> & { model: string; selected: boolean; visionOverride?: false };
type Channel = {
  id?: string;
  label: string;
  kind: "direct" | "subscription" | "qianfan" | "bailian" | "custom";
  active: boolean;
  configured: boolean;
  transport: "openai" | "anthropic";
  baseUrl: string;
  apiKey?: string;
  models: Row[];
};
type Guard = (go: () => void) => void;
const call = (action: string, draft?: Channel) =>
  remoteCall<{ id: string; channels: Channel[]; models: Row[]; tested: string }>({ type: "channel_action", action, draft });
const platform = (c: Channel) => c.kind !== "direct" && c.kind !== "subscription";
const templates: Channel[] = [
  { kind: "qianfan", label: "百度千帆", baseUrl: "https://qianfan.baidubce.com/anthropic", transport: "anthropic" },
  { kind: "bailian", label: "阿里百炼", baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic", transport: "anthropic" },
  { kind: "custom", label: "自定义渠道", baseUrl: "", transport: "openai" },
].map((c) => ({ ...c, models: [], active: true, configured: false }) as Channel);

function Icon({ c }: { c: Channel }) {
  return c.kind === "qianfan" ? (
    <Layers size={18} />
  ) : c.kind === "bailian" ? (
    <Cloud size={18} />
  ) : c.kind === "custom" ? (
    <Braces size={18} />
  ) : (
    <ModelLogo provider={c.id || c.label} />
  );
}

export function Channels({ guard, account }: { guard: MutableRefObject<Guard>; account: () => void }) {
  const { t } = useTranslation();
  const { state, requestAuthStatus } = useStore();
  const [list, setList] = useState<Channel[]>([]);
  const [draft, setDraft] = useState<Channel>();
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [only, setOnly] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Row>();
  const [confirm, setConfirm] = useState<{ message: string; action: () => void }>();
  const selectAll = useRef<HTMLInputElement>(null);
  const saved = list.find((c) => c.id === draft?.id);
  const dirty = !!draft && (!draft.configured || (draft !== saved && JSON.stringify(draft) !== JSON.stringify(saved)));
  const leave: Guard = (go) => {
    if (busy === "save" || busy === "remove") return;
    if (dirty) setConfirm({ message: t("放弃未保存的修改？"), action: go });
    else go();
  };
  useEffect(() => {
    guard.current = leave;
    return () => {
      guard.current = (go) => go();
    };
  });
  function select(c: Channel | undefined) {
    setDraft(c);
    setSearch("");
    setOnly(false);
    setEditing(undefined);
    setAdding(false);
    setNotice("");
    setError("");
  }
  async function load(id?: string, action = "list") {
    const { channels } = await call(action);
    setList(channels);
    select(
      channels.find((c) => c.configured && c.id === id) ||
        channels.find((c) => c.configured && platform(c)) ||
        channels.find((c) => c.kind === "direct" && c.configured) ||
        channels[0],
    );
  }
  async function run(action: string) {
    setBusy(action);
    setNotice("");
    setError("");
    try {
      if (action === "list" || action === "refresh") {
        await load(draft?.id, action);
        return;
      }
      if (!draft) return;
      const r = await call(action, draft);
      if (action === "test" && r.tested) setNotice(t("连接成功") + " · " + r.tested);
      else if (action === "discover" || action === "test") {
        const known = new Set(draft.models.map((m) => m.model));
        const added = r.models.filter((x) => !known.has(x.model));
        if (added.length) setDraft({ ...draft, models: [...draft.models, ...added] });
        setOnly(false);
        setSearch("");
        setNotice(action === "test"
          ? t("列表连接成功，返回 {{n}} 个模型。勾选后可测试对话。", { n: r.models.length })
          : t("新增 {{n}} 个模型", { n: added.length }));
      } else {
        requestAuthStatus();
        await load(r.id);
        setNotice(action === "remove" ? t("已移除") : t("已保存"));
      }
    } catch (e) {
      setError(t((e as Error).message));
    } finally {
      setBusy("");
    }
  }
  useEffect(() => {
    void run("list");
  }, []);
  const c = draft;
  const rows = c?.models || [];
  const visible = rows.filter(
    (m) => (!only || m.selected) && [m.model, m.displayName].join(" ").toLowerCase().includes(search.toLowerCase().trim()),
  );
  const count = rows.filter((m) => m.selected).length;
  const all = !!visible.length && visible.every((m) => m.selected);
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = !all && visible.some((m) => m.selected);
  }, [all, visible]);
  const groups = [
    { name: t("订阅账号"), items: list.filter((c) => c.kind === "subscription") },
    { name: t("官方直连"), items: list.filter((c) => c.kind === "direct" && c.configured) },
    { name: t("聚合平台"), items: list.filter((c) => c.kind === "qianfan" || c.kind === "bailian") },
    { name: t("自定义"), items: list.filter((c) => c.kind === "custom") },
  ];
  function create(template: Channel) {
    let label = template.kind === "custom" ? t("自定义渠道") : template.label;
    for (let i = 2; list.some((c) => c.label === label && c.configured); i++)
      label = (template.kind === "custom" ? t("自定义渠道") : template.label) + " " + i;
    select({ ...template, label });
  }
  function patch(changes: Partial<Channel>) {
    if (c) setDraft({ ...c, ...changes });
    setError("");
    setNotice("");
  }
  const sub = c?.kind === "subscription";
  const ready =
    c && (sub || !!(c.baseUrl.trim() && (c.apiKey?.trim() || (saved?.configured && saved.baseUrl === c.baseUrl))));
  const login = c?.id === "codex" ? state.auth?.codex : state.auth?.claude;
  return (
    <div className="channels">
      <aside>
        <button
          className="ch-add"
          disabled={!!busy}
          onClick={() =>
            leave(() => {
              select(saved?.configured ? saved : list[0]);
              setAdding(true);
            })
          }
        >
          <Plus size={15} />
          {t("添加渠道")}
        </button>
        {groups.map(
          (g) =>
            !!g.items.length && (
              <section key={g.name}>
                <h4>{g.name}</h4>
                {g.items.map((ch) => (
                  <button
                    key={ch.id}
                    className={ch.id === c?.id ? "chosen" : ""}
                    disabled={!!busy}
                    onClick={() => {
                      if (ch.id !== c?.id) leave(() => select(ch));
                    }}
                  >
                    <Icon c={ch} />
                    <span title={ch.label}>{ch.label}</span>
                    <small>{ch.active ? ch.models.filter((m) => m.selected).length : t("停用")}</small>
                  </button>
                ))}
              </section>
            ),
        )}
      </aside>
      {!c ? (
        <div className="ch-empty">
          {error || t("加载中…")}
          {error && <button onClick={() => run("list")}>{t("重试")}</button>}
        </div>
      ) : (
        <fieldset disabled={!!busy} className="ch-detail">
          <div className="ch-line ch-title">
            <Icon c={c} />
            {platform(c) ? (
              <input
                aria-label={t("渠道名称")}
                placeholder={t("渠道名称")}
                maxLength={48}
                value={c.label}
                onChange={(e) => patch({ label: e.target.value })}
              />
            ) : (
              <b>{c.label}</b>
            )}
            <label className="ch-state">
              {c.active ? t("已启用") : t("已停用")}
              <input
                type="checkbox"
                role="switch"
                checked={c.active}
                onChange={(e) => patch({ active: e.target.checked })}
              />
            </label>
          </div>
          {sub ? (
            <div className="ch-line">
              <span className="muted">{login?.loggedIn ? t("已登录") : t("未登录")}</span>
              <button onClick={() => leave(account)}>
                {t("管理账号")}
                <ChevronRight size={13} />
              </button>
            </div>
          ) : (
            <>
              {platform(c) ? (
                <div className="ch-line">
                  <select
                    aria-label={t("兼容协议")}
                    value={c.transport}
                    onChange={(e) => {
                      const transport = e.target.value as Channel["transport"];
                      const preset = templates.find((x) => x.kind === c.kind)!;
                      const alternate =
                        c.kind === "qianfan"
                          ? "https://qianfan.baidubce.com/v2"
                          : "https://dashscope.aliyuncs.com/compatible-mode/v1";
                      const baseUrl =
                        c.kind !== "custom" && [preset.baseUrl, alternate].includes(c.baseUrl)
                          ? transport === "openai"
                            ? alternate
                            : preset.baseUrl
                          : c.baseUrl;
                      patch({ transport, baseUrl });
                    }}
                  >
                    <option value="anthropic">Anthropic</option>
                    <option value="openai">OpenAI</option>
                  </select>
                  <input
                    value={c.baseUrl}
                    placeholder={t("接口地址")}
                    aria-label={t("接口地址")}
                    spellCheck={false}
                    onChange={(e) => patch({ baseUrl: e.target.value })}
                  />
                </div>
              ) : (
                <small className="muted">{c.baseUrl}</small>
              )}
              <div className="ch-line">
                <input
                  type="password"
                  autoComplete="new-password"
                  value={c.apiKey || ""}
                  aria-label="API Key"
                  placeholder={saved?.configured && saved.baseUrl === c.baseUrl ? t("API Key 已配置，留空保留") : "API Key"}
                  onChange={(e) => patch({ apiKey: e.target.value })}
                />
                <button
                  disabled={!ready}
                  title={count ? t("用首个已选模型发送一条短请求，可能产生费用") : t("读取模型列表，不发送对话")}
                  onClick={() => run("test")}
                >
                  <Cable size={14} />
                  {t("测试连接")}
                </button>
              </div>
            </>
          )}
          <div className="ch-line ch-tools">
            <b>{t("可用模型")}</b>
            <small>
              {count} / {rows.length}
            </small>
            {!sub && (
              <button onClick={() => setEditing({ model: "", selected: true })}>
                <Plus size={14} />
                {t("手动添加")}
              </button>
            )}
            <button
              title={t("刷新模型列表")}
              disabled={!ready}
              onClick={() => {
                if (platform(c)) void run("discover");
                else leave(() => void run("refresh"));
              }}
            >
              <RefreshCw size={14} />
            </button>
          </div>
          <div className="ch-line">
            <label className="ch-search">
              <Search size={15} />
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t("搜索模型")} />
            </label>
            <button aria-pressed={only} onClick={() => setOnly(!only)}>
              {only && <Check size={13} />}
              {t("只看已选")}
            </button>
          </div>
          <div className="ch-table">
            <label className="ch-grid ch-head">
              <input
                type="checkbox"
                aria-label={t("全选当前列表")}
                ref={selectAll}
                checked={all}
                disabled={!visible.length}
                onChange={() => {
                  const targets = new Set(visible);
                  patch({ models: rows.map((m) => (targets.has(m) ? { ...m, selected: !all } : m)) });
                }}
              />
              <span>{t("模型")}</span>
              <span>{t("上下文")}</span>
              <span>{sub ? t("计费") : t("输入 / 输出")}</span>
            </label>
            {visible.map((m) => (
              <div className="ch-grid" key={m.model}>
                <input
                  id={"ch-" + m.model}
                  aria-label={m.model}
                  type="checkbox"
                  checked={m.selected}
                  onChange={() => patch({ models: rows.map((x) => (x === m ? { ...m, selected: !m.selected } : x)) })}
                />
                <label htmlFor={"ch-" + m.model} title={m.model}>
                  <ModelLogo provider={m.model} />
                  <span>{sub ? modelName(rows as ModelInfo[], m as ModelInfo) : m.displayName || m.model}</span>
                  {m.vision && <Image size={13} />}
                </label>
                <span>{capacityLabel(m.contextWindow)}</span>
                <span>{sub ? t("订阅") : priceLabel(m.price)}</span>
                {platform(c) && (
                  <button title={t("编辑模型")} onClick={() => setEditing(m)}>
                    <Pencil size={13} />
                  </button>
                )}
              </div>
            ))}
            {!visible.length && (
              <div className="ch-empty">
                {rows.length ? t("没有匹配的模型") : sub ? t("未获取到模型") : t("刷新列表或手动添加模型 ID")}
              </div>
            )}
          </div>
          {!sub && <small className="muted ch-unit">{t("单价按每百万 tokens 计算")}</small>}
          <div className="ch-line ch-foot">
            {c.configured && !sub && (
              <button
                title={t("移除渠道")}
                onClick={() =>
                  setConfirm({ message: t("移除渠道和密钥？相关会话需要重新选模。"), action: () => run("remove") })
                }
              >
                <Trash2 size={15} />
              </button>
            )}
            <small role="status" className={error ? "ch-error" : "muted"}>
              {busy ? t("处理中…") : error || notice || (dirty ? t("有未保存的修改") : "")}
            </small>
            {dirty && <button onClick={() => select(saved?.configured ? saved : list[0])}>{t("取消")}</button>}
            <button
              className="primary"
              disabled={!dirty || !ready || !c.label.trim() || (c.active && !count)}
              onClick={() => run("save")}
            >
              {c.configured ? t("保存修改") : t("添加渠道")}
            </button>
          </div>
        </fieldset>
      )}
      {adding && (
        <Overlay close={() => setAdding(false)} title={t("添加渠道")}>
          {[
            { name: t("聚合平台"), items: templates.slice(0, 2) },
            { name: t("官方直连"), items: list.filter((c) => !c.configured) },
            { name: t("自定义"), items: templates.slice(2) },
          ].map(
            (g) =>
              !!g.items.length && (
                <section key={g.name}>
                  <h4>{g.name}</h4>
                  <div className="ch-options">
                    {g.items.map((item) => (
                      <button key={item.id || item.kind} onClick={() => create(item)}>
                        <Icon c={item} />
                        {item.kind === "custom" ? t("自定义渠道") : item.label}
                      </button>
                    ))}
                  </div>
                </section>
              ),
          )}
        </Overlay>
      )}
      {editing && (
        <ModelForm
          row={editing}
          rows={rows}
          close={() => setEditing(undefined)}
          apply={(row) => {
            patch({ models: row ? [row, ...rows.filter((m) => m !== editing)] : rows.filter((m) => m !== editing) });
            setSearch("");
            setOnly(false);
            setEditing(undefined);
          }}
        />
      )}
      {confirm && (
        <Overlay close={() => setConfirm(undefined)} title={confirm.message}>
          <div className="ch-line ch-foot">
            <button onClick={() => setConfirm(undefined)}>{t("取消")}</button>
            <button
              className="primary"
              onClick={() => {
                setConfirm(undefined);
                confirm.action();
              }}
            >
              {t("确认")}
            </button>
          </div>
        </Overlay>
      )}
    </div>
  );
}

function Overlay({ title, close, children }: { title: string; close: () => void; children: React.ReactNode }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={close}>
      <div className="ch-line">
        <b>{title}</b>
        <button aria-label={t("关闭")} onClick={close}>
          <X size={16} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

function ModelForm({
  row,
  rows,
  apply,
  close,
}: {
  row: Row;
  rows: Row[];
  apply: (v: Row | null) => void;
  close: () => void;
}) {
  const { t } = useTranslation();
  const [id, setId] = useState(row.model);
  const [visionEdited, setVisionEdited] = useState(false);
  const [input, setInput] = useState(String(row.price?.in ?? ""));
  const [output, setOutput] = useState(String(row.price?.out ?? ""));
  const valid = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,199}$/.test(id.trim());
  const duplicate = rows.some((m) => m !== row && m.model === id.trim());
  return (
    <Overlay title={row.model ? t("编辑模型") : t("手动添加")} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const name = String(f.get("name")).trim();
          const price =
            input !== "" && output !== ""
              ? { in: Number(input), out: Number(output), currency: String(f.get("currency")) }
              : undefined;
          apply({
            model: id.trim(),
            displayName: name || id.trim(),
            selected: row.selected,
            vision: f.has("vision"),
            visionOverride: visionEdited ? (f.has("vision") ? undefined : false) : row.visionOverride,
            contextWindow: Number(f.get("window")) || undefined,
            price,
          });
        }}
      >
        <label>
          {t("模型 ID")}
          <input required maxLength={200} value={id} onChange={(e) => setId(e.target.value)} />
        </label>
        {id.trim() && !valid && <small className="ch-error">{t("模型 ID 无效")}</small>}
        {duplicate && <small className="ch-error">{t("模型 ID 重复")}</small>}
        <label>
          {t("显示名称")}
          <input name="name" defaultValue={row.displayName} placeholder={id} />
        </label>
        <label>
          {t("上下文窗口")}
          <input name="window" type="number" min={1} defaultValue={row.contextWindow} placeholder="tokens" />
        </label>
        <label>
          <input type="checkbox" name="vision" defaultChecked={row.vision} onChange={() => setVisionEdited(true)} />
          {t("支持图片")}
        </label>
        <small>{t("单价按每百万 tokens 计算")}</small>
        <div className="ch-line">
          <select name="currency" defaultValue={row.price?.currency}>
            <option>¥</option>
            <option>$</option>
          </select>
          <input
            name="input"
            type="number"
            step="any"
            min={0}
            value={input}
            required={!!output}
            onChange={(e) => setInput(e.target.value)}
            placeholder={t("输入单价")}
          />
          <input
            name="output"
            type="number"
            step="any"
            min={0}
            value={output}
            required={!!input}
            onChange={(e) => setOutput(e.target.value)}
            placeholder={t("输出单价")}
          />
        </div>
        <div className="ch-line ch-foot">
          {row.model && (
            <button type="button" onClick={() => apply(null)}>
              {t("移除模型")}
            </button>
          )}
          <button className="primary" disabled={!valid || duplicate}>
            {t("确认")}
          </button>
        </div>
      </form>
    </Overlay>
  );
}
