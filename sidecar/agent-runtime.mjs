import { projectQuery } from "./project-runtime.mjs";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { codexQuery, readCodexAccount } from "./codex-agent.mjs";
import { isCodex, projectHost } from "./providers.mjs";

// Both engines expose an async SDK event stream and interactive controls.
// Only advertise remote engines with a verified account/model discovery path.
const codex = {
  id: "codex",
  start: codexQuery,
  async discover(env) {
    const account = await readCodexAccount({ env });
    if (!account.subscription) throw new Error("请在执行端用 ChatGPT 登录 Codex");
    if (!account.models?.length) throw new Error("Codex 未返回可用模型");
    return { runtime: this.id, models: account.models, method: account.method,
      capabilities: ["stream", "resume", "interrupt", "approval", "compact"] };
  },
};
const claude = { id: "claude", start: query };

export function runtimeFor(model) {
  if (projectHost(model)) return {id: "remote-codex", start: projectQuery};
  return isCodex(model) ? codex : claude;
}

export const workerRuntime = codex;
