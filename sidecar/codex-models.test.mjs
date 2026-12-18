// 自检:ChatGPT 菜单以账号 model/list 为准 —— 远程清单只补信息,不能加账号用不了的模型。
// 跑法: node sidecar/codex-models.test.mjs
import assert from "node:assert";
import { resolvedProvider, setCodexModels } from "./providers.mjs";

const catalog = { codex: [
  { value: "codex/gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", contextWindow: 922000 },
  { value: "codex/gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6 Luna", contextWindow: 400000 },
] };
const ids = () => resolvedProvider("codex", { modelCatalog: catalog }).models.map((m) => m.model);

// 还没读到账号:内置表 + 清单照旧
assert.ok(ids().includes("gpt-6.3-astra"));

// Free 账号只开 Luna 两个
setCodexModels([
  { value: "codex/gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6 Luna", provider: "codex" },
  { value: "codex/gpt-5.6-luna", model: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", provider: "codex" },
]);
assert.deepStrictEqual(ids().sort(), ["gpt-5.6-luna", "gpt-6-luna"]);
// 清单的信息仍补进账号有的那条
assert.strictEqual(resolvedProvider("codex", { modelCatalog: catalog }).models.find((m) => m.model === "gpt-6-luna").contextWindow, 400000);
console.log("PASS: codex 菜单只留账号可用模型");
