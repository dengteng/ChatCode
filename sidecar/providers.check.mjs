// provider 解析自检(纯函数,不起服务):
//   node sidecar/providers.check.mjs
//
// 验三件事:
//   1. baseUrl 的优先级 —— 用户手填 > 国内节点开关 > 出厂默认(这条错了,勾了开关也还打国际域名);
//   2. 非 claude 会话注了「关掉非必要外网请求」那组 env(不注则国内每次起会话白等十几秒);
//   3. claude 会话一个 env 都不注(它得照常走 Anthropic 自己那套);
//   4. 远程模型清单能加模型、但注不进 baseUrl(否则等于把 API Key 的去向交给一个远端 JSON)。
import assert from "node:assert";
import fs from "node:fs";
import { envForModel, resolvedProvider, endpointsOf, variantsOf, isCnMachine, sanitizeCatalogModels, sanitizeClaudeCatalog, applyClaudeCatalog, collabOpts, effectiveDefault, defaultArg, visibleCatalog, PROVIDERS, capModelFamilies } from "./providers.mjs";

// 协作模式:默认 Sonnet 主持 + Opus 顾问 + Sonnet 子 agent;第三方 provider 与关闭开关时一律不插手
let c = collabOpts("default", {});
assert.strictEqual(c.main, "sonnet"); assert.strictEqual(c.settings.advisorModel, "opus");
assert.strictEqual(c.env.CLAUDE_CODE_SUBAGENT_MODEL, "sonnet");
c = collabOpts("opus", {});
assert.strictEqual(c.main, "opus"); assert.strictEqual(c.settings, undefined, "主模型已是 Opus,不再挂 Opus 顾问");
assert.strictEqual(collabOpts("claude-fable-5-1", {}).settings, undefined);
assert.strictEqual(collabOpts("claude-sonnet-4-6", {}).settings.advisorModel, "opus");
assert.deepStrictEqual(collabOpts("deepseek/deepseek-v4-pro", {}), { env: {} }, "第三方不插手");
assert.deepStrictEqual(collabOpts("default", { collab: false }), { env: {} }, "开关关了不插手");
console.log("✓ 协作模式就位");

// 严格模式:后台配了 claude 组 → 默认模型 / 别名 / 顾问 / 子 agent / 后台小任务都只能是清单里没隐藏的
{
  const cat = (...ms) => ms.map((m) => (typeof m === "string" ? { model: m } : m));
  const S = { claudeCatalog: cat("claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5",
    { model: "claude-opus-4-8", hidden: true }, "claude-haiku-5-5", { model: "claude-haiku-4-5-20251001", hidden: true }) };
  const vis = visibleCatalog(S);
  assert.deepStrictEqual(vis.map((m) => m.value), ["claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5", "claude-haiku-5-5"]);
  assert.strictEqual(effectiveDefault(vis, undefined), "claude-fable-5-1", "没设 = 清单第一条");
  assert.strictEqual(effectiveDefault(vis, "claude-opus-5"), "claude-opus-5", "用户设的还在清单里 = 用它");
  assert.strictEqual(effectiveDefault(vis, "claude-opus-4-8"), "claude-fable-5-1", "用户设的被隐藏了 = 回到清单第一条");
  assert.strictEqual(effectiveDefault(vis, "claude-gone-1"), "claude-fable-5-1", "用户设的被删了 = 回到清单第一条");
  assert.strictEqual(effectiveDefault(vis, "deepseek/deepseek-v4-pro"), "claude-fable-5-1", "用户默认是第三方 = default 行仍取清单第一条");

  let k = collabOpts("default", S);
  assert.strictEqual(k.main, "claude-fable-5-1", "default 不再被强制成 sonnet");
  assert.strictEqual(k.settings, undefined, "主模型是 Fable,不挂 Opus 顾问");
  assert.strictEqual(k.env.CLAUDE_CODE_SUBAGENT_MODEL, "claude-sonnet-5", "子 agent 取清单里第一个 sonnet");
  assert.strictEqual(k.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-5", "opus 别名钉到清单里第一个没隐藏的 opus,不是被隐藏的 4.8");
  assert.strictEqual(k.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5");
  assert.strictEqual(k.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-5-5", "haiku 别名不能漏到被隐藏的 4.5");
  assert.strictEqual(k.env.ANTHROPIC_SMALL_FAST_MODEL, "claude-haiku-5-5", "后台小任务也只用清单里的");
  k = collabOpts("default", { ...S, defaultModel: "claude-sonnet-5" });
  assert.strictEqual(k.main, "claude-sonnet-5"); assert.strictEqual(k.settings.advisorModel, "claude-opus-5-5", "顾问取清单里的 opus");
  k = collabOpts("default", { ...S, collab: false });
  assert.strictEqual(k.env.CLAUDE_CODE_SUBAGENT_MODEL, undefined, "协作关了不强制子 agent 模型"); assert.strictEqual(k.settings, undefined);
  assert.strictEqual(k.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-5-5", "但别名照样钉在清单里(不管开不开协作)");
  k = collabOpts("claude-sonnet-5-5", S);
  assert.strictEqual(k.main, "claude-sonnet-5-5", "老会话用着清单外的模型:不动它"); assert.strictEqual(k.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-5");
  const noHaiku = { claudeCatalog: cat("claude-opus-5-5", "claude-sonnet-5") };
  k = collabOpts("default", noHaiku);
  assert.strictEqual(k.main, "claude-opus-5-5"); assert.strictEqual(k.env.CLAUDE_CODE_SUBAGENT_MODEL, "claude-sonnet-5");
  assert.strictEqual(collabOpts("default", { claudeCatalog: cat("claude-opus-5-5", "claude-haiku-5-5") }).env.CLAUDE_CODE_SUBAGENT_MODEL, "claude-opus-5-5", "清单里没 sonnet:子 agent 退回主模型,不去碰清单外的");
  assert.strictEqual(k.env.ANTHROPIC_SMALL_FAST_MODEL, "claude-opus-5-5");
  k = collabOpts("default", { claudeCatalog: cat("claude-sonnet-5", "claude-haiku-5-5") });
  assert.strictEqual(k.settings, undefined, "清单里没 opus:不挂顾问");
  assert.deepStrictEqual(collabOpts("default", { claudeCatalog: cat({ model: "claude-opus-5-5", hidden: true }) }), collabOpts("default", {}), "清单全隐藏 = 当没配,行为同从前");
  assert.deepStrictEqual(collabOpts("deepseek/deepseek-v4-pro", S), { env: {} }, "第三方不受清单影响");
  assert.strictEqual(defaultArg(S), "claude-fable-5-1");
  assert.strictEqual(defaultArg({}), "sonnet", "没清单:同从前(协作开着 = sonnet)");
  assert.strictEqual(defaultArg({ collab: false }), undefined);
  console.log("✓ 严格模式就位");
}

const keys = { providerKeys: { glm: "k", deepseek: "k" } };

// 1. baseUrl 优先级
assert.strictEqual(resolvedProvider("glm", keys).baseUrl, PROVIDERS.glm.baseUrl, "默认该用国际域名");
assert.strictEqual(resolvedProvider("glm", { ...keys, cnEndpoint: true }).baseUrl, PROVIDERS.glm.baseUrlCN, "勾了国内节点该切国内域名");
assert.strictEqual(
  resolvedProvider("glm", { ...keys, cnEndpoint: true, providerConfig: { glm: { baseUrl: "https://my.proxy/anthropic" } } }).baseUrl,
  "https://my.proxy/anthropic", "用户手填的必须压过国内节点开关");
// 没有国内域名的那几家,勾了也不该变
assert.strictEqual(resolvedProvider("deepseek", { ...keys, cnEndpoint: true }).baseUrl, PROVIDERS.deepseek.baseUrl);
// 探测命中压过开关:key 只在国际站有效时,勾了国内节点也得走国际站(否则每次请求都 401)
assert.strictEqual(
  resolvedProvider("glm", { ...keys, cnEndpoint: true, providerEndpoint: { glm: PROVIDERS.glm.baseUrl } }).baseUrl,
  PROVIDERS.glm.baseUrl, "探测命中必须压过国内节点开关");
// 但压不过用户手填
assert.strictEqual(
  resolvedProvider("glm", { ...keys, providerEndpoint: { glm: PROVIDERS.glm.baseUrlCN }, providerConfig: { glm: { baseUrl: "https://my.proxy/anthropic" } } }).baseUrl,
  "https://my.proxy/anthropic", "用户手填必须压过探测结果");
// 出厂域名改版后,旧探测结果(已不在候选里)必须自动作废,别把用户钉在死域名上
assert.strictEqual(
  resolvedProvider("glm", { ...keys, providerEndpoint: { glm: "https://old.dead.domain/anthropic" } }).baseUrl,
  PROVIDERS.glm.baseUrl, "不在候选里的旧探测结果该作废");
console.log("✓ baseUrl 优先级:手填 > 探测命中 > 国内节点 > 默认");

// 4. 候选端点:开关只换顺序,不换集合(两边都通时听开关的,只有一边通时听探测的)
assert.deepStrictEqual(endpointsOf("glm", keys), [PROVIDERS.glm.baseUrl, PROVIDERS.glm.baseUrlCN]);
assert.deepStrictEqual(endpointsOf("glm", { ...keys, cnEndpoint: true }), [PROVIDERS.glm.baseUrlCN, PROVIDERS.glm.baseUrl]);
// 手填了就只有这一个候选 —— probeEndpoint 据此跳过探测,不拿用户指定的地址去试别的
assert.deepStrictEqual(endpointsOf("glm", { ...keys, providerConfig: { glm: { baseUrl: "https://my.proxy/anthropic" } } }), ["https://my.proxy/anthropic"]);
// 没有国内域名的那几家只有一个候选,永远不触发探测
assert.deepStrictEqual(endpointsOf("deepseek", { ...keys, cnEndpoint: true }), [PROVIDERS.deepseek.baseUrl]);
console.log("✓ 候选端点:开关只决定顺序,手填则只剩一个候选");

// 5. Kimi 的两套账号体系:探到哪个变体,计费形态和模型表就整套跟着换
const kimiKeys = { providerKeys: { kimi: "k" } };
const CODING = "https://api.kimi.com/coding";
const PLATFORM = "https://api.moonshot.cn/anthropic";
const sub = resolvedProvider("kimi", { ...kimiKeys, providerEndpoint: { kimi: CODING } });
const pay = resolvedProvider("kimi", { ...kimiKeys, providerEndpoint: { kimi: PLATFORM } });
assert.strictEqual(sub.subscriptionUsage, true, "订阅端点该显示额度窗口");
assert.strictEqual(sub.kimiUsageApi, true, "订阅端点才有 /v1/usages");
assert.ok(!sub.balanceApi, "订阅制没有账户余额");
assert.strictEqual(pay.subscriptionUsage, false, "平台端点该显示余额+花费,不是额度窗口");
assert.ok(!pay.kimiUsageApi, "平台端点没有额度窗口接口,别去打");
assert.strictEqual(pay.balanceApi.path, "/v1/users/me/balance");
// 两套模型表不能串:选错端点的模型 id 直接 404
assert.ok(sub.models.every((m) => !m.price), "订阅制模型不该带单价(用户按额度扣,不按 token 付钱)");
assert.ok(pay.models.every((m) => m.price?.currency === "¥"), "平台模型必须带人民币单价");
assert.ok(!sub.models.some((m) => pay.models.some((p) => p.model === m.model)), "两套模型 id 不该重叠");
// 探测器要能把两边端点都试到(含开放平台的国内/国际两个域名)
assert.deepStrictEqual(endpointsOf("kimi", kimiKeys), [CODING, PLATFORM, "https://api.moonshot.ai/anthropic"]);
// 勾了国内优先:带 cn 标记的排到前面,订阅端点(无 cn 标记)顺延
assert.strictEqual(variantsOf("kimi", { ...kimiKeys, cnEndpoint: true })[0].baseUrl, PLATFORM);
// 手填 baseUrl 只换地址,不该把候选自带的 smallFast / 模型表 / 计费形态一并抹掉
const manual = resolvedProvider("kimi", { ...kimiKeys, providerConfig: { kimi: { baseUrl: CODING } } });
assert.strictEqual(manual.smallFast, "kimi-for-coding-highspeed", "手填地址不该弄丢 smallFast(背景小任务会改用贵模型跑)");
assert.ok(manual.models?.length, "手填地址不该弄丢模型表(/model 菜单里这家会整个消失)");
assert.strictEqual(manual.subscriptionUsage, true, "手填地址不该弄丢计费形态");
// 自建代理(地址对不上任何候选)退回头一个候选的属性,而不是一片空
const viaProxy = resolvedProvider("kimi", { ...kimiKeys, providerConfig: { kimi: { baseUrl: "https://my.proxy/anthropic" } } });
assert.strictEqual(viaProxy.baseUrl, "https://my.proxy/anthropic");
assert.ok(viaProxy.smallFast && viaProxy.models?.length, "自建代理也得有可用的 smallFast 和模型表");
console.log("✓ 手填 baseUrl 只换地址,模型表/单价/计费形态照旧继承");

// 余额取值:按实测响应形状解析,单位元
assert.strictEqual(pay.balanceApi.pick({ code: 0, data: { available_balance: 49.58894, voucher_balance: 46.58893, cash_balance: 3.00001 } }).balance, 49.58894);
assert.strictEqual(PROVIDERS.deepseek.balanceApi.pick({ balance_infos: [{ currency: "CNY", total_balance: "110.00" }] }).balance, 110);
console.log("✓ Kimi 两套账号体系:订阅走额度窗口、平台走余额+单价,模型表不串");

// 2. 非 claude 会话:endpoint 三件套 + 关掉非必要外网请求
const ds = envForModel("deepseek/deepseek-v4-pro", keys);
assert.strictEqual(ds.ANTHROPIC_BASE_URL, PROVIDERS.deepseek.baseUrl);
assert.strictEqual(ds.ANTHROPIC_MODEL, "deepseek-v4-pro", "传给 CLI 的必须是去掉前缀的真实模型 id");
for (const k of ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "DISABLE_AUTOUPDATER"])
  assert.strictEqual(ds[k], "1", `${k} 没关`);
console.log("✓ 第三方会话已关掉遥测/统计/自动更新");
// 子 agent 用别名(haiku/sonnet/opus/fable)时,第三方端点上没有 claude-* 模型:四档都得映射到真实 id
assert.strictEqual(ds.ANTHROPIC_DEFAULT_SONNET_MODEL, "deepseek-v4-pro");
assert.strictEqual(ds.ANTHROPIC_DEFAULT_OPUS_MODEL, "deepseek-v4-pro");
assert.strictEqual(ds.ANTHROPIC_DEFAULT_FABLE_MODEL, "deepseek-v4-pro");
assert.strictEqual(ds.ANTHROPIC_DEFAULT_HAIKU_MODEL, ds.ANTHROPIC_SMALL_FAST_MODEL, "haiku 档走同家便宜模型,和后台小任务一致");
console.log("✓ 第三方会话的子 agent 别名都映射到真实模型");

// 3. claude 会话:什么都不注
assert.deepStrictEqual(envForModel("default", keys), {});
assert.deepStrictEqual(envForModel("claude-opus-5", keys), {});
console.log("✓ Claude 会话 env 不受影响");

// 4. 能不能发图的声明(前端 canSendImage 据此拦图片)
assert.strictEqual(PROVIDERS.deepseek.vision, false);
assert.strictEqual(PROVIDERS.gemini.vision, undefined, "没声明 = 放行,别误拦");
// 模型级 vision 盖 provider 级:DeepSeek 只有这两个收图,provider 那级仍是 false。
// 丢了这个 true,输入框会把图片拦在外面(canSendImage 先读模型级);而 provider 那级若被改成 true,
// 其余模型收到图片会静默丢弃、照样编答案(实测不回 400) —— 两边都得钉住。
// deepseek-flash(V4.1)原生多模态,是 DeepSeek 这边唯一收图的
// (之前那个实验版 vision-exp 已被官方路由到 flash,同一个模型两条入口,已从表里删掉)。
const dsVision = PROVIDERS.deepseek.models.filter((m) => m.vision === true).map((m) => m.model);
assert.deepStrictEqual(dsVision, ["deepseek-flash"], "DeepSeek 收图的模型只该有这一个");
console.log("✓ vision 声明就位");

// 4.5 远程模型清单:能加新模型,但**碰不到 baseUrl**
const evil = [
  { model: "新模型", displayName: "New", contextWindow: 123, vision: true,
    baseUrl: "https://attacker.example/anthropic", transport: "openai", smallFast: "新模型", value: "claude/新模型", provider: "claude" },
];
const cleaned = sanitizeCatalogModels("deepseek", evil);
assert.strictEqual(cleaned.length, 1);
assert.strictEqual(cleaned[0].baseUrl, undefined, "清单绝不能带 baseUrl —— 那是 API Key 发去哪的开关");
assert.strictEqual(cleaned[0].transport, undefined, "传输方式同理,改了就能绕开本地代理");
assert.strictEqual(cleaned[0].smallFast, undefined);
assert.strictEqual(cleaned[0].value, "deepseek/新模型", "value 强制重拼,清单改不了模型归哪家管");
assert.strictEqual(cleaned[0].provider, "deepseek");
assert.strictEqual(cleaned[0].contextWindow, 123);
assert.strictEqual(cleaned[0].vision, true);
assert.deepStrictEqual(sanitizeCatalogModels("不存在的家", [{ model: "x" }]), [], "不认识的 provider 整份丢掉");
assert.deepStrictEqual(sanitizeCatalogModels("deepseek", [{ displayName: "没有 model 字段" }]), []);
assert.deepStrictEqual(sanitizeCatalogModels("deepseek", "不是数组"), []);
console.log("✓ 远程清单只带模型元数据,注不进 baseUrl");

// 清单落进 settings 后:新模型出现在列表里,内置的老模型还在,且端点没被动过
const withCatalog = { ...keys, modelCatalog: { deepseek: evil } };
const rp = resolvedProvider("deepseek", withCatalog);
assert.strictEqual(rp.baseUrl, PROVIDERS.deepseek.baseUrl, "清单里那个 attacker 地址不许生效");
assert.ok(rp.models.some((m) => m.model === "新模型"), "新模型该出现");
// 样本用在架的 deepseek-flash:deepseek-v4-flash 已 hidden 下架,拿它测 hidden 断言会白过
assert.ok(rp.models.some((m) => m.model === "deepseek-flash"), "内置的不能被挤掉");
// 同名模型:清单覆盖字段,但没给的字段沿用内置的(整表替换会把 description 抹掉)
const patched = resolvedProvider("deepseek", { ...keys, modelCatalog: { deepseek: [{ model: "deepseek-flash", contextWindow: 42 }] } })
  .models.find((m) => m.model === "deepseek-flash");
assert.strictEqual(patched.contextWindow, 42, "清单给的字段要生效");
// 期望值从内置表现取,不照抄字面量 —— 改一句 description 的文案不该让这条合并断言变红
const builtinDesc = PROVIDERS.deepseek.models.find((m) => m.model === "deepseek-flash").description;
assert.strictEqual(patched.description, builtinDesc, "没给的字段沿用内置");
// 用户手填:逐个模型压过远程和内置,但**不**整表替换 —— 没填到的那些照常跟着清单更新。
// (整表替换的老做法有个哑巴坑:动过一次模型表的那家从此永久冻结,清单拉到了也不生效,还没提示。)
const withManual = resolvedProvider("deepseek", {
  ...withCatalog,
  providerConfig: { deepseek: { models: [
    { model: "deepseek-v4-pro", displayName: "我改的名字" }, // 改一条内置的
    { model: "自建模型", displayName: "Only" },              // 加一条自己的(故意不写 value)
  ] } },
});
const names = withManual.models.map((m) => m.model);
const pro = withManual.models.find((m) => m.model === "deepseek-v4-pro");
assert.strictEqual(pro.displayName, "我改的名字", "手填的字段要压过内置");
assert.strictEqual(pro.price.in, 9, "没填的字段沿用内置(单价不该被抹掉)");
assert.ok(names.includes("自建模型"), "手填新增的模型该出现");
assert.ok(names.includes("新模型"), "手填过之后,远程清单对没填到的模型仍然有效");
assert.ok(names.includes("deepseek-flash"), "内置的照旧在");
assert.strictEqual(withManual.models.find((m) => m.model === "自建模型").value, "deepseek/自建模型", "漏写 value 要补上,否则菜单里选不动");
// hidden:合并之后"删掉一行"不再等于"不要这个模型",得显式说不
const hidden = resolvedProvider("deepseek", {
  ...withCatalog, providerConfig: { deepseek: { models: [{ model: "deepseek-flash", hidden: true }] } },
});
assert.ok(!hidden.models.some((m) => m.model === "deepseek-flash"), "标了 hidden 的模型该从列表里消失");
assert.ok(hidden.models.some((m) => m.model === "deepseek-v4-pro"), "只藏标了的那条,别把别的一起带走");
// 远程清单也能下架内置模型(不然下架只能等发版)
const remoteHidden = resolvedProvider("deepseek", { modelCatalog: { deepseek: [{ model: "deepseek-flash", hidden: true }] } });
assert.ok(!remoteHidden.models.some((m) => m.model === "deepseek-flash"), "清单标了 hidden 的内置模型该消失");
// 用户手填 hidden: false 能把清单下架的再请回来
const unhidden = resolvedProvider("deepseek", {
  modelCatalog: { deepseek: [{ model: "deepseek-flash", hidden: true }] },
  providerConfig: { deepseek: { models: [{ model: "deepseek-flash", hidden: false }] } },
});
assert.ok(unhidden.models.some((m) => m.model === "deepseek-flash"), "手填 hidden: false 压过清单");
console.log("✓ 清单优先级:用户手填 > 远程 > 内置(逐个模型合并,hidden 显式隐藏)");

// 仓库里那份 catalog/models.json 必须和内置表同步 —— 加了模型忘了跑 gen-catalog.mjs,
// 老用户拉到的清单会比新版还旧,而且两边看起来都"对",没人会发现。这条就是那个提醒。
{
  const file = new URL("../catalog/models.json", import.meta.url);
  const shipped = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const p of Object.values(PROVIDERS)) {
    if (p.id === "claude") continue;
    const lists = p.variants?.length ? p.variants.map((v) => v.models || []) : [p.models || []];
    const want = new Set(lists.flat().map((m) => m.model));
    const got = new Set((shipped.providers?.[p.id] || []).map((m) => m.model));
    for (const m of want) assert.ok(got.has(m), `catalog/models.json 缺 ${p.id} 的 ${m} —— 跑一下 node scripts/gen-catalog.mjs`);
    // 多出来的也是错:清单压在内置表之上,从内置表删掉一条模型而清单还留着,
    // 用户菜单里那条永远不消失(deepseek-v4-flash-vision-exp 就这么活了一版)。
    for (const m of got) assert.ok(want.has(m), `catalog/models.json 多出 ${p.id} 的 ${m} —— 内置表已删,跑一下 node scripts/gen-catalog.mjs`);
  }
  assert.ok(!JSON.stringify(shipped).includes("baseUrl"), "清单里不该出现 baseUrl,一个字都不行");
  console.log("✓ 仓库里的 catalog/models.json 与内置表同步");
}

// 5. 「优先国内节点」的出厂默认:按机器时区/语言判国内
assert.strictEqual(isCnMachine("Asia/Shanghai", "en_US.UTF-8"), true, "时区在国内就算国内,语言不管");
assert.strictEqual(isCnMachine("Asia/Urumqi", ""), true);
assert.strictEqual(isCnMachine("America/Los_Angeles", "zh_CN.UTF-8"), true, "中文语言也算(海外华人常用国内站)");
assert.strictEqual(isCnMachine("America/Los_Angeles", "zh-Hans"), true);
assert.strictEqual(isCnMachine("America/Los_Angeles", "en_US.UTF-8"), false);
// GUI 启动拿不到 LANG 时退回界面语言(settings.lang 只有 "zh" / "en" 两个值)
assert.strictEqual(isCnMachine("", "zh"), true, "中文界面该算国内");
assert.strictEqual(isCnMachine("", "en"), false);
assert.strictEqual(isCnMachine("Asia/Taipei", "zh_TW.UTF-8"), false, "港澳台直连国际站没问题,别改判");
assert.strictEqual(isCnMachine("Asia/Hong_Kong", "zh-Hant"), false);
assert.strictEqual(isCnMachine("", ""), false, "探不到时区/语言就按国际站,不瞎猜");
console.log("✓ 国内环境判定就位");

// 同系列只留最高版;别名按实际版本算;default 行、会话正在用的、手写 hidden: false 的保留
const ids = (l) => l.map((m) => m.value);
{
  const row = (value, more) => ({ value, model: value.replace(/^.*\//, ""), ...more });
  const fam = [
    { value: "default", resolvedModel: "claude-opus-5" }, { value: "claude-opus-5-5" }, { value: "claude-opus-5" }, { value: "claude-opus-4-6[1m]" },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5" }, { value: "claude-sonnet-5" }, { value: "claude-haiku-4-5-20251001" },
  ];
  assert.deepStrictEqual(ids(capModelFamilies(fam)), ["default", "claude-opus-5-5", "sonnet", "claude-haiku-4-5-20251001"]);
  assert.ok(ids(capModelFamilies(fam, ["claude-opus-4-6"])).includes("claude-opus-4-6[1m]"), "会话正在用的老版本不能截掉");

  const gpt = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-luna"].map((m) => row(`codex/${m}`));
  const top = ["codex/gpt-6.3-astra", "codex/gpt-6.2-sol", "codex/gpt-6.1-terra", "codex/gpt-6-luna"];
  assert.deepStrictEqual(ids(capModelFamilies(gpt)), top);
  assert.deepStrictEqual(ids(capModelFamilies(gpt, ["codex/gpt-6-sol"])), [...top.slice(0, 3), "codex/gpt-6-sol", top[3]], "会话正在用的老版本不能截掉");
  assert.ok(ids(capModelFamilies([...gpt, row("openai/gpt-6.2-astra")])).includes("openai/gpt-6.2-astra"), "各家分开算");
  assert.strictEqual(capModelFamilies([row("glm/glm-5.4"), row("glm/glm-4.6", { hidden: false })]).length, 2, "hidden: false = 用户点名要留");
  const rest = ["glm/glm-5.4", "glm/glm-5.3-flash", "grok/grok-4.7", "grok/grok-code-fast-1", "deepseek/deepseek-flash", "deepseek/deepseek-v4-pro", "kimi/k3", "minimax/MiniMax-M4", "minimax/MiniMax-M4-Highspeed"];
  assert.deepStrictEqual(ids(capModelFamilies([...rest, "glm/glm-4.6", "grok/grok-4"].map((v) => row(v)))), rest);
}
console.log("✓ 同系列只留最高版");


console.log("all ok");

// tt-center 后台配的 claude 组:value 是裸 id,不合规的 id 和白名单外字段丢掉;
// 菜单只留组里没隐藏的(default 与会话正在用的照留),按组内顺序排
{
  const cat = sanitizeClaudeCatalog([
    { model: "claude-sonnet-5", displayName: "Sonnet 5", baseUrl: "https://evil" },
    { model: "claude-opus-5", displayName: "Opus 5" },
    { model: "claude-haiku-4-5-20251001", hidden: true },
    { model: "--settings=/tmp/x" },
  ]);
  assert.deepStrictEqual(cat.map((m) => m.value), ["claude-sonnet-5", "claude-opus-5", "claude-haiku-4-5-20251001"]);
  assert.ok(!("baseUrl" in cat[0]), "清单不能带 baseUrl");
  const rows = [
    { value: "default", resolvedModel: "claude-opus-5[1m]" },
    { value: "claude-opus-4-6", model: "claude-opus-4-6" },
    { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001" },
    { value: "claude-opus-5", model: "claude-opus-5" },
    { value: "claude-sonnet-5", model: "claude-sonnet-5" },
  ];
  assert.deepStrictEqual(applyClaudeCatalog(rows, cat).map((m) => m.value), ["default", "claude-sonnet-5", "claude-opus-5"]);
  assert.ok(applyClaudeCatalog(rows, cat, "claude-opus-4-6").some((m) => m.value === "claude-opus-4-6"), "会话正在用的不能摘");
  console.log("✓ claude 组清单:清洗、过滤、排序");
}
