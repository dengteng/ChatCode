// 渠道只在本机创建。远程模型清单不能提供端点、路由前缀或认证信息。
import { randomUUID } from "node:crypto";
import { PROVIDERS, isChannel, resolvedProvider, mergeModels, capModelFamilies, channelModelVision } from "./providers.mjs";

const types = ["qianfan", "bailian", "custom"];
const validModel = (id) => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,199}$/.test(id);

function endpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {}
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new Error("请填写 HTTPS 接口地址，本机可用 HTTP");
  return url.href.replace(/\/+$/, "");
}

// 调整端点后必须重新输入密钥，禁止把已存凭据转交给另一个服务。
function connection(s, draft) {
  const old = resolveExisting(s, draft.id);
  if (old && !old.baseUrl) throw new Error("订阅账号请通过客户端登录");
  const builtin = old && !isChannel(draft.id);
  const baseUrl = endpoint(builtin ? old.baseUrl : draft.baseUrl);
  const transport = builtin ? old.transport : draft.transport;
  if (!["openai", "anthropic"].includes(transport)) throw new Error("请选择兼容协议");
  const apiKey = draft.apiKey?.trim() || (old && endpoint(old.baseUrl) === baseUrl && s.providerKeys?.[draft.id]);
  if (!apiKey || /[\s\x00-\x1f]/.test(apiKey)) throw new Error("请重新输入 API Key");
  return { baseUrl, transport, apiKey };
}

function resolveExisting(s, id) {
  if (!id) return null;
  const p = (Object.hasOwn(PROVIDERS, id) || isChannel(id)) && resolvedProvider(id, s, { keepHidden: true });
  if (!p) throw new Error("渠道已移除，请重新加载");
  return p;
}

function cleanModel(m) {
  if (!validModel(m.model)) throw new Error("模型 ID 无效");
  const row = {
    model: m.model,
    displayName:
      String(m.displayName || m.model)
        .trim()
        .slice(0, 120) || m.model,
    vision: m.vision === true,
    ...(m.visionOverride === false && m.vision === false ? { visionOverride: false } : {}),
  };
  if (m.contextWindow != null) {
    if (!Number.isSafeInteger(m.contextWindow) || m.contextWindow < 1) throw new Error("上下文窗口无效");
    row.contextWindow = m.contextWindow;
  }
  if (m.price) {
    const { in: input, out, currency } = m.price;
    if (![input, out].every((x) => Number.isFinite(x) && x >= 0)) throw new Error("请填写输入和输出单价");
    row.price = { in: input, out, currency: currency === "$" ? "$" : "¥" };
  }
  return row;
}

export function listChannels(s, claude = []) {
  const list = Object.keys(PROVIDERS).map((id) => {
    const p = resolvedProvider(id, s);
    const pref = s.channelPrefs?.[id];
    const sub = id === "claude" || id === "codex";
    const rows = id === "claude" ? claude : capModelFamilies(p.models);
    return {
      id,
      label: id === "codex" ? "ChatGPT" : id === "claude" ? "Claude Code" : p.label,
      kind: sub ? "subscription" : "direct",
      configured: sub || !!s.providerKeys?.[id],
      active: pref?.active !== false,
      transport: p.transport,
      baseUrl: p.baseUrl,
      models: rows.map((m) => ({
        ...m,
        model: m.model || m.value,
        vision: m.vision ?? p.vision,
        selected: !pref?.hidden?.includes(m.value),
      })),
    };
  });
  for (const id of Object.keys(s.channels || {})) {
    if (!isChannel(id)) continue;
    const p = s.channels[id];
    const { kind, label, active, transport, baseUrl, models } = p;
    list.push({ id, kind, label, active, transport, baseUrl, models: models.map((m) => ({ ...m, vision: channelModelVision(m, s) })), configured: !!s.providerKeys?.[id] });
  }
  return list;
}

// 同步读改写，RPC 不返回密钥。内置厂商只记录用户取消的项，保留原清单自动更新。
export function changeChannel(s, action, draft) {
  const id = draft.id || "ch-" + randomUUID();
  const old = resolveExisting(s, draft.id);
  const dynamic = isChannel(id);
  const sub = id === "claude" || id === "codex";
  s.providerKeys ??= {};
  s.channels ??= {};
  s.channelPrefs ??= {};
  if (action === "remove") {
    if (!old || sub) throw new Error("此渠道不能移除");
    delete s.channels[id];
    delete s.providerKeys[id];
    delete s.channelPrefs[id];
    if (s.providerEndpoint) delete s.providerEndpoint[id];
    return id;
  }
  if (action !== "save" || !Array.isArray(draft.models) || draft.models.length > 2000) throw new Error("渠道配置无效");
  const active = draft.active !== false;
  if (active && !draft.models.some((m) => m.selected)) throw new Error("请至少选择一个模型");
  if (dynamic) {
    const label = draft.label?.trim();
    if (
      !label ||
      label.length > 48 ||
      !types.includes(draft.kind) ||
      ["claude code", "chatgpt", "openai"].includes(label.toLowerCase()) ||
      [...Object.values(PROVIDERS), ...Object.values(s.channels)].some((c) => c.id !== id && c.label.toLowerCase() === label.toLowerCase())
    )
      throw new Error("请填写不同的渠道名称");
    const { apiKey, ...config } = connection(s, draft);
    const models = draft.models.map((m) => ({ ...cleanModel(m), selected: !!m.selected }));
    if (new Set(models.map((m) => m.model)).size !== models.length) throw new Error("模型 ID 重复");
    s.channels[id] = { id, kind: draft.kind, label, active, ...config, models };
    s.providerKeys[id] = apiKey;
  } else {
    if (!sub) {
      if (!s.providerKeys[id] && !draft.apiKey?.trim()) throw new Error("请重新输入 API Key");
      if (draft.apiKey?.trim()) {
        s.providerKeys[id] = connection(s, draft).apiKey;
        if (s.providerEndpoint) delete s.providerEndpoint[id];
      }
      const additions = draft.models.filter((m) => !m.value).map((m) => ({ ...cleanModel(m), hidden: false }));
      if (additions.length) {
        s.providerConfig ??= {};
        const config = (s.providerConfig[id] ??= {});
        config.models = mergeModels(config.models, additions);
      }
    }
    s.channelPrefs[id] = {
      active,
      hidden: draft.models.filter((m) => !m.selected).map((m) => m.value || id + "/" + m.model),
    };
  }
  return id;
}

function modelsUrl(base, transport) {
  if (transport === "openai") return base + "/models";
  if (base === "https://qianfan.baidubce.com/anthropic") return "https://qianfan.baidubce.com/v2/models";
  if (base.endsWith("/apps/anthropic")) return base.slice(0, -"/apps/anthropic".length) + "/compatible-mode/v1/models";
  return base + "/v1/models";
}

// 列表可读并不能证明模型可用。测试用一次短对话，响应内容和错误正文都不回传。
export async function probeChannel(s, draft, discover, request = fetch) {
  const { apiKey, baseUrl, transport } = connection(s, draft);
  const anthropic = transport === "anthropic";
  // 没勾选时只验证列表接口，不擅自挑选付费模型。
  const selected = draft.models?.find((m) => m.selected);
  discover = discover || !selected;
  const url = discover ? modelsUrl(baseUrl, transport) : baseUrl + (anthropic ? "/v1/messages" : "/chat/completions");
  const model = selected?.model;
  if (!discover && !validModel(model)) throw new Error("请先选择测试模型");
  const headers = { authorization: "Bearer " + apiKey, "content-type": "application/json" };
  if (anthropic && url.startsWith(baseUrl + "/"))
    Object.assign(headers, { "x-api-key": apiKey, "anthropic-version": "2023-06-01" });
  let response;
  try {
    response = await request(url, {
      method: discover ? "GET" : "POST",
      redirect: "error",
      headers,
      signal: AbortSignal.timeout(20000),
      body: discover
        ? undefined
        : JSON.stringify({
            model,
            messages: [{ role: "user", content: "Reply OK" }],
            ...(draft.id === "openai" ? { max_completion_tokens: 16 } : { max_tokens: 16 }),
            stream: false,
          }),
    });
  } catch {
    throw new Error("连接失败，请检查地址或网络");
  }
  if (!response.ok)
    throw new Error(
      "HTTP " + response.status + (discover ? " · 无法读取列表，可手动添加模型" : " · 请检查密钥、模型和额度"),
    );
  const data = await response.json().catch(() => null);
  if (!discover) {
    if (data?.error || !(anthropic ? Array.isArray(data?.content) : data?.choices?.[0]?.message))
      throw new Error("接口没有返回有效的对话结果");
    return { tested: model };
  }
  const rows = data?.data ?? data?.models;
  const models = new Map();
  for (const m of Array.isArray(rows) ? rows : []) {
    const id = typeof m === "string" ? m : (m?.id ?? m?.model);
    if (!validModel(id) || id.includes(apiKey) || models.size >= 2000) continue;
    const size = m.context_length ?? m.context_window;
    models.set(id, {
      model: id,
      displayName: id,
      selected: false,
      vision: channelModelVision({ model: id }, s),
      ...(Number.isSafeInteger(size) && size > 0 ? { contextWindow: size } : {}),
    });
  }
  if (!models.size) throw new Error("未获取到模型，可手动添加模型 ID");
  return { models: [...models.values()] };
}
