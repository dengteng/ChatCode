#!/usr/bin/env node
// 权限档位默认值的自检。
// 症状:~/.claude/settings.json 设了 defaultMode: "auto",ChatCode 新会话全是 auto;
// 用 DeepSeek 等第三方模型时 auto 的安全检查跑不起来,Bash 全被拦。
// 修法:新会话默认「全部放行」(default + autoApprove);档位显式进 options(含 "default"),
// 不让 settings 的 defaultMode 盖掉;第三方模型起成 auto 时降成「逐条审批」并发提示。
//
// 跑法:node scripts/perm-default.check.mjs
import { readFileSync } from "node:fs";
import assert from "node:assert";

const S = readFileSync("sidecar/server.mjs", "utf8");
const create = S.slice(S.indexOf('case "create_session"'), S.indexOf('case "preview_snapshot"'));

// 1. 新会话默认全部放行,并广播给前端
assert.ok(/permMode: "default", autoApprove: true/.test(create), "新会话要默认 permMode default + autoApprove");
assert.ok(/broadcast\(\{ type: "auto_approve", sessionId: id, on: true \}\)/.test(create), "新会话要广播 auto_approve,不然档位选择器不知道");

// 2. "default" 也显式传,不被 settings.defaultMode 盖掉
assert.ok(!/permMode !== "default" \? \{ permissionMode/.test(S), "permMode 为 default 时又不传了,settings 的 defaultMode 会盖掉它");
assert.ok(/idxEntry\?\.permMode \? \{ permissionMode: thirdParty && idxEntry\.permMode === "auto" \? "default"/.test(S), "第三方模型启动时不能带 auto");

// 3. CLI 仍报 auto(settings 生效)时降级 + 提示,且在广播 perm_mode 之前
const init = S.indexOf('if (thirdParty && msg.permissionMode === "auto")');
assert.ok(init > -1, "init 里缺第三方 auto 降级");
assert.ok(init < S.indexOf("if (msg.permissionMode) {"), "降级要在广播 perm_mode 之前,不然界面先显示 auto");
assert.ok(/q\.setPermissionMode\("default"\)/.test(S.slice(init, init + 600)), "降级要真的 setPermissionMode");
assert.ok(/const thirdParty = !!provEnv\.ANTHROPIC_BASE_URL;/.test(S), "第三方判定要跟 provEnv 一致");

console.log("✓ perm-default: 新会话全部放行;第三方模型不跑 auto");
