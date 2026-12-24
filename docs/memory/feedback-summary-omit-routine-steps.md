---
name: feedback-summary-omit-routine-steps
description: 小结/commit 文案只写改了什么，不写补自检、测试通过、已打包
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 12591878-b0c3-4531-adf5-52e8f8272544
  modified: 2026-08-30T14:29:17.301Z
---

写「本轮小结」和 commit message 时，只描述**这轮实际改了什么**。不要写「并补自检」「测试通过」「已签名打包」这类词。

**Why:** 这些是每轮任务的必做动作（见项目 CLAUDE.md 的打包规矩、以及自检双轨惯例），每条小结都带一遍等于零信息量，还挤掉了真正该看的那句改动描述。用户 2026-08-30 在提交弹窗里圈出「并补自检，已签名打包」明确指出。

**How to apply:** 「AskUser 卡选题标签改 sticky 钉顶，标签/选项迁 btnPress。」← 这样。
不要「…迁 btnPress 并补自检，已签名打包。」
打包产物路径仍要在**正文**里告诉用户（那是用户要的信息），只是不进小结/commit 标题。
