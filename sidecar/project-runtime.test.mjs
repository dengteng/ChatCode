import assert from "node:assert/strict";
import fs from "node:fs";
import { createWorker, workerTransport } from "./remote-worker.mjs";
import { executeLocal, projectQuery, projectCommitText, openProject } from "./project-runtime.mjs";
import { modelArg, providerOf, routeAvailable } from "./providers.mjs";
import { createProjectRuntime, runtimeFor } from "./agent-runtime.mjs";

const root = fs.mkdtempSync("/tmp/cc-project-");
const cwd = root + "/client";
const env = { ...process.env, PATH: root + ":" + process.env.PATH };
fs.mkdirSync(cwd);
fs.writeFileSync(root + "/ssh", '#!/bin/sh\nexec /usr/bin/nc -U "' + root + '/worker/agent.sock"\n', {
  mode: 0o700,
});
const connect = () => workerTransport({ host: "test" }, env);
const deepseek = process.argv.includes("--deepseek");
const real = deepseek || process.argv.includes("--real");
const fake = {
  discover: async () => ({ models: [{ model: "gpt-test" }] }),
  start({ options, prompt }) {
    assert.notEqual(options.cwd, cwd);
    return {
      applyFlagSettings: async () => {},
      async *[Symbol.asyncIterator]() {
        for await (const msg of prompt) {
          if (msg.message.content[0].text === "diff") {
            yield { type: "assistant", message: { content: [{ type: "text", text: "修改标题" }] } };
            yield { type: "result", is_error: false };
            continue;
          }
          const r = await options.projectTool(msg.message.content[0].text);
          yield { type: "result", result: r.text, is_error: !r.success };
        }
      },
    };
  },
};
function deepSeekRuntime() {
  const settings = JSON.parse(fs.readFileSync(process.env.HOME + "/.ChatCode/settings.json"));
  const row = { value: "deepseek/deepseek-flash", model: "deepseek-flash" };
  return createProjectRuntime({ loadSettings: () => settings, catalog: async () => [row],
    agentEnv: overrides => ({ HOME: process.env.HOME, PATH: process.env.PATH, ...overrides }) });
}
const worker = createWorker(root, process.env, deepseek ? deepSeekRuntime() : real ? undefined : fake);
const timer = setTimeout(() => {
  throw Error("timeout");
}, 60000);
try {
  await worker.enable();
  const link = await openProject(connect);
  const model = (deepseek ? link.info.models.find(m => m.channel === "DeepSeek") : link.info.models[0]).model;
  link.close();
  const value = "worker:test/" + model;
  assert.equal(providerOf(value), "worker:test");
  assert.equal(modelArg(value), model);
  assert.equal(runtimeFor(value).start, projectQuery);
  assert(!routeAvailable(value, {}));
  assert(routeAvailable(value, { sshHosts: [{ id: "test" }] }));
  const options = {
    cwd,
    model,
    connect,
    systemPrompt: { append: "Use project_shell." },
    localEnv: { PATH: "/bin:/usr/bin" },
    canUseTool: async (_, input) => ({
      behavior: ["printf LOCAL > check.txt", "cat check.txt"].includes(input.command) ? "allow" : "deny",
    }),
  };
  const aborted = new AbortController();
  aborted.abort();
  assert(!(await executeLocal("printf LOCAL > check.txt", options, aborted.signal)).success);
  assert(!fs.existsSync(cwd + "/check.txt"));
  const inputs = real
    ? [
        "Use project_shell to run exactly: printf LOCAL > check.txt",
        "Use project_shell to run exactly: cat check.txt . Omit the final period from the command. Reply only with its output.",
      ]
    : ["printf LOCAL > check.txt", "cat check.txt", "touch denied"];
  const prompt = inputs.map((text) => ({ message: { content: [{ type: "text", text }] } }));
  const results = [];
  for await (const event of projectQuery({ prompt, options })) if (event.type === "result") results.push(event);
  assert.equal(results.length, inputs.length);
  assert.equal(fs.readFileSync(cwd + "/check.txt", "utf8"), "LOCAL");
  assert(!fs.existsSync(root + "/worker/check.txt"));
  assert.match(results[1].result, /LOCAL/);
  if (!real) assert(results[2].is_error);
  assert(!fs.existsSync(cwd + "/denied"));
  if (!real) {
    assert.equal(await projectCommitText(connect, model, "diff"), "修改标题");
    await assert.rejects(projectCommitText(connect, model, "diff", "unexpected"), /身份/);
    await assert.rejects(projectCommitText(connect, model, "touch forbidden"), /计划模式/);
    let sent = 0;
    const blocked = projectQuery({
      prompt: [{ message: { content: [{ type: "text", text: "touch forbidden" }] } }],
      options: {
        ...options,
        canUseTool: async () => {
          sent++;
          await blocked.interrupt();
          return { behavior: "allow" };
        },
      },
    });
    const events = [];
    for await (const event of blocked) events.push(event);
    assert.equal(sent, 1);
    assert(events.at(-1).aborted);
    assert(!fs.existsSync(cwd + "/forbidden"));
  }
  console.log("project tool bridge OK", deepseek ? "real DeepSeek" : real ? "real Codex" : "mock");
} finally {
  clearTimeout(timer);
  worker.disable(true);
  fs.rmSync(root, { recursive: true, force: true });
}
