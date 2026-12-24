---
name: project-two-macs-memory-split
description: chatcode 在两台 Mac 上开发，项目记忆只在另一台上有；本机跑 publish-memory.mjs 会把库里的记忆镜像删光
metadata:
  node_type: memory
  type: project
  originSessionId: aa353fe1-f71a-44aa-ad40-2580d99e031d
  modified: 2026-09-27T02:50:56.061Z
---

chatcode 在两台 Mac 上交替开发：本机 `Tous-MacBook-Pro`（提交人 Tou），另一台提交人 dengteng <dengtengly@qq.com>。
Obsidian 库（本机路径 `~/Obsidian Vault/Obsidian Vault`）经 Fast Note Sync 在两台之间同步。

截至 2026-09-27，库里 `memory/chatcode/` 的 8 条记忆是 2026-09-16 从 dengteng 那台发布的；
本机 `~/.claude/projects/-Users-tou-Downloads-projects-private-chatcode/memory/` 自 09-02 建立后一直是空的。

**Why:** `scripts/publish-memory.mjs` 是镜像语义（本地没有的，库里就删）。它只看本机目录，
在记忆少的那台机器上跑，会把另一台发布的记忆当成"已删"清掉，再同步到所有设备。

**How to apply:** 在本机不要直接运行 `publish-memory.mjs`（`--dry` 可以）。要同步记忆，
先确认本机记忆目录是完整的那份，或者等脚本改成多机安全再用。相关设计讨论见 [[project-cross-machine-memory-sync]]。
