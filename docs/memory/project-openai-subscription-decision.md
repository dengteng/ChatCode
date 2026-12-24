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
[[project-claude-binary-proprietary-license]]）；OpenAI 没发 Codex SDK，
`~/.codex/auth.json` 是官方客户端私有凭证，走网关属未授权通道。
