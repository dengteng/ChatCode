---
name: project-vault-publish-artifacts
description: 打包/出图产物一律自动上传到 tt-knowledge 的 dengtengly@gmail.com 空间，各项目共用一套 vault 客户端
metadata: 
  node_type: memory
  type: project
  originSessionId: 3b6bf5f2-1ef0-43e5-8591-5e0cc649b05f
  modified: 2026-08-24T18:14:59.800Z
---

用户的习惯：**项目产物做完就自动传进 tt-knowledge 的 vault**（`dengtengly@gmail.com` 账号），
手机端「知识 → 文件」里随时能翻，不用回电脑找。不用等他开口。

已有两条链路，同一套实现：

| 项目 | 脚本 | 传什么 | vault 路径 |
|---|---|---|---|
| fortune-signal-app | `scripts/publish-apk.mjs` | release APK | `packages/fortune-signal-app/app-release.apk` |
| ChatCode | `scripts/publish-pics.mjs` | product-intro-pic 出的图 + 发布文案 | `chatcode/<期目录>/` |

**Why**：产物散在各自项目的 build/out 目录里，换设备就看不到；vault 是他统一的落点。
2026-08-25 起 ChatCode 这条也按同样规矩走。

**How to apply**：
- 新项目要加这条链路，就把 `scripts/vault.mjs` 从任一项目原样复制过去（跨仓库 import 相对路径会断），
  再写个几十行的入口脚本调 `pushBlob`（二进制）/ `pushNote`（文本）。
- 服务端 `https://api.dengteng.xyz`，`X-Project-Id: ChatCode`，凭据 `~/.chatcode-publish.json`（0600）。
- **凭据已登录，绝不要重新 login**：refresh token 是轮换式的，重登会把手机端/桌面端顶下线。
- 大文件走 `curl --http1.1` 不走 fetch —— node 的 fetch 默认 HTTP/2，几十 MB 的 body 必被远端半闭。
- 增量记 `mtime:size` 而非 sha256，够用且便宜；记录文件跟着产物目录走，别进仓库。
- **vault 路径前缀只留一层**（`chatcode/…` 而不是 `packages/chatcode/product-intro/…`）：
  手机端文件列表单行截断，前缀长了每行都是相同的那一截，认不出是哪个文件。
  客户端也没有通用文件夹折叠 —— `knowledge.tsx` 只硬编码了 `images/` 折成「文章采集的图片」。
- 改路径要先 `drop <旧前缀>` 标删（推 `deleted:true`），再重传；blob 按 hash 去重，配额不会翻倍。

相关：[[project-sdk-binary-no-anthropic-account]]
