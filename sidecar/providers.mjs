// LLM Provider 抽象。两种接入方式:
//   transport: "anthropic" —— provider 自带 Anthropic Messages 兼容端点(DeepSeek/Kimi/GLM/Qwen/MiniMax)。
//               直接给 Claude Code CLI 注入 ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL 即可。
//   transport: "openai"    —— provider 只有 OpenAI 兼容端点(Grok/OpenAI-Codex/Gemini)。
//               sidecar 起一个本地 Anthropic→OpenAI 转译代理(openai-proxy.mjs),
//               ANTHROPIC_BASE_URL 指向 http://127.0.0.1:<proxy>/<provider>,CLI 无感。
//
// 约定:非 claude 的模型 value 一律带 "<id>/" 前缀(如 "deepseek/deepseek-v4-pro"、"grok/grok-4")。
// 无前缀 / "default" = claude。一个字符串就能判出 provider + 真实模型 id。
//
// 注意:下面各家的 baseUrl / 模型 id 会随版本、区域、套餐漂移 —— 这里只给"出厂默认",
// 用户可在设置里覆盖(settings.providerConfig[id] = { baseUrl, apiKey 另存 providerKeys, models }),
// 所以默认值不必追最新,能连上即可。ponytail: 默认值会过时,升级路径 = 设置里改,不改代码。
//
// baseUrlCN: 该家在国内另有一套域名(国际站在国内要么慢要么连不上)。设置里勾「使用国内节点」后生效,
//            仍低于用户手填的 baseUrl 覆盖。没有 CN 域名的(DeepSeek/Kimi 本身就在国内)不写。
// vision:    该端点收不收 image 块。false 的会在输入框直接拦下图片并说明。
//            按各家「编程端点」的常见配置给保守默认;单个模型可在设置的模型表里加 "vision": true 覆盖。
//            这道前端拦截是**唯一**防线,别当成锦上添花:实测 DeepSeek 的 anthropic 兼容层收到不支持图片的
//            模型 + image 块时,不回 400,而是**静默丢掉图片照常作答**(deepseek-v4-flash 只多算 5 个壳子
//            token,答案是编的)。放行等于让用户拿到一本正经的错答案,连个报错都没有。
//            反过来,vision 模型认 Anthropic 原生块 {type:"image",source:{type:"base64",…}},
//            不用转 image_url —— vision-exp 同一句话带图多算 117 token 且答对了颜色(2026-08 实测)。
// subscriptionUsage: 这家是订阅制(有 5h/周额度窗口)还是按 token 计费。用量条据此二选一:
//            订阅制显示两个额度窗口,按量计费显示本会话累计花费/token(见 spend.mjs)。
// price:     每 100 万 token 的单价 { in, out, cacheRead, cacheWrite, currency }。in = 缓存未命中价,
//            cacheWrite 不填则按 in 算。只写有官方价格页可查的出厂价,查不到就不写 ——
//            没价只显示 token 数,绝不按猜的价格显示金额。用户可在设置的模型表里覆盖。
//            分时定价的家再挂一个 price.offPeak = { in, out, cacheRead, peakHours: [[9,12],[14,18]] }:
//            落在 peakHours 里按外层价,其余时段按 offPeak(见 spend.mjs 的 effPrice)。
//            按**长上下文**分档的家(xAI)挂 price.longContext = { over, in, out, cacheRead }:
//            单次请求的输入侧 token(in + 缓存读写)达到 over 就**整笔**换成这档,不是超出部分才换 ——
//            xAI 的价目表就是按整笔切的。不做这档的话 Grok 4.7 在 200k 以上会按半价报账,
//            而它有 500k 窗口,越界是常态不是边角料。
//            **peakHours 一律按北京时间(UTC+8)判**,不看用户本机时区 —— 官方是拿北京时间划的窗口,
//            按本机时区算等于给时差用户报错价(纽约的用户会在 21:00-24:00 被当成高峰)。
// DeepSeek 的高峰时段(北京时间),三个模型共用。半开区间 [起, 止)。
const DS_PEAK = [[9, 12], [14, 18]];

const CODEX_EFFORT = ["low", "medium", "high", "xhigh", "max"];

export const PROVIDERS = {
  claude: {
    id: "claude", label: "Claude", subscriptionUsage: true,
    transport: null, models: null, // 动态从 SDK supportedModels 取
  },

  // ---- Anthropic 原生兼容(直连)----
  deepseek: {
    id: "deepseek", label: "DeepSeek", transport: "anthropic", subscriptionUsage: false, vision: false,
    baseUrl: "https://api.deepseek.com/anthropic",
    smallFast: "deepseek-flash",
    // 有账户余额接口(Bearer = 同一把 key)。path 从 baseUrl 剥掉 /anthropic 后拼,各家形状不一样,
    // 所以取值交给 pick。官方只给余额不给消费明细 —— 今日/本月由本地账本算(spend.mjs 的 ledger)。
    balanceApi: { path: "/user/balance", pick: (j) => ({ balance: Number(j?.balance_infos?.[0]?.total_balance), currency: j?.balance_infos?.[0]?.currency }) },
    // 出厂价来自官方价格页 api-docs.deepseek.com/zh-cn/quick_start/pricing/(2026-09-10 重抄)。
    // 2026-08-17 起峰谷两套价:外层是高峰价,offPeak 是空闲价(五折)。原句「高峰时段为北京时间
    // 周一至周五 9:00 - 12:00、14:00 - 18:00(其余为优惠时段)」—— 一周里只有 35 小时是高峰,
    // 别只记高峰价,那会把大多数时段的花费翻倍报。各模型共用同一个高峰窗口。
    // 注意:peakHours 只表达"每天的哪几个小时",表达不了"周一至周五" —— 周末会被按高峰价报(偏高)。
    models: [
      // V4.1 Flash(2026-09-10 发布)。官方推荐名就叫 deepseek-flash,不带版本号,但菜单里它挨着旧名
      // "DeepSeek V4 Flash",光看名字新的反倒像旧的 —— displayName 里显式写上 V4.1。
      // 原生多模态,所以 vision: true(provider 那级是 false,不写会被输入框拦掉图片,见顶部 vision 说明)。
      { value: "deepseek/deepseek-flash", model: "deepseek-flash", displayName: "DeepSeek V4.1 Flash", description: "deepseek-flash · 快 · 看图", provider: "deepseek", contextWindow: 1_000_000, vision: true, price: { in: 2, out: 8, cacheRead: 0.04, currency: "¥", offPeak: { in: 1, out: 4, cacheRead: 0.02, peakHours: DS_PEAK } } },
      { value: "deepseek/deepseek-v4-pro",   model: "deepseek-v4-pro",   displayName: "DeepSeek V4 Pro",   description: "deepseek-v4-pro · 最强", provider: "deepseek", contextWindow: 1_000_000, price: { in: 9, out: 27, cacheRead: 0.3, currency: "¥", offPeak: { in: 4.5, out: 13.5, cacheRead: 0.15, peakHours: DS_PEAK } } },
      // 2026-10-05 下架:models.dev 已标 deprecated,旧名路由终止。加 hidden 摘出菜单,老会话仍可用。
      // V4.1 之前的旧名。官方曾把它**路由到 V4.1 Flash 并按 Flash 计价**,所以单价跟着改成 Flash 那档
      // —— 留着旧价会把老会话的花费按早已不存在的价目表报高一半。
      // 留在表里而不是删掉:已经选中它的会话删了就会在模型选择器里显示成空。
      // vision 保持 false:路由是临时的,不拿一个随时会变的行为去放行图片。
      // (同批的 deepseek-v4-flash-vision-exp 已从表里删掉 —— 实验版旧名,和上面 Flash 同一个模型。)
      { value: "deepseek/deepseek-v4-flash", model: "deepseek-v4-flash", displayName: "DeepSeek V4 Flash", description: "deepseek-v4-flash · 旧名,已路由到 Flash", provider: "deepseek", contextWindow: 1_000_000, hidden: true, price: { in: 2, out: 8, cacheRead: 0.04, currency: "¥", offPeak: { in: 1, out: 4, cacheRead: 0.02, peakHours: DS_PEAK } } },
    ],
  },
  kimi: {
    id: "kimi", label: "Kimi", transport: "anthropic", vision: false,
    // Kimi 有两套互不相通的账号体系,端点完全不同,同一把 key 只在其中一边有效(实测:打错那边一律 401)。
    // 用户不用自己说填的是哪种 —— 存 key 时逐个变体探一遍(见 server.mjs 的 probeEndpoint),
    // 探中哪个就按哪个的计费形态渲染用量条:订阅显示额度窗口,平台显示余额 + 本地账本。
    variants: [
      {
        // ① kimi.com/code 编程订阅。key 从 kimi.com/code/console 拿。有 5h/周额度窗口。
        baseUrl: "https://api.kimi.com/coding", subscriptionUsage: true, kimiUsageApi: true,
        smallFast: "kimi-for-coding-highspeed",
        // 订阅制按额度不按 token,不写 price —— 写了用量条会显示一个用户根本不会被扣的金额。
        models: [
          { value: "kimi/k3",                        model: "k3",                        displayName: "Kimi K3",             description: "k3 · 最强", provider: "kimi", contextWindow: 1_000_000 },
          { value: "kimi/kimi-for-coding",           model: "kimi-for-coding",           displayName: "Kimi K2.7",           description: "kimi-for-coding · 稳", provider: "kimi", contextWindow: 256_000 },
          { value: "kimi/kimi-for-coding-highspeed", model: "kimi-for-coding-highspeed", displayName: "Kimi K2.7 Highspeed", description: "kimi-for-coding-highspeed · 快", provider: "kimi", contextWindow: 256_000 },
        ],
      },
      // ② Kimi 开放平台(原 Moonshot),按 token 计费,有账户余额接口。国内 / 国际两个域名同属这一体系,
      //    key 只在其中一边有效,所以是两个独立候选。出厂价抄自 platform.kimi.com/docs/pricing/(2026-08)。
      ...["https://api.moonshot.cn/anthropic", "https://api.moonshot.ai/anthropic"].map((baseUrl, i) => ({
        baseUrl, cn: i === 0, subscriptionUsage: false,
        // 余额接口在根域,不在 /anthropic 下 —— refreshBalances 会先剥掉 /anthropic 再拼 path。
        // 实测 GET https://api.moonshot.cn/v1/users/me/balance → { data: { available_balance, voucher_balance, cash_balance } },单位元。
        balanceApi: { path: "/v1/users/me/balance", pick: (j) => ({ balance: Number(j?.data?.available_balance), currency: "CNY" }) },
        // 2026-12-07:三个旧模型(models.dev 标 deprecated)一起下架,开放平台在架的只剩 K3.1 Pro。
        // 2026-12-29:K3.2 Flash 上架后 smallFast 改指它 —— 背景任务不再按旗舰价跑。
        smallFast: "kimi-k3.2-flash",
        models: [
          // Kimi K3.1 Pro(2026-10-23 发布)。新一代旗舰,取代 K3。原生多模态,vision: true 覆盖 provider 级的 false。
          // 出厂价抄自 platform.kimi.com/docs/pricing/chat(2026-10-24 核对):in ¥13 / out ¥68 / cacheRead ¥1.3。
          { value: "kimi/kimi-k3.1-pro", model: "kimi-k3.1-pro", displayName: "Kimi K3.1 Pro", description: "kimi-k3.1-pro · 最强 · 看图", provider: "kimi", contextWindow: 1_048_576, vision: true, price: { in: 13, out: 68, cacheRead: 1.3, currency: "¥" } },
          // Kimi K3.2 Flash(2026-12-22 发布)。新一代快档,原生多模态,vision: true 覆盖 provider 级的 false。
          // 出厂价抄自 platform.kimi.com/docs/pricing/chat(2026-12-29 核对):in ¥2 / out ¥8 / cacheRead ¥0.04。
          { value: "kimi/kimi-k3.2-flash", model: "kimi-k3.2-flash", displayName: "Kimi K3.2 Flash", description: "kimi-k3.2-flash · 快 · 看图", provider: "kimi", contextWindow: 1_048_576, vision: true, price: { in: 2, out: 8, cacheRead: 0.04, currency: "¥" } },
          // 2026-10-23 下架:被 K3.1 Pro 取代(新一代旗舰)。加 hidden,老会话仍可用。
          { value: "kimi/kimi-k3",                 model: "kimi-k3",                 displayName: "Kimi K3",             description: "kimi-k3 · 最强", provider: "kimi", contextWindow: 1_048_576, hidden: true, price: { in: 20, out: 100, cacheRead: 2, currency: "¥" } },
          // 2026-12-07 下架:models.dev 标 deprecated。加 hidden,老会话仍可用。
          { value: "kimi/kimi-k2.7-code",          model: "kimi-k2.7-code",          displayName: "Kimi K2.7 Code",      description: "kimi-k2.7-code · 编码", provider: "kimi", contextWindow: 262_144, hidden: true, price: { in: 6.5, out: 27, cacheRead: 1.3, currency: "¥" } },
          // 2026-12-07 下架:models.dev 标 deprecated。加 hidden,老会话仍可用。
          { value: "kimi/kimi-k2.7-code-highspeed", model: "kimi-k2.7-code-highspeed", displayName: "Kimi K2.7 Code 高速", description: "kimi-k2.7-code-highspeed · 快", provider: "kimi", contextWindow: 262_144, hidden: true, price: { in: 13, out: 54, cacheRead: 2.6, currency: "¥" } },
          // 2026-12-07 下架:models.dev 标 deprecated。加 hidden,老会话仍可用。
          { value: "kimi/kimi-k2.6",               model: "kimi-k2.6",               displayName: "Kimi K2.6",           description: "kimi-k2.6 · 通用", provider: "kimi", contextWindow: 262_144, hidden: true, price: { in: 6.5, out: 27, cacheRead: 1.1, currency: "¥" } },
        ],
      })),
    ],
  },
  glm: {
    id: "glm", label: "GLM", transport: "anthropic", subscriptionUsage: false, vision: false,
    baseUrl: "https://api.z.ai/api/anthropic",
    baseUrlCN: "https://open.bigmodel.cn/api/anthropic",
    smallFast: "glm-5.3-flash",
    models: [
      // GLM-5.4(2026-11-23 发布)。新一代旗舰,取代 GLM-5.3。原生多模态,vision: true 覆盖 provider 级的 false。
      // 未写 price:同家现有条目都没写价(见顶部 price 说明)。
      { value: "glm/glm-5.4",     model: "glm-5.4",     displayName: "GLM-5.4",     description: "glm-5.4 · 最强 · 看图", provider: "glm", contextWindow: 1_000_000, vision: true },
      // 2026-11-23 下架:被 GLM-5.4 取代(新一代旗舰)。加 hidden,老会话仍可用。
      { value: "glm/glm-5.3",     model: "glm-5.3",     displayName: "GLM-5.3",     description: "glm-5.3 · 最强", provider: "glm", hidden: true },
      // GLM-5.3-Flash(2026-09-18 发布)。原生多模态,vision: true 覆盖 provider 级的 false。
      // 未写 price:同家现有条目都没写价,官方价格页没查到就不写(见顶部 price 说明)。
      { value: "glm/glm-5.3-flash", model: "glm-5.3-flash", displayName: "GLM-5.3 Flash", description: "glm-5.3-flash · 快 · 看图", provider: "glm", contextWindow: 1_000_000, vision: true },
      { value: "glm/glm-4.6",     model: "glm-4.6",     displayName: "GLM-4.6",     description: "glm-4.6 · 通用", provider: "glm", contextWindow: 200_000 },
      // 2026-10-05 下架:被 GLM-5.3-Flash 取代(新一代快档,窗口 1M 且多模态)。加 hidden,老会话仍可用。
      { value: "glm/glm-4.5-air", model: "glm-4.5-air", displayName: "GLM-4.5 Air", description: "glm-4.5-air · 快", provider: "glm", contextWindow: 128_000, hidden: true },
    ],
  },
  qwen: {
    id: "qwen", label: "Qwen", transport: "anthropic", subscriptionUsage: false, vision: false,
    baseUrl: "https://dashscope-intl.aliyuncs.com/apps/anthropic",
    baseUrlCN: "https://dashscope.aliyuncs.com/apps/anthropic",
    smallFast: "qwen3.8-flash",
    models: [
      // Qwen4 Max(2026-11-16 发布)。新一代旗舰,取代 Qwen3.8 Max。原生多模态,vision: true 覆盖 provider 级的 false。
      // 未写 price:同家现有条目都没写价(见顶部 price 说明)。
      { value: "qwen/qwen4-max",          model: "qwen4-max",          displayName: "Qwen4 Max",          description: "qwen4-max · 最强 · 看图", provider: "qwen", contextWindow: 1_000_000, vision: true },
      // 2026-11-16 下架:被 Qwen4 Max 取代(新一代旗舰)。加 hidden,老会话仍可用。
      { value: "qwen/qwen3.8-max",       model: "qwen3.8-max",       displayName: "Qwen3.8 Max",       description: "qwen3.8-max · 最强", provider: "qwen", hidden: true },
      // Qwen3.8 Flash(2026-08-26 发布)。原生多模态,vision: true 覆盖 provider 级的 false。
      // 未写 price:同家现有条目都没写价,官方价格页没查到就不写(见顶部 price 说明)。
      { value: "qwen/qwen3.8-flash",     model: "qwen3.8-flash",     displayName: "Qwen3.8 Flash",     description: "qwen3.8-flash · 快 · 看图", provider: "qwen", contextWindow: 1_000_000, vision: true },
      // 2026-10-20 下架:models.dev 标 deprecated。加 hidden,老会话仍可用。
      { value: "qwen/qwen3-coder-plus",  model: "qwen3-coder-plus",  displayName: "Qwen3 Coder Plus",  description: "qwen3-coder-plus · 编码", provider: "qwen", contextWindow: 1_000_000, hidden: true },
      // 2026-12-07 下架:models.dev 标 deprecated。加 hidden,老会话仍可用。smallFast 已改指 qwen3.8-flash。
      { value: "qwen/qwen3-coder-flash", model: "qwen3-coder-flash", displayName: "Qwen3 Coder Flash", description: "qwen3-coder-flash · 快", provider: "qwen", contextWindow: 1_000_000, hidden: true },
    ],
  },
  minimax: {
    id: "minimax", label: "MiniMax", transport: "anthropic", subscriptionUsage: false, vision: false,
    baseUrl: "https://api.minimax.io/anthropic",
    baseUrlCN: "https://api.minimaxi.com/anthropic",
    smallFast: "MiniMax-M4-Highspeed",
    models: [
      // MiniMax-M4(2026-12-03 发布)。新一代旗舰,取代 M3。原生多模态,vision: true 覆盖 provider 级的 false。
      // 未写 price:同家现有条目都没写价(见顶部 price 说明)。
      { value: "minimax/MiniMax-M4", model: "MiniMax-M4", displayName: "MiniMax M4", description: "MiniMax-M4 · 最强 · 看图", provider: "minimax", contextWindow: 1_000_000, vision: true },
      // MiniMax-M4-Highspeed(2026-12-14 发布)。M4 代高速档,取代 M3.1-Flash。原生多模态,vision: true 覆盖 provider 级的 false。
      // 未写 price:同家现有条目都没写价(见顶部 price 说明)。
      { value: "minimax/MiniMax-M4-Highspeed", model: "MiniMax-M4-Highspeed", displayName: "MiniMax M4 Highspeed", description: "MiniMax-M4-Highspeed · 快 · 看图", provider: "minimax", contextWindow: 1_000_000, vision: true },
      // 2026-12-03 下架:被 MiniMax-M4 取代(新一代旗舰)。加 hidden,老会话仍可用。
      { value: "minimax/MiniMax-M3", model: "MiniMax-M3", displayName: "MiniMax M3", description: "MiniMax-M3 · 最强 · 看图", provider: "minimax", contextWindow: 1_000_000, vision: true, hidden: true },
      // 2026-12-14 下架:被 MiniMax-M4-Highspeed 取代(新一代高速档)。加 hidden,老会话仍可用。smallFast 已改指 MiniMax-M4-Highspeed。
      { value: "minimax/MiniMax-M3.1-Flash", model: "MiniMax-M3.1-Flash", displayName: "MiniMax M3.1 Flash", description: "MiniMax-M3.1-Flash · 快 · 看图", provider: "minimax", contextWindow: 1_000_000, vision: true, hidden: true },
      // 2026-10-20 下架:models.dev 标 deprecated,被 MiniMax-M3.1-Flash 取代。加 hidden,老会话仍可用。
      { value: "minimax/MiniMax-M2", model: "MiniMax-M2", displayName: "MiniMax M2", description: "MiniMax-M2 · 编码", provider: "minimax", contextWindow: 200_000, hidden: true },
    ],
  },

  // ---- 仅 OpenAI 兼容(过本地转译代理)----
  // 这几家不写 vision:代理会把 image 块转成 image_url 发过去(见 openai-proxy.mjs),能不能收由模型定,
  // 不声明 = 放行。国内多半连不上,也没有 CN 域名可给。
  grok: {
    id: "grok", label: "Grok", transport: "openai", subscriptionUsage: false,
    baseUrl: "https://api.x.ai/v1",
    smallFast: "grok-code-fast-1",
    models: [
      // id 里是**点**不是连字符("grok-4.7",不是 grok-4-7)—— xAI 自己就这么发的,别顺手改成家族惯例。
      { value: "grok/grok-4.7",         model: "grok-4.7",         displayName: "Grok 4.7",        description: "grok-4.7 · 最强 · 看图", provider: "grok", contextWindow: 500_000, vision: true, price: { in: 2, out: 6, cacheRead: 0.5, currency: "$", longContext: { over: 200_000, in: 4, out: 12, cacheRead: 1 } } },
      { value: "grok/grok-code-fast-1", model: "grok-code-fast-1", displayName: "Grok Code Fast", description: "grok-code-fast-1 · 编码", provider: "grok", contextWindow: 256_000 },
      { value: "grok/grok-4",           model: "grok-4",           displayName: "Grok 4",          description: "grok-4 · 通用", provider: "grok", contextWindow: 256_000 },
    ],
  },
  openai: {
    id: "openai", label: "OpenAI Codex", transport: "openai", subscriptionUsage: false,
    baseUrl: "https://api.openai.com/v1",
    smallFast: "gpt-5-mini",
    models: [
      // GPT-6.3 Astra(2026-12-11 发布)。OpenAI 新一代 frontier 旗舰,取代 GPT-6.2 Astra 拿下「最强」位。
      // 未写 price:同家现有条目都没写价(见顶部 price 说明)。
      { value: "openai/gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", description: "gpt-6.3-astra · 最强", provider: "openai", contextWindow: 1_050_000 },
      // 2026-12-11 下架:被 GPT-6.3 Astra 取代(新一代旗舰)。加 hidden,老会话仍可用。
      { value: "openai/gpt-6.2-astra", model: "gpt-6.2-astra", displayName: "GPT-6.2 Astra", description: "gpt-6.2-astra · 最强", provider: "openai", contextWindow: 1_050_000, hidden: true },
      // GPT-6.2 Sol(2026-11-17 发布)。新一代「日常」旗舰,取代 GPT-6.1 Sol。
      // 未写 price:同家现有条目都没写价(见顶部 price 说明)。
      { value: "openai/gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", description: "gpt-6.2-sol · 通用", provider: "openai", contextWindow: 1_050_000 },
      // 2026-11-17 下架:被 GPT-6.2 Sol 取代(新一代日常旗舰)。加 hidden,老会话仍可用。
      { value: "openai/gpt-6.1-sol", model: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", description: "gpt-6.1-sol · 最强", provider: "openai", contextWindow: 1_050_000, hidden: true },
      // GPT-6.1 Terra(2026-10-26 发布)。OpenAI 新一代中档,主打计算机使用/编码代理,比 Sol 便宜一半、快约 3 倍。
      // 未写 price:同家现有条目都没写价,官方价格页没查到就不写(见顶部 price 说明)。
      { value: "openai/gpt-6.1-terra", model: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", description: "gpt-6.1-terra · 通用", provider: "openai", contextWindow: 1_050_000 },
      { value: "openai/gpt-6-luna",  model: "gpt-6-luna",  displayName: "GPT-6 Luna",  description: "gpt-6-luna · 快", provider: "openai", contextWindow: 1_050_000 },
      { value: "openai/gpt-5-codex", model: "gpt-5-codex", displayName: "GPT-5 Codex", description: "gpt-5-codex · 编码", provider: "openai", contextWindow: 400_000 },
      // 2026-10-05 下架:被 GPT-6.1 Sol 取代(新一代旗舰)。加 hidden,老会话仍可用。
      { value: "openai/gpt-5",       model: "gpt-5",       displayName: "GPT-5",       description: "gpt-5 · 通用", provider: "openai", contextWindow: 400_000, hidden: true },
    ],
  },
  gemini: {
    id: "gemini", label: "Gemini", transport: "openai", subscriptionUsage: false,
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", // Gemini 的 OpenAI 兼容端点
    smallFast: "gemini-helium",
    models: [
      // Gemini 4 Carbon(2026-11-10 发布),Gemini 4 代新旗舰,benchmark 全面超过 Argon。未写 price:同家
      // 现有条目都没写价(见顶部 price 说明)。vision 也不写:openai 传输由代理转图,见顶部注释。
      { value: "gemini/gemini-4-carbon", model: "gemini-4-carbon", displayName: "Gemini 4 Carbon", description: "gemini-4-carbon · 最强", provider: "gemini", contextWindow: 1_048_576 },
      // Gemini 4 Neon(2026-11-18 发布)。中价 frontier 档,主打编码/agentic,接替 Argon 的通用位。
      // 未写 price:同家现有条目都没写价(见顶部 price 说明)。vision 也不写:openai 传输由代理转图,见顶部注释。
      { value: "gemini/gemini-4-neon", model: "gemini-4-neon", displayName: "Gemini 4 Neon", description: "gemini-4-neon · 通用", provider: "gemini", contextWindow: 1_048_576 },
      // 2026-12-07 下架:models.dev 标 deprecated,通用位被 Gemini 4 Neon 接替。加 hidden,老会话仍可用。
      { value: "gemini/gemini-4-argon", model: "gemini-4-argon", displayName: "Gemini 4 Argon", description: "gemini-4-argon · 通用", provider: "gemini", contextWindow: 1_048_576, hidden: true },
      // Gemini Helium(2026-12-18 发布)。新一代快档,取代 Gemini 4 Hydrogen,官方停用版本号命名。
      // 未写 price:同家现有条目都没写价(见顶部 price 说明)。vision 也不写:openai 传输由代理转图,见顶部注释。
      { value: "gemini/gemini-helium", model: "gemini-helium", displayName: "Gemini Helium", description: "gemini-helium · 快", provider: "gemini", contextWindow: 1_048_576 },
      // 2026-12-18 下架:被 Gemini Helium 取代(新一代快档)。加 hidden,老会话仍可用。smallFast 已改指 gemini-helium。
      { value: "gemini/gemini-4-hydrogen", model: "gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen", description: "gemini-4-hydrogen · 快", provider: "gemini", contextWindow: 1_048_576, hidden: true },
      // 2026-11-12 下架:被 Gemini 4 Hydrogen 取代(新一代快档)。加 hidden,老会话仍可用。
      { value: "gemini/gemini-3.8-flash", model: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash", description: "gemini-3.8-flash · 快", provider: "gemini", contextWindow: 1_048_576, hidden: true },
      // 2026-10-14 下架:被 Gemini 4 Argon 取代(新一代旗舰)。加 hidden,老会话仍可用。
      { value: "gemini/gemini-2.5-pro", model: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro", description: "gemini-2.5-pro · 最强", provider: "gemini", contextWindow: 1_000_000, hidden: true },
      // 2026-10-05 下架:被 Gemini 3.8 Flash 取代。加 hidden,老会话仍可用。
      { value: "gemini/gemini-2.5-flash", model: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash", description: "gemini-2.5-flash · 快", provider: "gemini", contextWindow: 1_000_000, hidden: true },
    ],
  },

  // ---- ChatGPT 订阅(走官方 codex app-server,不过 Claude Code CLI)----
  // transport: "codex" —— 会话引擎整个换成 codex-agent.mjs,没有 baseUrl / key:认证是用户自己 `codex login` 的 ChatGPT 账号。
  // 本机找得到 codex 才进模型菜单(见 setCodexAvailable)。模型表取自 codex 0.177 的 model/list。
  // 订阅制:用量条显示 ChatGPT 的 5h / 周额度(server.mjs refreshCodexUsage)。effort 四个模型都支持到 max。
  codex: {
    id: "codex", label: "ChatGPT (Codex)", transport: "codex", subscriptionUsage: true, vision: true,
    models: [
      { value: "codex/gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", description: "gpt-6.3-astra · ChatGPT 订阅 · 最强", provider: "codex", supportedEffortLevels: CODEX_EFFORT },
      { value: "codex/gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", description: "gpt-6.2-sol · ChatGPT 订阅 · 通用", provider: "codex", supportedEffortLevels: CODEX_EFFORT },
      { value: "codex/gpt-6.1-terra", model: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", description: "gpt-6.1-terra · ChatGPT 订阅 · 看图/操作电脑", provider: "codex", supportedEffortLevels: CODEX_EFFORT },
      { value: "codex/gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6 Luna", description: "gpt-6-luna · ChatGPT 订阅 · 快", provider: "codex", supportedEffortLevels: CODEX_EFFORT },
    ],
  },
};

// ---- 远程模型清单 ----
// 为什么要:装了 dmg 的用户没法跟着改代码。各家上新模型的节奏比发版快得多,不给条路的话,
// 用户要么等下一个包,要么自己去设置里手抄一份 JSON(还得自己翻价格页查单价和收不收图)。
// 清单就是仓库里的一份 models.json(由 scripts/gen-catalog.mjs 从下面这张表生成,不另立真相),
// sidecar 起来后异步拉一次落进 settings.modelCatalog。内置表永远是地板:拉不到就当没这回事。
//
// **安全边界:清单只带模型元数据,绝不带 baseUrl。**
// baseUrl 决定 API Key 发到哪台机器。让远端 JSON 能改它,就等于谁劫持了那个文件(DNS 污染、
// 仓库被黑、CDN 缓存投毒)谁就能把所有用户的 key 引到自己服务器上收走。
// 所以这里按白名单逐字段挑,连 value 都强制重拼成 "<provider>/<model>" —— 清单改不了模型归谁管,
// 也就改不了用哪个端点、注哪把 key。sanitize 放在**读取时**做,不是写入时:
// 这样连被改过的 settings.json 也注不进 baseUrl。
// hidden 也放行:厂商下架的模型靠清单从菜单里摘掉,不用等发版(定时任务见 scripts/model-watch.mjs)。
// 已选着它的老会话照常能跑(只是模型条显示原始 id),直到厂商真的关掉那个 id。
const CATALOG_FIELDS = ["model", "displayName", "description", "contextWindow", "vision", "price", "hidden"];
export function sanitizeCatalogModels(id, list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const m of list) {
    const model = typeof m?.model === "string" ? m.model.trim() : "";
    if (!model || !PROVIDERS[id]) continue;
    const clean = { value: `${id}/${model}`, provider: id };
    for (const k of CATALOG_FIELDS) if (m?.[k] !== undefined) clean[k] = m[k];
    out.push(clean);
  }
  return out;
}

// 按 model id 把两张表叠起来:同名的合并(后来的字段压过先来的),没有的追加在后面,顺序按先来后到。
// 合并而不是整表替换 —— 上层只写变化的字段时,底下那份的 description 之类不该被抹成 undefined。
export function mergeModels(base, over) {
  if (!over?.length) return base || [];
  const by = new Map(over.map((m) => [m.model, m]));
  const had = new Set((base || []).map((m) => m.model));
  return [
    ...(base || []).map((m) => (by.has(m.model) ? { ...m, ...by.get(m.model) } : m)),
    ...over.filter((m) => !had.has(m.model)),
  ];
}

// claude 组:tt-center 后台「模型清单」配的 Claude 菜单(GitHub 那份出厂清单没有这一组)。
// claude 没有 baseUrl 可劫持,但 value 是裸 id、会原样当 --model 传给 CLI —— 只收官方 id 的样子。
const CLAUDE_ID = /^claude-[a-z0-9.-]+(\[1m\])?$/;
export function sanitizeClaudeCatalog(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((m) => CLAUDE_ID.test(m?.model ?? "")).map((m) => {
    const clean = { value: m.model, provider: "claude" };
    for (const k of CATALOG_FIELDS) if (m[k] !== undefined) clean[k] = m[k];
    return clean;
  });
}

// 配了 claude 组时,Claude 菜单只留组里列出且没隐藏的,按组内顺序排。
// default 一行照留(它是「跟随最新」的入口);会话正在用的那个也留,摘掉了模型条就只剩裸 id。
export const claudeBaseId = (m) => String(m?.resolvedModel || m?.model || m?.value || "").replace(/\[.*$/, "").replace(/-\d{8}$/, "");
export function applyClaudeCatalog(rows, cat, cur) {
  const rank = new Map(cat.filter((m) => !m.hidden).map((m, i) => [claudeBaseId(m), i]));
  const curId = cur ? claudeBaseId({ value: cur }) : "";
  const pos = (m) => (m.value === "default" ? -1 : rank.get(claudeBaseId(m)) ?? rank.size);
  return rows
    .filter((m) => m.value === "default" || rank.has(claudeBaseId(m)) || (cur && (m.value === cur || claudeBaseId(m) === curId)))
    .sort((a, b) => pos(a) - pos(b));
}

// ---- 严格模式:后台配了 claude 组(且至少一条没隐藏)时,Claude 用到的模型必须全在清单里 ----
// 不只是菜单:default 解析成谁、顾问/子 agent/后台小任务(标题、摘要)用谁、别名(opus/sonnet/haiku/fable)指向谁,
// 都从清单里取。没配清单(或全隐藏了)时这套一律不启用,行为同从前。
const famOf = (id) => /opus|sonnet|haiku|fable/i.exec(String(id ?? ""))?.[0].toLowerCase();
export const visibleCatalog = (settings) => sanitizeClaudeCatalog(settings?.claudeCatalog).filter((m) => !m.hidden);
// 默认模型:用户在客户端设的(settings.defaultModel)还在清单里且没隐藏就用它,否则回到清单里排第一的。
export function effectiveDefault(vis, userDefault) {
  return (vis.find((m) => m.value === userDefault) ?? vis[0])?.value;
}
// 别名钉到清单:按系列取清单里第一个没隐藏的;清单里没有这个系列就退回主模型,不去碰清单外的模型。
function strictPins(vis, main) {
  const pick = (fam) => vis.find((m) => famOf(m.value) === fam)?.value;
  const fb = (fam) => pick(fam) ?? main;
  return {
    pins: {
      ANTHROPIC_DEFAULT_OPUS_MODEL: fb("opus"), ANTHROPIC_DEFAULT_SONNET_MODEL: fb("sonnet"),
      ANTHROPIC_DEFAULT_HAIKU_MODEL: fb("haiku"), ANTHROPIC_DEFAULT_FABLE_MODEL: fb("fable"),
      ANTHROPIC_SMALL_FAST_MODEL: fb("haiku"), // 后台小任务,不钉的话 CLI 自己去打清单外的 Haiku
    },
    sonnet: fb("sonnet"), opus: pick("opus"),
  };
}
// 「default」背后实际跑谁(新建会话 / 切回默认时用)。严格模式取清单默认;否则同从前:协作开着是 Sonnet,关了交给 CLI。
export function defaultArg(settings) {
  const vis = visibleCatalog(settings);
  return vis.length ? effectiveDefault(vis, settings.defaultModel) : collabOn("default", settings) ? COLLAB.main : undefined;
}

// 三层叠完后收尾:
//   · hidden 的模型摘掉。为什么需要它:改成按模型合并之后,"从手填表里删掉一条"不再等于
//     "不要这个模型"了(下次清单会把它加回来)。得有个显式说不的写法 ——
//     在模型表里写 { "model": "xxx", "hidden": true }。
//   · 补齐 value/provider。手填表里新增一条时很容易只写 model 和 displayName,
//     而 value 是模型菜单的选中键,缺了那条就选不动(providerOf 也认它来判归属)。
const finalize = (id, list, keepHidden) => list
  .filter((m) => keepHidden || !m.hidden)
  .map((m) => (m.value ? m : { ...m, value: `${id}/${m.model}`, provider: m.provider || id }));

// 内置 → 远程清单 → 用户手填,一层压一层(见 resolvedProvider 的优先级说明)。
export function mergeCatalog(id, base, remote) {
  return mergeModels(base, sanitizeCatalogModels(id, remote));
}

// 本地转译代理端口,server.mjs 启动时设。openai 传输的 provider baseUrl 由此拼出。
let PROXY_PORT = 0;
export function setProxyPort(p) { PROXY_PORT = p; }
export function getProxyPort() { return PROXY_PORT; }

// 同一个模型在菜单里会出现好几条入口:别名 default、别名 opus[1m]、手工固定 id claude-opus-5,
// 三条最后跑的是同一个模型、显示名也一模一样("Opus 5"),用户只会问"为什么重复"。按真实模型 id 归一后只留一条。
// 归一化要扔掉 [1m] 后缀和尾部日期戳:claude-opus-5[1m] 与 claude-opus-5 是同一个模型的两种窗口,
// claude-haiku-4-5-20251001 与别名 haiku 也只是写法不同。
// 留哪条:数组顺序天然是 SDK 别名在前、手工表在后,先到先得正好留下别名(永远跟随最新版,不会随版本漂移作废),
// 其中 default 又排在最前 —— 于是"默认"那个模型只会出现一次、且带 (默认) 标注。
// 窗口/vision 取组内更宽松的那个:default 那条不带 contextWindow,不合并的话 1M 会掉回 200k。
export const baseModelId = (m) => String(m?.resolvedModel || m?.model || m?.value || "").replace(/\[.*$/, "").replace(/-\d{8}$/, "");
export function dedupeModels(list) {
  const out = [], at = new Map();
  for (const m of list) {
    const k = providerOf(m.value) + "/" + (isChannel(m.provider) ? m.model : baseModelId(m));
    const i = at.get(k);
    if (i === undefined) { at.set(k, out.length); out.push({ ...m }); continue; }
    const keep = out[i];
    keep.contextWindow = Math.max(keep.contextWindow || 0, m.contextWindow || 0) || undefined;
    keep.vision = keep.vision ?? m.vision;
  }
  return out;
}

// 模型 value 属于哪个 provider
export const isChannel = id => /^ch-[a-f0-9-]{36}$/.test(id);

export const projectHost = value => /^worker:([a-zA-Z0-9_-]+)\/[^\s/]+$/.exec(value)?.[1];
export function providerOf(modelValue) {
  if (!modelValue || modelValue === "default") return "claude";
  const pre = String(modelValue).split("/")[0];
  return projectHost(modelValue) || isChannel(pre) || (pre !== "claude" && Object.hasOwn(PROVIDERS,pre)) ? pre : "claude";
}

// 传给 SDK query.model 的真实模型 id(去掉 provider 前缀)
export function modelArg(modelValue) {
  const p = providerOf(modelValue);
  return p === "claude" ? modelValue : String(modelValue).slice(p.length + 1);
}

// 这把 key 可能打得通的所有候选。一个候选 = 一个端点 + 它自带的计费形态(models / price /
// subscriptionUsage / balanceApi)。候选之间为什么不同,探测器不关心 —— 它只关心哪个不回 401:
//   · 大多数家:只差域名(国际站 / 国内站是两套账号,key 只在一边有效),属性全一样;
//   · Kimi:订阅端点和开放平台端点连模型表和计费方式都不同(见上面的 variants)。
// 手填了 baseUrl 就只有那一个候选(用户说了算,不探,也不拿他指定的地址去试别的)。
//
// 顺序 = 探测顺序。「优先国内节点」开关只决定先试哪个,不决定最终用哪个:两边都认这把 key 时听开关的,
// 只有一边认时听探测的 —— 勾了开关也绝不会把用户钉在一个会 401 的域名上。
export function variantsOf(id, settings) {
  const def = PROVIDERS[id];
  if (!def) return [];
  // 没显式声明 variants 的,由 baseUrl/baseUrlCN 生成两个只差域名的候选
  const all = def.variants || [{ baseUrl: def.baseUrl }, def.baseUrlCN ? { baseUrl: def.baseUrlCN, cn: true } : null].filter(Boolean);
  const cfg = settings?.providerConfig?.[id] || {};
  if (cfg.baseUrl) {
    // 手填**只换地址**,模型表/单价/计费形态仍继承对应的候选:地址能对上就用那个候选,
    // 对不上(自建代理)就用头一个。别返回裸的 { baseUrl } —— 那会把 smallFast 和 models 一并抹掉,
    // 后果是背景小任务改用贵模型跑、/model 菜单里这家的模型直接消失。
    const base = all.find((v) => v.baseUrl === cfg.baseUrl) || all[0] || {};
    return [{ ...base, baseUrl: cfg.baseUrl }];
  }
  return settings?.cnEndpoint ? [...all].sort((a, b) => (b.cn ? 1 : 0) - (a.cn ? 1 : 0)) : all;
}

// 候选的 baseUrl 列表(probeEndpoint 要挨个打的那些)
export function endpointsOf(id, settings) {
  return variantsOf(id, settings).map((v) => v.baseUrl);
}

// 出厂默认 + 选中的候选 + 用户覆盖,三层合并成本次实际生效的配置。
// 选哪个候选:探测命中的那个(settings.providerEndpoint,见 server.mjs 的 probeEndpoint);
// 还没探到就用候选表的头一个 —— 而候选表已按「优先国内节点」排过序,等于沿用开关的意思。
// 探测结果只在还是候选之一时才认 —— 出厂端点改版后旧记录自动作废,不会把用户钉在死地址上。
// 用户手填的 baseUrl / smallFast 压过一切。
//
// models 是**逐个模型**叠三层:内置 → 远程清单 → 用户手填,同名的按这个顺序覆盖字段。
// 渠道保留原始请求 ID，只在判断图片能力时归一已知别名。
const deepSeekFlashIds = new Set([
  "deepseek-flash", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1214",
]);
const visionModelId = (model) => {
  const id = baseModelId(model).toLowerCase();
  return deepSeekFlashIds.has(id) ? "deepseek-flash" : id;
};

export function channelModelVision(model, settings) {
  if (model.visionOverride === false) return false;
  if (model.vision === true) return true;

  const id = visionModelId(model);
  const claude = sanitizeClaudeCatalog(settings?.claudeCatalog).find(m => visionModelId(m) === id);
  if (claude?.vision !== undefined) return claude.vision;
  if (/^claude-(?:opus|sonnet|haiku|fable)-\d/.test(id)) return true;

  return Object.keys(PROVIDERS).some(providerId => {
    const origin = resolvedProvider(providerId, settings, { keepHidden: true });
    return origin.models.some(m =>
      visionModelId(m) === id && (m.vision ?? origin.vision ?? (providerId === "gemini")) === true
    );
  });
}

// 早先手填是整表替换(填了就只剩你这张表)。那样有个哑巴坑:动过一次模型表的那家会永久冻结在
// 填表那一刻 —— 清单拉到了、也存进 settings 了,就是不生效,界面上还什么都不提示,
// 用户只会觉得"更新坏了"。逐个合并之后,手填的那几条照旧压过远程,没填的那些照常跟着清单更新。
// 代价是"从表里删掉一条"不再等于"不要这个模型",所以补了 hidden —— 见 dropHidden。
// keepHidden:连 hidden 的也留着。菜单不要它们,但计价要 —— 隐藏的模型老会话照常在跑(见 spend.mjs priceTable)。
export function resolvedProvider(id, settings, { keepHidden = false } = {}) {
  if (isChannel(id)) {
    const c = settings?.channels?.[id];
    if (!c) return null;
    return { ...c, vision:false, models:c.models.filter(m=>keepHidden || m.selected).map(m=>({
      ...m, vision:channelModelVision(m, settings), value:id + "/" + m.model, provider:id, channelLabel:c.label, hidden:false
    })) };
  }
  const def = PROVIDERS[id];
  if (!def) return null;
  const cfg = settings?.providerConfig?.[id] || {};
  const vs = variantsOf(id, settings);
  const probed = settings?.providerEndpoint?.[id];
  const v = vs.find((x) => x.baseUrl === probed) || vs[0] || {};
  return {
    ...def, ...v, // 候选自带的 models/price/subscriptionUsage/balanceApi 覆盖 provider 级默认
    baseUrl: cfg.baseUrl || v.baseUrl || def.baseUrl,
    smallFast: cfg.smallFast || v.smallFast || def.smallFast,
    models: finalize(id, mergeModels(
      mergeCatalog(id, v.models || def.models, settings?.modelCatalog?.[id])
        .filter((m) => id !== "codex" || !CODEX_ACCOUNT_IDS || CODEX_ACCOUNT_IDS.has(m.model)),
      Array.isArray(cfg.models) ? cfg.models : [],
    ), keepHidden),
  };
}

// 本机装没装 codex。server.mjs 启动时探一次;没装的用户菜单里不出现 ChatGPT 那几条。
let CODEX_ON = false;
export function setCodexAvailable(v) { CODEX_ON = !!v; }
// 账号实际能用的模型(model/list),读到才替换上面的默认表
// 账号的 model/list 是权威:远程清单(models.dev)只能给这些模型补价格/上下文,不能往菜单里加账号用不了的
// (Free 账号只开 Luna,清单却带着 Astra/Sol/Terra,选了就报 "not supported when using Codex with a ChatGPT account")
let CODEX_ACCOUNT_IDS = null;
export function setCodexModels(list) { if (list?.length) { PROVIDERS.codex.models = list; CODEX_ACCOUNT_IDS = new Set(list.map((m) => m.model)); } }
export const isCodex = (modelValue) => !!projectHost(modelValue) || PROVIDERS[providerOf(modelValue)]?.transport === "codex";

export function isConfigured(providerId, keys) {
  if (PROVIDERS[providerId]?.transport === "codex") return CODEX_ON;
  return providerId === "claude" ? true : !!keys?.[providerId];
}

// 校验已持久化的路由。渠道删除后仍识别其前缀，避免回退到订阅账号。
export function routeAvailable(value, settings) {
  if (String(value).startsWith("worker:")) return !!projectHost(value) &&
    !!settings.sshHosts?.some(h => h.id === projectHost(value));
  const id = providerOf(value);
  if (isChannel(id)) {
    const c = settings.channels?.[id];
    return !!(c?.active && settings.providerKeys?.[id] && c.models.some(m => m.selected && m.model === modelArg(value)));
  }
  const pref = settings.channelPrefs?.[id];
  if (pref?.active === false || pref?.hidden?.includes(value || "default")) return false;
  if (id === "claude" && (!value || value === "default") && pref?.hidden?.includes(defaultArg(settings))) return false;
  return id === "claude" || id === "codex" || !!settings.providerKeys?.[id];
}

// 该模型要给 CLI 注的环境变量(claude 用系统默认鉴权,返回空)。settings = 本地 settings 全量。
export function envForModel(modelValue, settings) {
  if (isChannel(providerOf(modelValue)) && !routeAvailable(modelValue, settings)) throw new Error("渠道或模型不可用，请重新选择");
  const p = providerOf(modelValue);
  if (p === "claude" || isCodex(modelValue)) return {}; // codex 不过 Claude CLI,不注 ANTHROPIC_*
  const def = resolvedProvider(p, settings);
  const keys = settings?.providerKeys || {};
  const model = modelArg(modelValue);
  const token = keys?.[p] || "";
  // openai 传输:指向本地代理,由代理转译后打真正的 OpenAI 兼容端点。
  const baseUrl = def.transport === "openai" ? `http://127.0.0.1:${PROXY_PORT}/${p}` : def.baseUrl;
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: def.smallFast || model, // 背景小任务走同家便宜模型,别打 claude haiku(会 404)
    // 子 agent 带别名(haiku/sonnet/opus/fable)时,CLI 按这几个变量换成真实 id;不设就去打第三方端点上
    // 根本没有的 claude-* 模型 → 404,子 agent 整个挂掉。haiku 档 = 同家便宜模型,其余档 = 主模型。
    ANTHROPIC_DEFAULT_HAIKU_MODEL: def.smallFast || model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: model,
    // CLI 起来还会打遥测/统计/自动更新检查,全是 Anthropic 的域名。走第三方 provider 时这些请求
    // 一没用二打不通(国内直连要么慢要么超时),每次起会话白等十几秒,看起来像 ChatCode 卡死。
    // 只在非 claude 会话关(本函数在 claude 时已提前 return),claude 用户该走的照走。
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
  };
}

// 已配置 key 的非 claude provider 的模型(拼进 /model 菜单),用合并后的配置。
export function extraModels(settings) {
  const keys = settings?.providerKeys || {};
  const out = [];
  for (const p of Object.values(PROVIDERS)) {
    if (p.id === "claude") continue;
    if (!isConfigured(p.id, keys)) continue;
    const r = resolvedProvider(p.id, settings);
    if (r?.models) out.push(...r.models);
  }
  for (const id of Object.keys(settings?.channels || {})) {
    if (isChannel(id) && keys[id] && settings.channels[id].active) out.push(...resolvedProvider(id, settings).models);
  }
  return out;
}

// 同一家的同系列只留最高版:SDK 上报和 ChatGPT 账号的 model/list 都会把历代版本全报上来,菜单被老版本挤满。
// 系列 = 去掉版本号后剩下的名字(gpt-6.3-astra → gpt + astra;别名行按 resolvedModel 归到它实际跑的版本);认不出版本号的原样不动。
// tt-center 的 src/lib/modelCatalog.ts 有同一套规则(后台清单),改这里要一起改。
// 例外:default 行;keep = 会话正在用的模型(截掉了模型条就只剩裸 id);模型表里手写 hidden: false 的。
const CLAUDE_VER = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/;
const OTHER_VER = /^([a-z-]*[a-z])-?(\d+)(?:\.(\d+))?((?:-[a-z]+)*)$/i;
export function capModelFamilies(list, keep = []) {
  const idOf = (m) => String(m?.resolvedModel || m?.model || m?.value || "").replace(/\[.*$/, "").replace(/-\d{8}$/, "");
  const keyOf = (m) => `${providerOf(m?.value)}/${modelArg(idOf(m))}`;
  const famOfRow = (m) => {
    const id = idOf(m), v = id.match(CLAUDE_VER) || id.match(OTHER_VER);
    return v && { fam: `${providerOf(m?.value)}/${v[1]}${v[4] || ""}`.toLowerCase(), ver: +v[2] * 100 + +(v[3] || 0) };
  };
  const kept = new Set(keep.map((value) => keyOf({ value })));
  const best = new Map(); // 系列 → 最高版本号
  for (const m of list) { const f = famOfRow(m); if (f) best.set(f.fam, Math.max(f.ver, best.get(f.fam) ?? 0)); }
  return list.filter((m) => {
    const f = famOfRow(m);
    return !f || f.ver === best.get(f.fam) || m.value === "default" || m.hidden === false || kept.has(keyOf(m));
  });
}

// provider 是否走本地代理(openai 传输)
export function isProxied(providerId) { return PROVIDERS[providerId]?.transport === "openai"; }

// 「优先国内节点」的出厂默认:机器本身在国内就默认开。国际站在国内要么慢要么连不上,
// 让国内用户先试国内站更可能一次连通;真不认这把 key 时探针会改判(见 server.mjs 的 probeEndpoint),
// 所以这个默认最坏只是多探一个域名,不会把人钉在 401 的端点上。
// 判据只用时区 + 语言:这是本地信息,不用为了猜网络环境先联一次网(联不上的正是要照顾的那批人)。
// ponytail: 时区改了国外、语言仍中文的会误判成国内 —— 上限就是首探多花几秒,用户取消勾选即永久生效。
const CN_TZ = ["Asia/Shanghai", "Asia/Chongqing", "Asia/Chungking", "Asia/Harbin", "Asia/Urumqi", "PRC"];
export function isCnMachine(tz, lang) {
  if (CN_TZ.includes(tz)) return true;
  // 语言形如 zh_CN.UTF-8 / zh-Hans / zh。港澳台(zh-TW/zh-HK/zh-Hant)与新加坡不算:
  // 那边直连国际站没问题,且各家国内站未必受理当地账号。
  return /^zh(-cn|-hans)?(\.|$)/.test(String(lang || "").replace(/_/g, "-").toLowerCase());
}

// 协作模式(设置 collab,默认开):Sonnet 主持写代码,Opus 当顾问(服务端 advisor 工具,CLI 的
// --advisor,只在计划/卡住/收尾时被叫),子 agent 一律 Sonnet 去探索。只对 Claude provider 生效;
// 用户显式选了 Opus/Fable 当主模型就不再挂 Opus 顾问(自己咨询自己)。
// 子 agent 走 env CLAUDE_CODE_SUBAGENT_MODEL(CLI 没有 --subagents 参数,这是它的等价物),优先级高于 Agent 工具参数和 agent 定义。
export const COLLAB = { main: "sonnet", advisor: "opus", sub: "sonnet" };
export const collabOn = (savedModel, settings) => settings.collab !== false && providerOf(savedModel) === "claude";
export function collabOpts(savedModel, settings) {
  const vis = providerOf(savedModel) === "claude" ? visibleCatalog(settings) : [];
  if (vis.length) {
    // 严格模式:主模型不再被强制成 Sonnet,就是用户选的(没选 = 清单默认);别名一律钉到清单里。
    // 老会话用着清单外的模型时 main 仍是它自己,不动它。协作开关只管顾问 + 子 agent 要不要挂。
    const main = !savedModel || savedModel === "default" ? effectiveDefault(vis, settings.defaultModel) : modelArg(savedModel);
    const { pins, sonnet, opus } = strictPins(vis, main);
    if (settings.collab === false) return { main, env: pins };
    return {
      main,
      env: { ...pins, CLAUDE_CODE_SUBAGENT_MODEL: sonnet },
      settings: opus && !/opus|fable/i.test(main) ? { advisorModel: opus } : undefined,
    };
  }
  if (!collabOn(savedModel, settings)) return { env: {} };
  const main = !savedModel || savedModel === "default" ? COLLAB.main : modelArg(savedModel);
  return {
    main,
    env: { CLAUDE_CODE_SUBAGENT_MODEL: COLLAB.sub },
    settings: /opus|fable/i.test(main) ? undefined : { advisorModel: COLLAB.advisor },
  };
}

// The worker still accepts older models for existing sessions. Only filter the
// picker. Encoded routes have already been filtered per channel on the host.
export function projectMenuModels(models) {
  const native = models.filter(m => !m.model.startsWith("~"))
    .map(m => ({ ...m, value: "codex/" + m.model }));
  const visible = new Set(capModelFamilies(dedupeModels(native)).map(m => m.model));
  const seen = new Set();
  return models.filter(m => {
    if (seen.has(m.model) || (!m.model.startsWith("~") && !visible.has(m.model))) return false;
    seen.add(m.model);
    return true;
  });
}
