// prosePaths 自检。跑法(零新依赖):
//   npx esbuild src/lib/prosepath.check.ts --bundle --format=esm | node --input-type=module
import { decodeMarkdownPath, fileReferencePath, prosePaths, spacedPath } from "./prosepath";

// 和 Chat.tsx 的 proseOk 同形:绝对路径看首段,相对路径看扩展名
const ok = (raw: string) => /^~\//.test(raw) || (raw.startsWith("/") ? /^\/(Users|tmp)\//.test(raw) : /\.(ts|tsx|md|dmg|app)$/.test(raw));
const eq = (text: string, want: unknown, name: string) => {
  const [g, w] = [JSON.stringify(prosePaths(text, ok)), JSON.stringify(want)];
  if (g !== w) throw new Error(`✗ ${name}\n  got : ${g}\n  want: ${w}`);
  console.log(`✓ ${name}`);
};
const P = (path: string) => ({ path });

eq("公证包已经打好：/Users/a/Luna/Luna.dmg", ["公证包已经打好：", P("/Users/a/Luna/Luna.dmg")], "全角冒号后的绝对路径");
eq("包在 /Users/a/Luna.dmg。装一下", ["包在 ", P("/Users/a/Luna.dmg"), "。装一下"], "全角句号是边界");
eq("见 /Users/a/Luna.dmg已生成", ["见 ", P("/Users/a/Luna.dmg"), "已生成"], "扩展名后紧跟的中文切回正文");
eq("档案在 ~/Vault/关于我.md.", ["档案在 ", P("~/Vault/关于我.md"), "."], "中文文件名保留,句尾点剥掉");
eq("改动在 src/lib/a.ts 和 docs/b.md", ["改动在 ", P("src/lib/a.ts"), " 和 ", P("docs/b.md")], "带斜杠的相对路径");
eq("TCP/IP 和/或 A/B、/api/v1/users", ["TCP/IP 和/或 A/B、/api/v1/users"], "斜杠词与 API 路由不认");
eq("打开 localhost:8080/tmp/a.md 看", ["打开 localhost:8080/tmp/a.md 看"], "URL 里的路径段不认");
eq("Node.js 和 README.md", ["Node.js 和 README.md"], "裸文件名不认");

const exportPath = "/tmp/UniPat_候选采集场景.xlsx";
for (const [href, expected] of [
  [encodeURI(exportPath), exportPath],
  ["/tmp/a%2520b.xlsx", "/tmp/a%20b.xlsx"],
  ["/tmp/100%.xlsx", "/tmp/100%.xlsx"],
]) {
  if (decodeMarkdownPath(href) !== expected) throw new Error(`路径解码错误: ${href}`);
}

const ref = "/Users/a/chatcode/docs/memory/project-two-macs-memory-split.md";
for (const value of [ref, ref + ":11", ref + ":11:3"]) {
  if (fileReferencePath(value, (p) => p.endsWith(".md")) !== ref) {
    throw new Error("File reference lost its full filename");
  }
}

const bundle = "bench/out/DT Docs.app";
eq(`新版：${bundle}。`, ["新版：", P(bundle), "。"], "相对路径中的空格和 app 后缀");
eq(`${bundle}\n${bundle}\n`, [P(bundle), "\n", P(bundle), "\n"], "逐行处理并保留尾换行");
eq("/tmp/My  Cool File.md", [P("/tmp/My  Cool File.md")], "连续空格不折叠");
eq("~/Obsidian Vault/关于我.md", [P("~/Obsidian Vault/关于我.md")], "带空格的目录");
eq("/tmp/a.md /tmp/b.md", [P("/tmp/a.md"), " ", P("/tmp/b.md")], "相邻绝对路径不合并");
eq("src/a.ts docs/b.md", [P("src/a.ts"), " ", P("docs/b.md")], "相邻相对路径不合并");
for (const [text, head, want] of [[bundle + "\n", "bench/out/DT", bundle], ["/bin/ls -la", "/bin/ls", "/bin/ls"], ["/tmp/foo /tmp/bar", "/tmp/foo", "/tmp/foo"]]) {
  if (spacedPath(text, 0, head, ok) !== want) throw Error(text);
}
eq("bench/My Folder/DT Docs.app", [P("bench/My Folder/DT Docs.app")], "多层带空格的路径");
