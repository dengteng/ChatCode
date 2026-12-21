import type { ContextUsage } from "../types";

type Category = ContextUsage["categories"][number];

// 旧版 CLI 只有英文名和 isDeferred；新版优先用稳定的 kind 和 id。
const labels: Record<string, [string, string]> = {
  system_prompt: ["System prompt", "系统提示"], system_tools: ["System tools", "内置工具"],
  mcp_tools: ["MCP tools", "MCP 工具"], mcp_instructions: ["MCP server instructions", "MCP 服务说明"],
  mcp_tools_deferred: ["MCP tools (deferred)", "MCP 工具"], system_tools_deferred: ["System tools (deferred)", "内置工具"],
  custom_agents: ["Custom agents", "自定义智能体"], memory_files: ["Memory files", "记忆文件"],
  skills: ["Skills", "技能"], messages: ["Messages", "对话消息"], free_space: ["Free space", "剩余空间"],
  autocompact_buffer: ["Autocompact buffer", "自动压缩预留"], compact_buffer: ["Compact buffer", "压缩预留"],
  cached_input: ["Cached input", "缓存命中输入"], uncached_input: ["Uncached input", "未命中缓存的输入"],
};
const ids = new Map(Object.entries(labels).map(([id, [name]]) => [name, id]));

function classify(c: Category) {
  const id = c.id || ids.get(c.name) || "";
  const kind = c.kind ?? (c.isDeferred || id.endsWith("_deferred") ? "deferred" :
    id === "free_space" ? "free" : id.endsWith("_buffer") ? "buffer" : "used");
  return { ...c, kind, zh: labels[id]?.[1] ?? c.name };
}

export function contextRows(data: ContextUsage) {
  const all = data.categories.map(classify)
    .filter(c => c.tokens > 0 || c.kind === "free")
    .sort((a, b) => b.tokens - a.tokens);
  return {
    rows: all.filter(c => c.kind !== "deferred"),
    deferred: all.filter(c => c.kind === "deferred"),
  };
}

export function contextPercent(tokens: number, windowSize: number) {
  const pct = windowSize > 0 ? tokens / windowSize * 100 : 0;
  return pct > 0 && pct < 0.1 ? "<0.1%" : `${Number(pct.toFixed(1))}%`;
}
