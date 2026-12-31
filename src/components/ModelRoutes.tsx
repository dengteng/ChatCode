import { forwardRef, type ReactNode, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronRight, Search, SlidersHorizontal } from "lucide-react";
import { modelProvider, modelRow, providerBrand, type ModelInfo } from "../types";
import { remoteCall } from "../lib/remote";
import { useStore } from "../store";
import { ModelLogo, modelBrandId } from "./Avatar";

export function capacityLabel(n?: number) {
  if (!n) return "—";
  return n >= 1000000 ? +(n / 1000000).toFixed(3) + "M" : n >= 1000 ? +(n / 1000).toFixed(1) + "K" : String(n);
}
export function priceLabel(price?: ModelInfo["price"]) {
  return price ? (price.currency || "¥") + price.in + " / " + price.out : "—";
}

type Item = { model: ModelInfo; children?: ModelInfo[]; child?: boolean };
export const channelName = (m: ModelInfo) => {
  const provider = modelProvider(m);
  return (
    m.channelLabel ||
    (provider === "codex" ? "ChatGPT" : provider === "claude" ? "Claude Code" : providerBrand(provider))
  );
};
const modelId = (m: ModelInfo) => m.resolvedModel || m.model || m.value;
// 官方短 ID 和千帆的版本 ID 只在菜单里归组，实际调用仍用各自的 value。
const modelFamilies = new Map([
  ["deepseek-flash", "DeepSeek V4.1 Flash"],
  ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash"],
  ["deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash"],
  ["deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash"],
  ["deepseek-v4-pro", "DeepSeek V4 Pro"],
  ["deepseek-v4-pro-0813", "DeepSeek V4 Pro"],
]);
const key = (m: ModelInfo) =>
  m.value.startsWith("worker:") ? m.value : (modelFamilies.get(modelId(m).toLowerCase()) ?? modelId(m));

const channelId = (m?: ModelInfo) => m?.channelLabel || m?.value.startsWith("worker:") ? modelProvider(m) : "local";

// 与 sidecar/providers.mjs 的 PROVIDERS 顺序一致。跨渠道只比较模型，不改路由值。
const brands = ["claude", "deepseek", "kimi", "glm", "qwen", "minimax", "grok", "openai", "gemini", "codex"];
function sortByLocal(list: ModelInfo[], local: ModelInfo[]) {
  const normalize = (m: ModelInfo) => (modelFamilies.get(modelId(m).toLowerCase()) || modelId(m))
    .toLowerCase().replace(/[-_ .]/g, "");
  const rank = new Map<string, number>();
  const stride = local.length + 1;
  local.forEach((m, i) => {
    const brand = brands.indexOf(modelProvider(m));
    const id = normalize(m);
    if (brand >= 0 && !rank.has(id)) rank.set(id, brand * stride + i);
  });
  const score = (m: ModelInfo) => {
    const brand = brands.indexOf(modelBrandId(modelId(m)) ?? "");
    return rank.get(normalize(m)) ?? (brand < 0 ? brands.length : brand) * stride + local.length;
  };
  return list.map(model => ({ model, rank: score(model) })).sort((a, b) => a.rank - b.rank).map(row => row.model);
}

// 只按模型 ID 和已知别名归组。用户可编辑显示名。
export function groupRoutes(models: ModelInfo[], filter: string, expanded: string) {
  const groups = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const id = key(m);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(m);
  }
  const result: Item[] = [];
  const query = filter.toLowerCase().trim();
  for (const [id, items] of groups) {
    if (
      query &&
      !items.some((m) => [id, modelId(m), m.displayName, channelName(m)].join(" ").toLowerCase().includes(query))
    )
      continue;
    if (items.length === 1) result.push({ model: items[0] });
    else {
      result.push({ model: items[0], children: items });
      if (id === expanded) result.push(...items.map((model) => ({ model, child: true })));
    }
  }
  return result;
}
export type RouteKeys = { handle: (key: string) => boolean };
type Props = {
  models: ModelInfo[];
  sessionTabs?: boolean;
  children?: ReactNode;
  current?: ModelInfo;
  choose: (model: string) => void;
  manage: () => void;
  close: () => void;
};
export const ModelRoutes = forwardRef<RouteKeys, Props>(function ModelRoutes(
  { models, current, choose, manage, close, sessionTabs, children },
  ref,
) {
  const { t } = useTranslation();
  const { state, listSshHosts } = useStore();
  const [pending, setPending] = useState<ModelInfo>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    listSshHosts();
  }, []);
  const visible = state.sshHosts.filter((h) => h.id && h.showModels);
  const tabs = new Map([["local", t("本机")]]);
  for (const m of models) {
    if (m.channelLabel && !m.value.startsWith("worker:")) tabs.set(channelId(m), m.channelLabel);
  }
  for (const h of visible) tabs.set("worker:" + h.id, t("远程 · {{host}}", { host: h.label || h.host }));
  const [chosen, setChosen] = useState<string>();
  const requested = chosen ?? channelId(current);
  const active = tabs.has(requested) ? requested : "local";
  const hosts = sessionTabs ? visible.filter(h => active === "worker:" + h.id) : visible;
  const remotePrefix = hosts.length ? "远程 · " + (hosts[0].label || hosts[0].host) + " · " : "";
  const hostKey = JSON.stringify(hosts);
  useEffect(() => {
    let disposed = false;
    setError("");
    setLoading(false);
    if (!hosts.length) return;
    setLoading(true);
    Promise.all(
      hosts.map(async (h) => {
        try {
          await remoteCall({ type: "project_models", hostId: h.id });
          return "";
        } catch (e) {
          return (h.label || h.host) + " · " + String(e);
        }
      }),
    ).then((errors) => {
      if (!disposed) {
        setLoading(false);
        setError(errors.filter(Boolean).join(" · "));
      }
    });
    return () => {
      disposed = true;
    };
  }, [hostKey]);
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState(current ? key(current) : "");
  const rows = useMemo<Item[]>(() => {
    if (sessionTabs) {
      const matches = models.filter(m => channelId(m) === active);
      const ordered = active === "local" ? matches : sortByLocal(matches, models.filter(m => channelId(m) === "local"));
      const query = filter.trim().toLowerCase();
      return ordered.filter(m => !query || [modelId(m), m.displayName, channelName(m), modelFamilies.get(modelId(m).toLowerCase())]
        .join(" ").toLowerCase().includes(query)).map(model => ({ model }));
    }
    const available = models.filter(
      (m) => !m.value.startsWith("worker:") || visible.some((h) => m.provider === "worker:" + h.id),
    );
    return groupRoutes(available, filter, expanded);
  }, [models, hostKey, filter, expanded, active, sessionTabs]);
  const [cursor, setCursor] = useState(() =>
    Math.max(
      0,
      rows.findIndex((r) => !r.children && r.model === current),
    ),
  );
  const search = useRef<HTMLInputElement>(null);
  const activeTab = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  const selected = useRef<HTMLButtonElement>(null);
  const idx = Math.min(cursor, rows.length - 1);
  useEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, [idx, expanded, active, filter]);
  function activate(item: Item, i: number) {
    if (item.model.value.startsWith("worker:") && current?.value !== item.model.value) {
      setPending(item.model);
      return;
    }
    if (!item.children) return choose(item.model.value);
    const id = key(item.model);
    setExpanded(id === expanded ? "" : id);
    setCursor(rows.slice(0, i).filter((r) => !r.child).length);
  }
  function handle(k: string) {
    if (pending) {
      if (k === "Escape") setPending(undefined);
      return true;
    }
    if (k === "Escape") {
      close();
      return true;
    }
    if (k === "Enter") {
      if (rows[idx]) activate(rows[idx], idx);
      return true;
    }
    if (k !== "ArrowDown" && k !== "ArrowUp") return false;
    if (rows.length) setCursor((idx + rows.length + (k === "ArrowDown" ? 1 : -1)) % rows.length);
    return true;
  }
  useImperativeHandle(ref, () => ({ handle }));
  if (pending)
    return (
      <div className="project-confirm">
        <strong>
          {pending.displayName} · {channelName(pending)}
        </strong>
        <p>{t("消息、附件、项目记忆和命令输出将发送到远端。默认「本次会话全部放行」，命令会在本机自动执行，可读写项目以外的文件。仅在信任该设备时使用，可随时更改审批规则。")}</p>
        <div className="route-head">
          <button onClick={() => setPending(undefined)}>{t("取消")}</button>
          <button onClick={() => choose(pending.value)}>{t("使用远程模型")}</button>
        </div>
      </div>
    );
  return (
    <>
      {sessionTabs && tabs.size > 1 && (
        <div className="route-tabs" role="tablist" aria-label={t("模型渠道")}>
          {[...tabs].map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={active === id}
              tabIndex={active === id ? 0 : -1}
              ref={id === active ? activeTab : undefined}
              onMouseDown={e => e.preventDefault()}
              onClick={() => {
                if (id === active) return;
                setChosen(id);
                setFilter("");
                setCursor(0);
              }}
              onKeyDown={e => {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                  e.preventDefault();
                  const el = e.currentTarget;
                  const next = e.key === "ArrowRight" ? el.nextElementSibling ?? el.parentElement!.firstElementChild
                    : el.previousElementSibling ?? el.parentElement!.lastElementChild;
                  (next as HTMLButtonElement).focus();
                  (next as HTMLButtonElement).click();
                } else if (e.key === "Escape") close();
                else if (e.key === "ArrowDown") { e.preventDefault(); search.current?.focus(); }
              }}>{label}</button>
          ))}
        </div>
      )}
      {children}
      <div className="route-head">
        <label className="ch-search">
          <Search size={14} />
          <input
            ref={search}
            placeholder={sessionTabs ? t("搜索模型") : t("搜索模型或渠道")}
            type="search"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setCursor(0);
            }}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && handle(e.key)) e.preventDefault();
            }}
          />
        </label>
        <button onClick={manage}>
          <SlidersHorizontal size={14} />
          {t("管理渠道")}
        </button>
      </div>
      {hosts.length > 0 && (
        <div className="project-route">
          <small>{loading ? t("正在连接…") : t("远程模型 · 本机执行，默认本次会话全部放行")}</small>
        </div>
      )}
      {hosts.length > 0 && error && (
        <div className="project-route-error" role="alert">
          {error}
        </div>
      )}
      <div className="palette-scroll" key={active}>
        {rows.map((r, i) => {
          const m = r.model,
            row = modelRow(models, m);
          const open = r.children && expanded === key(m);
          const family = modelFamilies.get(modelId(m).toLowerCase());
          const routeName = r.child && family ? `${channelName(m)} · ${modelId(m)}` : channelName(m);
          return (
            <button
              key={(r.children ? "group:" : "route:") + m.value}
              ref={idx === i ? selected : undefined}
              className={
                "palette-item model-item route-item" + (idx === i ? " sel" : "") + (r.child ? " child" : "")
              }
              title={r.child ? routeName : r.children ? (family ?? row.name) : m.description || m.model}
              aria-expanded={r.children ? open : undefined}
              onMouseEnter={() => setCursor(i)}
              onMouseDown={(e) => {
                if (e.button === 0) {
                  e.preventDefault();
                  // 远程确认会卸载当前按钮，冒泡到 document 时 contains(target) 已为假。
                  e.stopPropagation();
                  activate(r, i);
                }
              }}
              onClick={(e) => {
                if (e.detail === 0) activate(r, i);
              }}
            >
              {r.child ? (
                <>
                  <span className="route-name">{routeName}</span>
                  <small>{capacityLabel(m.contextWindow)}</small>
                  <small title={t("输入 / 输出单价，每百万 tokens")}>
                    {["claude", "codex"].includes(modelProvider(m)) ? t("订阅") : priceLabel(m.price)}
                  </small>
                </>
              ) : (
                <>
                  <ModelLogo provider={m.channelLabel ? m.model || m.value : modelProvider(m)} />
                  <b className="model-name">{(r.children && family) || row.name}</b>
                  {row.note && <span className="muted">({row.note})</span>}
                  <small className="route-label">
                    {r.children
                      ? t("{{n}} 个渠道", { n: new Set(r.children.map(modelProvider)).size })
                      : sessionTabs && m.channelLabel
                        ? remotePrefix && m.channelLabel.startsWith(remotePrefix) ? m.channelLabel.slice(remotePrefix.length) : ""
                        : channelName(m)}
                  </small>
                </>
              )}
              {r.children ? (
                open ? (
                  <ChevronDown size={14} />
                ) : (
                  <ChevronRight size={14} />
                )
              ) : m.value === current?.value ? (
                <Check aria-label={t(" · 当前")} size={14} />
              ) : (
                <span className="route-check" />
              )}
            </button>
          );
        })}
        {!rows.length && !(hosts.length && (loading || error)) && (
          <div className="palette-item muted">{filter ? t("没有匹配的模型") : t("暂无可用模型")}</div>
        )}
      </div>
      {rows.some((r) => r.child) && <div className="palette-hint">{t("输入 / 输出单价，每百万 tokens")}</div>}
    </>
  );
});
