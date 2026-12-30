import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { clash, mappings, probe } from "./devices.mjs";
import assert from "node:assert/strict";
const dir = fs.mkdtempSync("/tmp/cc-proxy-");
const key = randomBytes(24).toString("hex");
const host = { socksPort: "1080", httpPort: "1081", port: "2222" };
assert.throws(() => mappings({ ...host, socksPort: host.port }));
assert.throws(() => clash(host, "invalid"));
assert.deepEqual(
  clash(host, key).proxies.map((p) => p.port),
  [1080, 1081],
);
try {
  fs.writeFileSync(dir + "/password", key, { mode: 0o600 });
  const src = fs.readFileSync(new URL("./device-proxy.cjs", import.meta.url), "utf8");
  fs.writeFileSync(
    dir + "/proxy.cjs",
    src.replace(
      /service\.listen\([\s\S]*$/,
      "service.listen(0,'127.0.0.1',()=>console.log(service.address().port))",
    ),
  );
  for (const kind of ["http", "socks"]) {
    const child = spawn(process.execPath, [dir + "/proxy.cjs", kind], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const port = Number(
        await Promise.race([once(child.stdout, "data").then((r) => r[0]), wait(3000, 0, { ref: false })]),
      );
      assert(port && (await probe(kind, port)));
      function curl(host, secret) {
        const scheme = kind === "http" ? "http" : "socks5h";
        return spawnSync(
          "/usr/bin/curl",
          [
            "-q",
            "--max-time",
            "10",
            "--noproxy",
            "",
            "-sS",
            "-x",
            scheme + "://127.0.0.1:" + port,
            "-K",
            "-",
            "-o",
            "/dev/null",
            "-w",
            "%{http_code}",
            host,
          ],
          { encoding: "utf8", input: 'proxy-user = "proxy:' + secret + '"\n' },
        );
      }
      assert.notEqual(curl("https://example.com", "wrong").status, 0);
      assert.notEqual(curl("https://127.0.0.1", key).status, 0);
      if (process.argv.includes("--live")) {
        for (const url of ["https://example.com", "http://example.com"]) {
          const r = curl(url, key);
          assert.equal(r.stdout, "200", r.stderr);
        }
      }
      console.log(kind, "proxy checks ok");
    } finally {
      child.kill();
    }
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
