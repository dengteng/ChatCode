---
name: openai-subscription-decision
description: ChatGPT 订阅接 ChatCode 评估过、跑通过了，但用户决定不采用；附代理进程规则的坑
metadata: 
  node_type: memory
  type: project
  originSessionId: 5caec03b-cfdd-410b-bed2-47d681901af2
  modified: 2026-09-23T16:10:35.835Z
---

2026-09-24 调研并**实测跑通**了「ChatGPT Plus 订阅 → CLIProxyAPI → Anthropic 兼容端点 →
ChatCode」这条链路（含工具调用），零改 ChatCode 代码。**用户最终决定不采用**，理由是
违反 OpenAI ToS，已全部清理。

所以：方案可行性已确认，不要再重复调研。真要做，路径是——网关出 `/v1/messages`，占一个
空闲的 `transport: "anthropic"` provider 槽位（如 `minimax`），写
`providerConfig[id] = { baseUrl, smallFast, models }`，模型 `value` 用 `槽位id/真实模型id`。

**两个当时查出来的坑，跟订阅无关，以后照样会撞：**

1. **`smallFast` 不覆盖会指向原厂的模型 id。** 只改 `baseUrl` 的话，
   `ANTHROPIC_SMALL_FAST_MODEL` 还是内置值（比如 `MiniMax-M2`），新端点不认 → CLI 的
   背景小任务（标题、摘要）全报模型不存在。换端点必须连 `smallFast` 一起覆盖。

2. **代理的分流规则按「发起连接的那个进程路径」匹配，子进程不继承父进程路径。**
   放行 `ChatCode.app` 不会让里面的 `git pull` 走代理 —— 发起连接的是 `/usr/bin/git`。
   这就是用户最初 `git pull` 报 `SSL_ERROR_SYSCALL` 的真因（订阅无关，纯粹是代理没生效）。
   规则在 `~/Library/Application Support/io.github.clash-verge-rev.clash-verge-rev/profiles/
   LFyZ9sESoUuv.yaml`，兜底 `MATCH,DIRECT`，只放行了蜂巢/Chrome/ChatCode 三个 app；
   已补上 `/usr/bin/git`、`/usr/bin/curl`、`/usr/bin/ssh` 三条（**这三条要留着**）。
   另注：系统的 `python` 默认 curl 是 `/opt/anaconda3/bin/curl`，不在规则里，测代理时
   要用 `/usr/bin/curl`，否则会得到误导性的失败结果。

合规边界：Claude 订阅能接是因为 Anthropic 官方发 SDK 开路（见
[[project-claude-binary-proprietary-license]]）；网关路线拿
`~/.codex/auth.json`（官方客户端私有凭证）去打别的端点，属未授权通道；「只自己用」不改变这点。

**2026-12-15 更正**：OpenAI 已发官方 Codex SDK（`@openai/codex-sdk`，openai/codex 仓库 `sdk/typescript`、
`sdk/python`）。它包装本机 `codex` CLI，走 JSONL 事件，CLI 可用 ChatGPT 账号登录 —— 这是订阅接入的合规路线。
代价：它是另一个完整 agent（自带工具/会话），不是模型 API，接进 ChatCode 等于加第二套引擎 + 事件翻译层，属重大功能，须先调研并经用户审批。

**2026-12-16 接入调研结论（待用户审批，未动代码）**：选 `codex app-server`（stdio JSON-RPC），不选 TS SDK（无 delta、无交互审批）、不整体改 ACP。
参考实现 slopus/happy（MIT）`packages/happy-cli/src/codex/codexAppServerClient.ts`；同栈 Tauri 参考 dimillian/CodexMonitor。
sidecar 加适配层把 codex 事件转成 Claude SDK 消息形状（前端/日志都吃原始 SDK 消息）。须锁 codex 版本（happy #1759：0.153 删 on-failure 致全崩）、
显式注入 HTTP 代理 env（不支持 SOCKS5）。合规：本机官方 codex 自己登录自己发请求属官方 harness 内；SIWC 第三方 token 共享只对 partner 开放，无书面保证。

**2026-12-16 P1 已实现（用户批准，未提交）**：`sidecar/codex-agent.mjs` 把 app-server 包成 SDK `query()` 同形对象，spawnAgent 按 `isCodex(model)` 二选一；
provider id `codex`（value `codex/<model>`），本机 PATH 找得到 codex 才进菜单。只用假 app-server 测过（`codex-agent.test.mjs`、`codex.e2e.mjs`），
**真 ChatGPT 账号还没跑过**——需用户先 `codex login`。坑：新会话默认 autoApprove=true，测审批卡片要先关；`agentEnv` 剔掉 CHAT_CODE_*，找 codex 要用 sidecar 自己的 env。
**2026-12-16 P2 额度条已做（未提交）**：会话内 `account/rateLimits/updated` 推送 + 每轮后 read；无会话时 `readCodexRateLimits` 一次性起 app-server（限流 60s，只给用过 codex 的人）。
窗口按 `windowDurationMins` 认 5h/周，`resetsAt` 按秒（未用真账号核实单位）。
**2026-12-16 真账号（ChatGPT Plus）已跑通**：Plus 的 model/list 只有 `gpt-6-luna`、`gpt-5.6-luna`；未登录时列的 gpt-6.3-astra / 6.2-sol 用 Plus 跑会报 "model is not supported"。
所以菜单改为按账号 model/list 动态生成（settings.codexModels 持久化）。写死的模型表只是兜底，别再当真。

**2026-12-18 实测**：ChatGPT **Free** 账号也能用 ChatCode 的 Codex 引擎（codex-cli 0.177.4）。
`account/read` 回 `planType: free`，`model/list` 给 2 个模型（gpt-6-luna、gpt-5.6-luna），
额度窗口 30 天（43200 分钟），真跑一轮成功。ChatCode 代码里没有按套餐拦截。
