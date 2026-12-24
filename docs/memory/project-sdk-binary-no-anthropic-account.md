---
name: project-sdk-binary-no-anthropic-account
description: "实测结论 — SDK 随 npm 自带 claude 二进制,无 Anthropic 账号也能跑第三方 provider,系统 claude CLI 是伪依赖"
metadata: 
  node_type: memory
  type: project
  originSessionId: f9f1659c-183d-42b8-a052-06d1b8f97227
  modified: 2026-08-15T09:54:26.210Z
---

2026-08-15 实测：`@anthropic-ai/claude-agent-sdk` 的 optionalDependencies 里带各平台二进制
（macOS 为 `node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`），`npm install` 就装到本地了。

用 `env -i` 清空环境 + 全新 HOME（无 Anthropic 账号、无 `~/.claude` 凭据）直接打这个二进制，
只给 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL` 指向一个假的
Anthropic 兼容端点：返回 `"is_error":false`、EXIT=0。假上游只收到两个请求
—— `HEAD /api/hello`（探活，打的是给定 base URL）和 `POST /v1/messages?beta=true`。
**没有登录门、没有 onboarding、零请求打到 Anthropic。**

**Why:** ChatCode 一直把系统 `claude` CLI 当硬依赖（Rust 启动器 `which("claude")` 找不到就退出，
`check_deps` 也把它列为必需，前端 DepGate 据此挡住整个 app）。实测证明这个依赖是伪的
—— 国内开发者不装 Claude Code 也能用，只是启动器在拦他们。这是开源给国内用户的唯一阻断级卡点。

**How to apply:** 讨论多 provider / 国内开源 / 首启动引导时，别再把「装 Claude Code CLI」当前提。
改造顺序：先让二进制解析优先用随包的、其次系统的（`claude` 从硬依赖降级），
再把首启动引导改成选 provider + 填 key。模型接入层（`sidecar/providers.mjs` 覆盖
DeepSeek/Kimi/GLM/Qwen/MiniMax 直连 + Grok/OpenAI/Gemini 走 `openai-proxy.mjs` 转译）早就做完了，不是瓶颈。
分发时注意 [[project-claude-binary-proprietary-license]]。
