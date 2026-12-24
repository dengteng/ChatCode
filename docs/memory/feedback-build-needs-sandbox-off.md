---
name: build-needs-sandbox-off
description: npx tauri build 必须放开我的执行沙箱跑，否则 codesign 连不上 Apple 时间戳服务
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 5caec03b-cfdd-410b-bed2-47d681901af2
  modified: 2026-09-24T08:10:03.146Z
---

跑 CLAUDE.md 里那条 `npx tauri build` 打包命令时，**必须带 `dangerouslyDisableSandbox: true`**。

**Why:** 沙箱会挡掉 `codesign --timestamp` 到 `timestamp.apple.com` 的 **HTTPS** 请求
（HTTP 通、HTTPS 返回 000，很容易误判成网络或证书问题）。表现是
`scripts/fetch-node.sh` 里那段给内置 node 签名时死掉：

```
src-tauri/resources/node: The timestamp service is not available.
```

脚本开头是 `set -e`，所以直接带崩整个 `beforeBuildCommand`，报错长这样：

```
beforeBuildCommand `npm run build && npm run build:sidecar && npm run fetch:node` failed with exit code 1
```

**How to apply:** 直接用 `dangerouslyDisableSandbox: true` 起构建。构建本来就要访问 Apple
签名服务，这不是越权。验证是不是这个原因，用同一个拷贝分别在有/无沙箱下跑一次
`codesign --force --options runtime --timestamp --sign "<身份>" <副本>` —— 放开沙箱那次会成功。
注意别拿真文件试，用 `cp` 出来的副本。

**另一个坑：别用 `| tee` 接构建输出。** 管道的退出码取的是 `tee` 的，构建失败也会报 exit 0，
后台任务通知会谎报成功。写成 `... > /tmp/cc-build.log 2>&1; echo "BUILD_EXIT=$?"`。
