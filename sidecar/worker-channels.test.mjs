import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createProjectRuntime } from "./agent-runtime.mjs";
import { extraModels, envForModel, setProxyPort } from "./providers.mjs";

const settings = { providerKeys: { deepseek: randomUUID() }, channels: {},
  channelPrefs: { deepseek: { hidden: ["deepseek/deepseek-v4-pro"] }, codex: { active: false } } };
for (const transport of ["anthropic", "openai"]) {
  const id = "ch-" + randomUUID();
  settings.providerKeys[id] = randomUUID();
  settings.channels[id] = { label: transport, transport, active: true, baseUrl: "https://example.invalid",
    models: [{ model: "example/vendor/model", selected: true }, { model: "disabled", selected: false }] };
}
setProxyPort(12345);
const runtime = createProjectRuntime({ loadSettings: () => settings,
  catalog: async () => [{ value: "claude-test" }, ...extraModels(settings)] });
const { models } = await runtime.discover({ PATH: "", HOME: "/nonexistent" });
assert(models.some(m => m.raw === "claude-test"));
assert(models.some(m => m.raw === "deepseek-flash"));
assert(!models.some(m => ["disabled", "deepseek-v4-pro"].includes(m.raw)));
const routes = models.filter(m => m.raw === "example/vendor/model");
assert.equal(new Set(routes.map(m => m.model)).size, 2);
for (const row of routes) {
  const { value } = runtime.validate(row.model);
  const id = value.split("/")[0];
  const env = envForModel(value, settings);
  assert.equal(env.ANTHROPIC_MODEL, row.raw);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, settings.providerKeys[id]);
  assert.equal(env.ANTHROPIC_BASE_URL, row.channel === "openai" ? "http://127.0.0.1:12345/" + id : "https://example.invalid");
  settings.channels[id].active = false;
  assert.throws(() => runtime.validate(row.model));
}
for (const secret of [...Object.values(settings.providerKeys), "example.invalid"]) assert(!JSON.stringify(models).includes(secret));
console.log("Worker channel routing and isolation OK");

const { projectMenuModels } = await import("./providers.mjs");
const ids = ["gpt-6-astra","gpt-6.3-astra","gpt-6.3-astra","gpt-6.2-sol","gpt-6-sol","~a","~b","~a"];
assert.deepEqual(projectMenuModels(ids.map(model => ({model}))).map(m=>m.model),
  ["gpt-6.3-astra","gpt-6.2-sol","~a","~b"]);
