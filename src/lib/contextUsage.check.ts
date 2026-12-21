// npx esbuild src/lib/contextUsage.check.ts --bundle --format=esm | node --input-type=module
import { contextPercent, contextRows } from "./contextUsage";
import type { ContextUsage } from "../types";

const data: ContextUsage = {
  totalTokens: 367000, maxTokens: 367000, rawMaxTokens: 400000, percentage: 92,
  isAutoCompactEnabled: true, mcpTools: [], memoryFiles: [],
  categories: [
    { id: "free_space", name: "Free space", kind: "free", tokens: 0 },
    { name: "MCP tools (deferred)", tokens: 285200, isDeferred: true },
    { id: "autocompact_buffer", name: "Reserve", kind: "buffer", tokens: 33000 },
    { id: "system_tools_deferred", name: "Tools on demand", kind: "deferred", tokens: 22800 },
    { id: "messages", name: "Messages", tokens: 333600 },
    { name: "System tools", tokens: 33400 },
    { name: "Skills", tokens: 0 },
  ],
};

const { rows, deferred } = contextRows(data);
function check(ok: boolean, what: string) {
  if (!ok) throw new Error(what);
  console.log("✓", what);
}
check(rows.map(c => c.zh).join(",") === "对话消息,内置工具,自动压缩预留,剩余空间", "按占比排序并保留 0% 剩余空间");
check(deferred.map(c => c.tokens).join(",") === "285200,22800", "兼容新旧两种延迟加载标记");
check(rows.reduce((n,c) => n + (c.kind === "used" ? c.tokens : 0), 0) === data.totalTokens, "预留和按需加载不占已用量");
check(contextPercent(rows[0].tokens, data.rawMaxTokens!) === "83.4%", "按完整窗口计算");
check(contextPercent(1, 400000) === "<0.1%" && contextPercent(0, 400000) === "0%", "区分少量和零占用");
