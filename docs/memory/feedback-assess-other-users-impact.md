---
name: feedback-assess-other-users-impact
description: "ChatCode 的每个改动都要先评估对普通用户的影响,别把开发机的环境当成用户的环境"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: a3ef1b00-ef96-42bb-84b0-9c66eb2ca869
  modified: 2026-09-16T09:40:26.771Z
---

ChatCode 是发给别人用的产品,不是主人的私人工具。**任何改动都要先答一句「别人那儿会怎样」**。

主人明确点名过的两个假设不成立:用户**可能没装 Claude Code,也可能没装 Obsidian**。
同理还有:没有开发者证书、没有 Xcode、没有 `~/.cargo`、不在中国大陆、没有 GitHub 账号。

**Why:** 开发机装满了工具链,主人自己的路径(`~/Documents/Obsidian Vault`、
`~/.claude/projects/…/memory`)在别人机器上根本不存在。把这些当默认存在,轻则功能静默不工作,
重则报错吓人或崩掉界面。

**How to apply:**
- 分清**仓库脚本**和**产品功能**:`scripts/*.mjs` 不进 app 包(`tauri.conf.json` 的 `resources`
  只有 `sidecar.mjs` / `node` / `npm`),只有主人 clone 仓库才跑得到,对用户零影响 —— 这类不用纠结。
  动 `src/` `sidecar/` `src-tauri/` 才是动产品。
- 依赖外部环境的功能一律给空态,别报错:目录不存在就显示「还没有」,命令跑不起来就把原话摆出来
  (见 [[project-git-broken-vs-not-repo]] 那次的教训)。
- 交付时主动说一句这改动对其他用户是什么效果,别等主人问。
