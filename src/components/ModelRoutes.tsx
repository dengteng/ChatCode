import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronRight, Search, SlidersHorizontal } from "lucide-react";
import { modelProvider, modelRow, providerBrand, type ModelInfo } from "../types";
import { remoteCall } from "../lib/remote";
import { useStore } from "../store";
import { ModelLogo } from "./Avatar";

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
  current?: ModelInfo;
  choose: (model: string) => void;
  manage: () => void;
  close: () => void;
};
export const ModelRoutes = forwardRef<RouteKeys, Props>(function ModelRoutes(
  { models, current, choose, manage, close },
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
  const hostKey = JSON.stringify(visible);
  useEffect(() => {
    let disposed = false;
    setError("");
    setLoading(false);
    const missing = visible.filter(
      (h) => !models.some((m) => m.provider === "worker:" + h.id && m.supportedEffortLevels),
    );
    if (!missing.length) return;
    setLoading(true);
    Promise.all(
      missing.map(async (h) => {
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
  const rows = useMemo(() => {
    const available = models.filter(
      (m) => !m.value.startsWith("worker:") || visible.some((h) => m.provider === "worker:" + h.id),
    );
    return groupRoutes(available, filter, expanded);
  }, [models, hostKey, filter, expanded]);
  const [cursor, setCursor] = useState(() =>
    Math.max(
      0,
      rows.findIndex((r) => !r.children && r.model === current),
    ),
  );
  const selected = useRef<HTMLButtonElement>(null);
  const idx = Math.min(cursor, rows.length - 1);
  useEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, [idx, expanded]);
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
        <p>{t("消息、附件、项目记忆和命令输出将发送到远端。命令在本机逐条审批，可访问项目以外的文件。")}</p>
        <div className="route-head">
          <button onClick={() => setPending(undefined)}>{t("取消")}</button>
          <button onClick={() => choose(pending.value)}>{t("使用远程模型")}</button>
        </div>
      </div>
    );
  return (
    <>
      <div className="route-head">
        <label className="ch-search">
          <Search size={14} />
          <input
            placeholder={t("搜索模型或渠道")}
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
      {visible.length > 0 && (
        <div className="project-route">
          <small>{loading ? t("正在连接…") : t("远程模型 · 本机执行，逐条审批")}</small>
        </div>
      )}
      {error && (
        <div className="project-route-error" role="alert">
          {error}
        </div>
      )}
      <div className="palette-scroll">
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
        {!rows.length && (
          <div className="palette-item muted">{filter ? t("没有匹配的模型") : t("暂无可用模型")}</div>
        )}
      </div>
      {rows.some((r) => r.child) && <div className="palette-hint">{t("输入 / 输出单价，每百万 tokens")}</div>}
    </>
  );
});
