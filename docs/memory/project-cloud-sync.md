---
name: project-cloud-sync
description: chat-code 的云端账号/版本/同步功能架构与部署前提
metadata: 
  node_type: memory
  type: project
  originSessionId: d2ab5ec5-f5c2-4f3b-b2e9-8557e093cac4
---

chat-code 的登录注册 / 版本更新 / 跨设备同步。

**客户端**(`src/cloud.ts`):邮箱验证码登录(隐式注册)+ JWT/refresh 轮换、版本检测、`/sync` 对接。
- 设置面板新 tab「账号·同步·更新」(`CloudTab` in Settings.tsx)。服务地址存 localStorage `cc-api-base`,留空则云功能停用、不影响本地。
- 版本检测:设置里「检查更新」+ App.tsx 首启主动调一次(有新版弹 toast)。
- 同步 5 类:memory / extensions / background / ssh / profile。用户勾选 → 弹窗对比本地 vs 云端分类型条数 → 合并 / 本地覆盖云端 / 云端覆盖本地。`runSync` 里 gather/apply/merge 逐 scope 实现。

**后端**(public-services,Next.js+Prisma):新增 `SyncBlob` 表(唯一键 userId+projectId+scope,不透明 JSON blob + count + last-write-wins)+ `src/app/api/sync/route.ts`(GET 清单 / GET ?scope 全量 / PUT upsert)。文档已回写 `docs/PUBLIC-API.md` v1.1.0。

**部署状态(已上线)**:① 后端 `/sync` 上线,域名 `https://api.dengteng.xyz`;② 客户端 `getApiBase()` 已硬编码此域名为默认(`DEFAULT_API_BASE`),用户无需填,设置里输入框仅作换环境/自建覆盖;③ projectId 定为 `chat-code`(客户端 PROJECT_ID + X-Project-Id 一致)。登录后即可同步。

**GitHub 授权登录(2026-07-26 加)**:桌面端浏览器 OAuth + 轮询,无 deep link、密钥留后端。客户端 `loginWithGithub`(cloud.ts):开系统浏览器 `/api/auth/github/start?state=...`(state 高熵、兼 CSRF+取回密钥)→ GitHub → 后端 `/callback` 用 secret 换 token、走公共 `issueSession`(`src/lib/session.ts`,verify-code 也重构成复用它)签发会话 → 按 state 存**单实例内存 Map**(`src/lib/githubLogin.ts`,10min TTL)→ 客户端轮询 `/poll?state=` 每 2s 取回(形同 verify-code,一次性)。Settings CloudTab 未登录分支加「用 GitHub 登录」按钮(内联 GithubMark SVG,lucide 无品牌图标)。**部署前提**:注册 GitHub OAuth App,回调 `${PUBLIC_BASE_URL}/api/auth/github/callback`,配 `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`/`PUBLIC_BASE_URL`(.env 已填真实值,client id `Ov23liu34raUkdGfVXgp`),缺则入口报"未配置"。多实例需把内存 Map 换 Redis/DB。**账号绑定(2026-07-26)**:User 加 `githubId String? @unique`(无迁移文件,部署跑 `prisma db push`)。已登录用户 `POST /auth/github/bind`(Bearer,预登记 state→userId,mode='bind')→ 同套浏览器授权 → callback 把 githubId 挂到该 userId(冲突则报"已绑定其他账号")。登录时优先按 githubId 归户,未命中按邮箱 upsert 并回写 githubId。`/auth/me` 返回 githubId;Settings 账号页显示"已绑定/绑定 GitHub 账号"按钮(`bindGithub` in cloud.ts)。绑定后邮箱/GitHub 登录同归一号。

**已知局限**:记忆同步按 `~/.claude/projects/<enc>/memory` 相对路径落地,`<enc>` 含用户名/绝对路径,跨不同用户名的机器不可移植;散装 Skills/MCP 文件只存名字无法重建(插件可经市场重装)。相关:[[project-memory-dir-encoding]]
