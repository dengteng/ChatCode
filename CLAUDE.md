# chat-code

## 打包规矩（重要）
- **默认只打 Apple Silicon（ARM64）包**。应用和内置 Node 都只保留 `arm64`。
- 只有用户明确要求双架构时才包含 Intel。日常双架构包用
  `NODE_ARCHS="arm64 x64" npx tauri build --target universal-apple-darwin`，照常签名。
- 发行 DMG 默认显式用 `ARCHS=arm64 sh scripts/release-dmg.sh`。
  明确要求双架构时，按交付形式用 `ARCHS="arm64 x64"` 分别出包，或用 `ARCHS=universal` 出通用包。
- **每次完成改代码的任务后都自动打包**，不用等用户开口。
- 改完代码只打包，**不要**自动 quit app / `pkill` / 覆盖 `/Applications`。
  原因：会搞坏用户其他会话里正在执行的任务。
- **必须签名打包**，禁止打 adhoc 包。打包命令固定这一条：
  ```sh
  export APPLE_SIGNING_IDENTITY="$(security find-identity -v -p codesigning | awk -F'"' '/Apple Development/{print $2; exit}')"
  [ -n "$APPLE_SIGNING_IDENTITY" ] || { echo "无可用签名证书，停手"; exit 1; }
  PATH="$HOME/.cargo/bin:$PATH" NODE_ARCHS=arm64 npx tauri build --target aarch64-apple-darwin
  ```
  （`cargo` 在 `~/.cargo/bin`，不在默认 PATH；身份从 keychain 现取，真名不落仓库）
- 为什么非签不可：adhoc 包在 TCC 里靠 cdhash 认身份，每次重打包 cdhash 变，
  屏幕录制/麦克风授权全部失效并重新弹窗（「隐私与安全性」里那行是残留旧记录）。
  用开发者证书后 csreq 认 `com.chatcode.app` + 证书，重打包授权不掉。
- 打完 `codesign -dvvv <app>` 自检：必须是 `Identifier=com.chatcode.app` +
  `Authority=Apple Development: …`，出现 `Signature=adhoc` 就是没签上，重来。
- 默认包用 `lipo -archs` 分别检查应用主程序和内置 Node，两者都应只输出 `arm64`。
- 打完只告诉用户新包路径，用户自己装。默认包在
  `src-tauri/target/aarch64-apple-darwin/release/bundle/macos/ChatCode.app`。
- 签名身份**不写进 `tauri.conf.json` / `package.json`**（会把开发者真名 + 证书 ID 提交进仓库）。

## 分发隐私与用户隔离
- 所有账号、订阅、API 密钥、SSH 主机及工作区只从当前用户的运行时配置读取。远程 Worker 默认关闭，仅在用户主动开启后使用执行端自己的账号。严禁内置开发者的私有配置、绝对目录、会话和记忆。
- Tauri 构建前检查资源清单和输入，Rust 编译通过仓库的 Cargo 配置映射个人路径。执行上方签名命令后必须运行 `npm run check:privacy`，其他架构用 `node scripts/privacy-check.mjs app "<应用路径>"`。保留本次 Cargo 构建缓存以核对内嵌资源。
- 检查失败或资源无法核对时不得交付、上传或公证。定位源头后修复并重新生成，禁止打印秘密或跳过检查。正常签名证书身份及公开服务地址可见，不得因此取消签名。

## 功能改动要过各家模型（重要）
- 只管 ChatCode 本身（本仓库）的功能改动；用 ChatCode 开发别的项目时不适用。
- ChatCode 每个功能改动，打包前都要用各厂商模型实测一遍：
  ```sh
  node sidecar/providers.e2e.mjs                                   # 默认一句「回 ok」冒烟
  PV_PROMPT="<能触发本次改动的一句话>" node sidecar/providers.e2e.mjs   # 验具体功能
  PV_ONLY=deepseek,codex node sidecar/providers.e2e.mjs            # 只重跑失败的几家
  ```
  要放开沙箱跑。覆盖本机配了 key 的厂商 + Claude + ChatGPT（登录了才跑）。
- 省 token：每家只用 smallFast 档（Claude 用 haiku），一家一轮，串行跑；prompt 要短，输出要短。
  一轮的底座开销约 1.2–3.8 万 input token（CLI 系统提示 + 工具定义），别多轮、别长输出。
  纯前端样式、文案改动不涉及模型调用的，可以只跑一次默认冒烟，或者跳过，但要在回复里说明。
- 欠费、限流（429）脚本会立即判失败并打印原因，这算厂商账户问题，不算功能回归；回复里写明哪家没测成。

## 产品介绍图出完就上传（重要）
- 用 `product-intro-pic` skill 出完一期图后**自动上传**，不用等用户开口：
  ```sh
  node scripts/publish-pics.mjs           # 传全部期(未改动的自动跳过)
  node scripts/publish-pics.mjs 13-功能特性横版   # 只传这一期
  node scripts/publish-pics.mjs drop chatcode/12-   # 标删一批(前缀匹配)
  ```
- 「上传」= 复制进本机 Obsidian 库 `~/Obsidian Vault/Obsidian Vault/chatcode/<期目录>/<文件>`
  （`scripts/obsidian-vault.mjs`，`OBSIDIAN_VAULT_DIR` 可覆盖），Fast Note Sync 插件同步到 NAS 和手机。
  Mac 上 Obsidian 得开着才会同步。2026-09-14 之前是经 public-services 的 `/api/vault` 传到 tt center，
  知识库搬到 Obsidian 后废弃，`vault.mjs` 和登录凭据都不要了。
  **前缀只留一层 `chatcode/`**，和 tt-center-app 的 `publish-apk.mjs`（`packages/tt-center-app/`）同一套。
- 增量靠 `out/.published.json` 记 `mtime:size`，跟着产物走、在 `.gitignore` 里。
  图改了重跑即可，不会全量重传。

## 项目记忆跨电脑同步
- 记忆 tab 的「跨电脑同步…」：把记忆并进 `<根目录>/<项目名>/`，再往项目
  `.claude/settings.local.json` 写 Claude Code 原生的 `autoMemoryDirectory`（`src/memory.ts` 的 `syncMemoryTo`）。
  ChatCode 和终端里的 `claude` 都读这个设置，记忆直接落进同步盘，传到别的电脑靠同步盘（Obsidian 库 / iCloud / Dropbox）。
- 根目录每台电脑各存 localStorage；项目名默认取 git origin 仓库名，两台电脑填同一个名字就共用一份。
- `settings.local.json` 里是本机路径，必须在 `.gitignore` 里，`syncMemoryTo` 会补。
- 改了位置后 `memoryDirFor` 那条默认路径就不对了：面板走 `resolveMemoryDir`，气泡认引用走 `useCustomMemoryDir`。
- 记忆文件本身就是带 frontmatter 的 md，正文里的 `[[xxx]]` 正好是 Obsidian 双链，不用转换。
- 2026-10 以前用软链 + launchd 每小时搬（`jkj-obsidian/link-memory.sh`），launchd 进不了 `~/Downloads` 静默失败，已废弃；
  `scripts/publish-memory.mjs` 的镜像（库里 `memory/<项目名>/`）也一并删了。

## 架构速记
- 前端 Tauri webview（`src/`）连 `ws://127.0.0.1:PORT`（开发 8975 / 打包 8976）。
- 后端 sidecar（`sidecar/server.mjs`）：每会话一个 SDK `query`，走 `@anthropic-ai/claude-agent-sdk`。
  打包版被 esbuild 打进 `src-tauri/resources/sidecar.mjs`（**注释会被剥掉**，别 grep 注释验证 bundle）。
- 用量条数据源：sidecar 的 `usageProbe`（无 prompt 常驻 query）读 SDK `/api/oauth/usage`，
  取 `five_hour` / `seven_day` 的 `utilization`。空闲会话的 GET 会回退到旧响应头快照（偏低），**只认探针**。
- 原生能力（文件选择器等）走 `src-tauri/src/main.rs` 的 `#[tauri::command]`。
  阻塞型对话框（`blocking_pick_folder`）必须放 `async` + `spawn_blocking`，否则主线程自死锁卡死。
