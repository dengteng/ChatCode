---
name: project-dsh-event-shape-probe
description: "实测 deepseek-harness 的 session.event 形状 — 翻译层只需 200-300 行,但缺权限审批/中断/模型列表三件"
metadata: 
  node_type: memory
  type: project
  originSessionId: f9f1659c-183d-42b8-a052-06d1b8f97227
  modified: 2026-08-15T10:17:25.790Z
---

2026-08-15 用探针实跑 deepseek-harness（本地 clone `~/Downloads/dt_projects/deepseek-harness`，`0.1.0-rc.5`）的
SDK stdio JSON-RPC 接入口，抓到 42 条通知 / 15 种事件。**结论：翻译层薄，缺口不在翻译。**

**一一对应、翻译层 200-300 行能覆盖的：**
`assistant/chunk` 的 `text-delta` / `reasoning-delta`（带 `index` + `blockType`，块边界协议已给全，
不用像 `sidecar/openai-proxy.mjs` 的 `makeSSETranslator` 那样手搓状态机）、`assistant/message`（content blocks + usage）、
`tool/call` `{callId,name,arguments}`、`tool/result`（`tool-result` block 带 `isError`）、
`turn/end` `reason:{kind:"completed"|"error"}`、`session.status` `running`/`idle`。
另有 SDK 没有的白捡项：`todo/write` 是独立事件（不用从 TodoWrite 工具输入里扒）、`session/title`、
每事件带单调 `seq` + 聚合事件的 `sourceEventSeqs` 溯源 + `surfaceOp`（去重/回放它替你干了）、
`request/header` 吐完整 system prompt 和 config。

**翻译补不了的三件（协议层缺）：** 权限审批（server→client 请求是 dead capability）、
中途取消（只能杀进程）、`/model` 模型列表上报。前两件是 ChatCode 的核心交互。
usage 只有 `inputTokens`/`outputTokens`，没有 cacheRead/cacheWrite、没有 costUSD。

**坑：** 固定 `sessionId` 复用不是 resume —— 撞上已持久化日志直接
`turn/end reason:{kind:"error"}`，message 为 `already has a persisted log on disk that does not match this live session (id collision)`。

**Why:** 决定了「dsh 能不能替掉 Claude Agent SDK」的答案是「现在不能全替，但能并存」。
上一轮设计的方案有了数据支撑：加 runtime 选择器，dsh 那条先只开「允许一切 / 只读」两档
—— **这两档正好绕开缺的权限和中断**，200 行翻译层就能让跑批/后台任务场景落地。

**How to apply:** 复现探针的配方（脚本原在 `/tmp/dsh-probe/probe.mjs`，tmp 会被清，按此重建）：
起一个假的 OpenAI 兼容端点当 `DEEPSEEK_BASE_URL`（`/chat/completions` 回 SSE，
`delta.content` / `delta.reasoning_content` / `delta.tool_calls` 三种增量），
spawn `node --import tsx packages/examples/jsonrpc-demo/src/bin.ts examples/jsonrpc-agent/cordis.yml`
（配置路径是**位置参数**不是 `--config`），env 给 `DEEPSEEK_API_KEY`（假的即可）/`DEEPSEEK_BASE_URL`/`DSH_CWD`/`DSH_SESSION_ROOT`，
stdio 发 `initialize`（`provider: "deepseek-official"`）再发 `session/prompt`，等跑过一次 `running` 之后的 `session.status: idle`。
每轮先清空 `DSH_SESSION_ROOT` 免得撞 id collision。工具参数要按第一轮请求体里 dump 出的真 schema 填
（`read` 用 `file_path` 不是 `path`）。
许可背景见 [[project-claude-binary-proprietary-license]]，为什么会去看 dsh 见 [[project-sdk-binary-no-anthropic-account]]。
