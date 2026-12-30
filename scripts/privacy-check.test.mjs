import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect, scan } from "./privacy-check.mjs";

const secret = "sk-" + "a".repeat(40);
const reject = (file, text = "") => assert.throws(() => inspect(file, Buffer.from(text)), error =>
  error.message.includes("隐私检查") && !error.message.includes(secret));
for (const file of ["public/.env.local", "dist/docs/memory/x.md", "dist/.ssh/config",
  "resources/auth.json", "dist/sessions/x.json", "dist/app.js.map", "resources/settings.json",
  "Contents/Resources/.ChatCode/index.json", "dist/authorized_keys"]) reject(file);
for (const value of [secret, "test@example.com".replace("example", "icloud"),
  "/Users/sample/Library/test", "-----BEGIN OPENSSH PRIVATE KEY-----\n" + "x".repeat(30),
  "ssh-ed25519 AAAA" + "x".repeat(40), '{"apiKey":"abcdef123456"}',
  "---\nname: test\ndescription: test\ntype: project\n---"]) reject("dist/app.js", value);
reject("resources/npm/node_modules/test/README.md", secret);
reject("resources/node", secret);
reject("dist/index.js", "test@example.org");
reject("dist/data.json", '{"sshHosts":[{"host":"example.org"}]}');
inspect("config.json", Buffer.from("icons/128x128@2x.png"));
inspect("dist/index.js", Buffer.from("https://example.com/api/public/model-catalog"));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-check-"));
try {
  fs.symlinkSync(dir, path.join(dir, "redirect"));
  assert.throws(() => scan(dir), /符号链接/);
} finally {
  fs.rmSync(dir, { recursive: true });
}
console.log("隐私检查用例通过");
