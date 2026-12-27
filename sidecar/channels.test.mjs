import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { changeChannel, listChannels, probeChannel } from "./channels.mjs";
import { envForModel, extraModels, modelArg, providerOf, resolvedProvider, routeAvailable } from "./providers.mjs";
import { priceTable } from "./spend.mjs";
import { startProxy } from "./openai-proxy.mjs";

const model = "deepseek-v4-pro";
const sample = {
  label: "测试",
  kind: "custom",
  apiKey: "dummy-token",
  transport: "openai",
  baseUrl: "https://example.test/v1/",
  models: [
    { model, selected: true, price: { in: 3, out: 6 } },
    { model: "org/name", selected: false },
  ],
};

test("同一模型的直连、聚合渠道分别解析凭据、价格、子任务和模型 ID", () => {
  const s = { providerKeys: { deepseek: "original" } };
  const a = changeChannel(s, "save", sample);
  const b = changeChannel(s, "save", {
    ...sample,
    label: "第二个",
    apiKey: "another",
    transport: "anthropic",
    baseUrl: "https://example.test/anthropic",
    models: [
      { model, selected: true, price: { in: 10, out: 20 } },
      { model: "org/name", selected: true },
    ],
  });
  const rows = extraModels(s);
  assert.ok(rows.some((m) => m.provider === "deepseek"));
  assert.deepEqual(
    rows.filter((m) => m.channelLabel && m.model === model).map((m) => m.provider),
    [a, b],
  );
  assert.equal(priceTable(s, a).get(model).in, 3);
  assert.equal(priceTable(s, b).get(model).in, 10);
  assert.equal(envForModel(a + "/" + model, s).ANTHROPIC_AUTH_TOKEN, sample.apiKey);
  assert.equal(envForModel(b + "/" + model, s).ANTHROPIC_AUTH_TOKEN, "another");
  assert.equal(envForModel(b + "/org/name", s).ANTHROPIC_DEFAULT_HAIKU_MODEL, "org/name");
  assert.equal(modelArg(b + "/org/name"), "org/name");
  assert.equal(routeAvailable(a + "/org/name", s), false);
  assert.doesNotMatch(JSON.stringify(listChannels(s)), /dummy-token|original|another/);
  const saved = listChannels(s).find((c) => c.id === a);
  changeChannel(s, "save", { ...saved, active: false });
  assert.equal(routeAvailable(a + "/" + model, s), false);
  assert.ok(!extraModels(s).some((m) => m.provider === a));
  changeChannel(s, "save", saved);
  assert.equal(s.providerKeys[a], sample.apiKey);
  changeChannel(s, "remove", saved);
  assert.equal(providerOf(a + "/" + model), a);
  assert.throws(() => envForModel(a + "/" + model, s), /不可用/);
  assert.ok(!s.providerKeys[a] && !s.channels[a]);
  assert.equal(s.providerKeys.deepseek, "original");
  assert.ok(routeAvailable(b + "/" + model, s));
});

test("内置渠道保留原配置与账号，取消勾选和停用生效", () => {
  const s = { providerKeys: { deepseek: "original" } };
  const c = listChannels(s).find((c) => c.id === "deepseek");
  const value = c.models[0].value;
  c.models[0].selected = false;
  c.models.push({ model: "user-id", selected: true });
  changeChannel(s, "save", c);
  assert.ok(!routeAvailable(value, s) && routeAvailable("deepseek/user-id", s));
  assert.ok(resolvedProvider("deepseek", s).models.some((m) => m.value === "deepseek/user-id"));
  changeChannel(s, "save", { ...c, active: false });
  assert.ok(!routeAvailable("deepseek/user-id", s));
  assert.equal(s.providerKeys.deepseek, "original");
  assert.throws(() => changeChannel(s, "remove", { id: "codex" }));
  changeChannel(s, "save", { id: "claude", active: false, models: [] });
  assert.equal(routeAvailable(undefined, s), false);
});

test("不能将已有密钥发送到新地址或由列表覆盖端点", async () => {
  const s = {};
  const id = changeChannel(s, "save", sample);
  const saved = listChannels(s).find((c) => c.id === id);
  for (const baseUrl of [
    "https://other.test",
    "http://other.test",
    "https://name:pass@example.test",
    "https://example.test/?token=x",
  ]) {
    const draft = { ...saved, baseUrl };
    assert.throws(() => changeChannel(s, "save", draft));
    await assert.rejects(
      probeChannel(s, draft, true, () => assert.fail()),
      /密钥|API Key|HTTPS/,
    );
  }
  const r = await probeChannel(s, saved, true, async (url, opt) => {
    assert.equal(url, "https://example.test/v1/models");
    assert.equal(opt.redirect, "error");
    return Response.json({
      data: [
        { id: "org/foo", context_length: 128000, baseUrl: "https://other.test", apiKey: "other" },
        { id: "bad name" },
        { id: sample.apiKey },
        { id: "foo" },
        { id: "foo" },
      ],
    });
  });
  assert.deepEqual(
    r.models.map((m) => m.model),
    ["org/foo", "foo"],
  );
  assert.equal(r.models[0].contextWindow, 128000);
  assert.ok(r.models.every((m) => !m.selected && !m.baseUrl && !m.apiKey));
  await assert.rejects(
    probeChannel(s, saved, false, async () => new Response(sample.apiKey, { status: 401 })),
    (e) => e.message.includes("401") && !e.message.includes(sample.apiKey),
  );
  await assert.rejects(
    probeChannel(s, saved, false, async () => Response.json({ error: sample.apiKey })),
    /有效/,
  );
});

test("千帆、百炼分别探测模型列表和实际对话", async () => {
  for (const [baseUrl, models] of [
    ["https://qianfan.baidubce.com/anthropic", "https://qianfan.baidubce.com/v2/models"],
    ["https://dashscope.aliyuncs.com/apps/anthropic", "https://dashscope.aliyuncs.com/compatible-mode/v1/models"],
  ]) {
    const draft = { ...sample, transport: "anthropic", baseUrl };
    const seen = [];
    const request = async (url, options) => {
      seen.push([url, options]);
      return Response.json(options.body ? { content: [{ type: "text", text: "ok" }] } : { data: [model] });
    };
    await probeChannel({}, draft, true, request);
    assert.equal((await probeChannel({}, draft, false, request)).tested, model);
    assert.deepEqual(
      seen.map((x) => x[0]),
      [models, baseUrl + "/v1/messages"],
    );
    assert.equal(seen[0][1].headers.authorization, "Bearer " + sample.apiKey);
    assert.equal(seen[1][1].headers["x-api-key"], sample.apiKey);
    assert.equal(JSON.parse(seen[1][1].body).model, model);
  }
});

test("OpenAI 兼容渠道通过本地转译代理到达选定上游", async (t) => {
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push([req.url, req.headers.authorization, JSON.parse(raw).model]);
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
  });
  upstream.listen(0, "127.0.0.1");
  t.after(() => upstream.close());
  await once(upstream, "listening");
  const s = {};
  const draft = { ...sample, baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1" };
  const id = changeChannel(s, "save", draft);
  await probeChannel(s, draft, false);
  const { server } = startProxy({ port: 0, getUpstream: (key) => resolvedProvider(key, s) });
  t.after(() => server.close());
  await once(server, "listening");
  const env = envForModel(id + "/" + model, s);
  const url = new URL(env.ANTHROPIC_BASE_URL + "/v1/messages");
  url.port = String(server.address().port);
  const response = await fetch(url, {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_AUTH_TOKEN },
    body: JSON.stringify({ model: env.ANTHROPIC_MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 16 }),
  });
  assert.equal((await response.json()).content[0].text, "ok");
  assert.deepEqual(calls, Array(2).fill(["/v1/chat/completions", "Bearer " + sample.apiKey, model]));
});

test("未选模型时测试连接只读模型列表，不自动选中或发起对话", async () => {
  for (const models of [[], [{ model, selected: false }]]) {
    const result = await probeChannel({}, { ...sample, models }, false, async (url, opt) => {
      assert.equal(url, "https://example.test/v1/models");
      assert.equal(opt.method, "GET");
      assert.equal(opt.body, undefined);
      return Response.json({ data: [model] });
    });
    assert.equal(result.tested, undefined);
    assert.equal(result.models[0].selected, false);
  }
});

test("渠道继承原模型图片能力，保留显式关闭", async () => {
  const models = [
    { model: "deepseek-v4.1-flash-1214", selected: true, vision: false },
    { model: "qwen4-max", selected: true },
    { model: "glm-5.4", selected: true, vision: false, visionOverride: false },
    { model: "claude-opus-4-8", selected: true },
    { model: "gemini-2.5-flash", selected: true },
    { model: "gpt-6.3-astra", selected: true },
    { model: "catalog-vision", selected: true },
    { model: "deepseek-v4-pro", selected: true },
    { model: "unknown-model", selected: true },
  ];
  const s = { modelCatalog: { qwen: [{ model: "catalog-vision", vision: true }] } };
  const draft = { ...sample, models };
  const id = changeChannel(s, "save", draft);
  assert.deepEqual(resolvedProvider(id, s).models.map(m => m.vision),
    [true, true, false, true, true, true, true, false, false]);
  const discovered = await probeChannel(s, draft, true, async () =>
    Response.json({ data: ["qwen4-max", "deepseek-v4.1-flash-1017", "unknown-model"] }));
  assert.deepEqual(discovered.models.map(m => m.vision), [true, true, false]);
});
