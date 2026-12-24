---
name: project-claude-binary-proprietary-license
description: "claude 二进制是 Anthropic 专有许可,不能塞进 .app 发 release;首启动 npm 拉取是推荐规避路径"
metadata: 
  node_type: memory
  type: project
  originSessionId: f9f1659c-183d-42b8-a052-06d1b8f97227
  modified: 2026-08-15T09:54:33.864Z
---

`@anthropic-ai/claude-agent-sdk` 及其平台二进制包的 LICENSE.md 全文只有一句：

> © Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here:
> https://code.claude.com/docs/en/legal-and-compliance

**专有许可，非开源。**

**Why:** 自己 `npm install` 拉下来用没问题（跟任何人装 SDK 一样），但把二进制打进
`ChatCode.app` 发 GitHub release，性质是再分发第三方专有二进制。ChatCode 本体是 MIT，
这一步会把整个开源分发搞成合规风险。

**How to apply:** 三条路 —— ①只发源码（用户自己 `npm install` + `tauri build`，但要装 Rust 工具链）；
②发 .app，首次启动用随包 node 跑一次 `npm i @anthropic-ai/claude-agent-sdk`
把二进制拉到 app 数据目录（分发物干净 + 体验接近开箱即用，**已向用户推荐这条**）；
③找 Anthropic 要再分发许可。node 本身是 MIT，可以合法随包，不受这条限制。
背景见 [[project-sdk-binary-no-anthropic-account]]。
