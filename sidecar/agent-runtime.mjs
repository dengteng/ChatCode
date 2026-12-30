import { z } from "zod";
import { projectQuery } from "./project-runtime.mjs";
import { createSdkMcpServer, tool, query } from "@anthropic-ai/claude-agent-sdk";
import { codexQuery, readCodexAccount } from "./codex-agent.mjs";
import { isCodex, projectHost, envForModel, providerOf, modelArg, routeAvailable, resolvedProvider } from "./providers.mjs";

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
  if (projectHost(model)) return {id: "remote-project", start: projectQuery};
  return isCodex(model) ? codex : claude;
}



// Legacy clients only recognize plain Codex ids. Other routes preserve the
// full provider/model pair, including slashes in custom model names.
export function createProjectRuntime({ loadSettings, catalog, agentEnv, executable }) {
  return {
    async discover(env) {
      const [subscription, rows] = await Promise.all([
        codex.discover(env).catch(() => null), catalog(),
      ]);
      const settings = loadSettings();
      const models = [];
      const providers = new Map();
      for (const row of [...(subscription?.models || []), ...rows]) {
        const id = providerOf(row.value);
        if (!routeAvailable(row.value, settings)) continue;
        if (!providers.has(id)) providers.set(id, resolvedProvider(id, settings));
        const provider = providers.get(id);
        const native = id === "codex";
        const model = native ? row.model : "~" + Buffer.from(row.value).toString("base64url");
        const raw = native ? row.model : row.resolvedModel || modelArg(row.value);
        models.push({ model, raw, channel: native ? "ChatGPT" : provider.label || id,
          displayName: row.displayName || raw,
          contextWindow: row.contextWindow,
          vision: row.vision ?? provider.vision ?? (native || id === "claude" || id === "gemini"),
          supportedEffortLevels: row.supportedEffortLevels ?? (id === "openai" ? ["low","medium","high"] : undefined),
        });
      }
      if (!models.length) throw Error("远端没有已启用的模型，请检查渠道配置和登录状态");
      return { runtime: "worker", models };
    },
    validate(model) {
      const value = model.startsWith("~") ? Buffer.from(model.slice(1), "base64url").toString() : "codex/" + model;
      const settings = loadSettings();
      if (!routeAvailable(value, settings)) throw Error("远程渠道已停用，请重新选择模型");
      return { settings, value };
    },
    start({ prompt, options }) {
      const { settings, value } = this.validate(options.model);
      if (providerOf(value) === "codex") return codexQuery({ prompt, options });
      const shell = tool("project_shell", "Run a shell command in the client project after client approval",
        { command: z.string().min(1).max(32768) }, async ({ command }) => {
          const result = await options.projectTool(command);
          return { isError: !result.success, content: [{ type: "text", text: result.text }] };
        });
      const env = agentEnv({ ...envForModel(value, settings), CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        ENABLE_TOOL_SEARCH: "false" });
      const model = modelArg(value);
      // Avoid passing client text through CLI slash command dispatch.
      async function* messages() {
        for await (const input of prompt) {
          const content = input.message.content;
          if (content[0]?.text?.trimStart().startsWith("/") && content[0].text !== "/compact")
            content.unshift({ type: "text", text: "User request:" });
          yield input;
        }
      }
      const sdk = query({ prompt: messages(), options: {
        cwd: options.cwd, env, persistSession: false, includePartialMessages: true,
        ...(model !== "default" && { model }), ...(executable && { pathToClaudeCodeExecutable: executable }),
        tools: [], skills: [], settingSources: [], strictMcpConfig: true,
        mcpServers: { client: createSdkMcpServer({ name: "client", tools: [shell] }) },
        allowedTools: ["mcp__client__project_shell"], permissionMode: "dontAsk",
        // The MCP handler always requests approval on the client before running anything.
        systemPrompt: "You are ChatCode. Use mcp__client__project_shell for all project operations. Respect denials. " + options.systemPrompt.append,
      } });
      return {
        async *[Symbol.asyncIterator]() {
          // Keep SDK diagnostics and credential-bearing error details off the wire.
          const token = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN;
          try {
            for await (const event of sdk) {
              if (event.type === "system" && event.subtype === "init") {
                yield { type:"system", subtype:"init", session_id:event.session_id, model:event.model,
                  tools:["mcp__client__project_shell"] };
              } else if (["assistant","user","stream_event","result"].includes(event.type) ||
                         (event.type === "system" && ["compact_boundary","status"].includes(event.subtype))) {
                yield token ? JSON.parse(JSON.stringify(event, (_, v) =>
                  typeof v === "string" ? v.replaceAll(token, "[redacted]") : v)) : event;
              }
            }
          } catch {
            throw Error("远程模型进程异常，请检查执行端的渠道配置和登录状态");
          }
        },
        close: () => sdk.close(),
        applyFlagSettings: flags => flags.effortLevel && ["claude","openai"].includes(providerOf(value))
          ? sdk.applyFlagSettings(flags) : undefined,
        getContextUsage: async () => sdk.getContextUsage().catch(() => undefined),
      };
    },
  };
}

export const workerRuntime = codex;
