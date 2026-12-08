// 设置页 Skills / 插件 / MCP 列表的「近30天使用N次」。
// 数据源是 Claude Code 自己写的会话转录(~/.claude/projects/**/*.jsonl):ChatCode 和终端里的 claude 都写这里,
// 不用另记一份,装上就有历史数据。
// 一轮 = 一条真人发的 user 消息到下一条之间;这一轮里 agent 调过某个 skill / MCP / 插件,或用户自己输入 /xxx 触发了 skill,
// 算一次(同一轮用多次也只算一次)。
// 这里只吐每轮用到的原始键,名字怎么对到列表行由前端算(插件要把 skill / MCP / agent 三类合并去重,只能按轮做)。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const DAY = 86400e3;
export const WINDOW_DAYS = 30;

// 键:s:<skill 名>  m:<MCP 服务段,即 mcp__X__tool 里的 X>  a:<subagent_type>
export function toolKey(name, input) {
  if (name === "Skill" && typeof input?.skill === "string") return "s:" + input.skill.replace(/^\//, "");
  if (typeof name === "string" && name.startsWith("mcp__")) {
    const end = name.indexOf("__", 5);
    return end > 5 ? "m:" + name.slice(5, end) : null;
  }
  if ((name === "Agent" || name === "Task") && typeof input?.subagent_type === "string") return "a:" + input.subagent_type;
  return null;
}

// 真人发的一条消息才开新的一轮:tool_result 回包、isMeta(skill 正文注入等)、压缩摘要都不算
function isTurnStart(o) {
  if (o.type !== "user" || o.isMeta || o.isCompactSummary) return false;
  const c = o.message?.content;
  if (typeof c === "string") return true;
  return Array.isArray(c) && c.length > 0 && !c.some((b) => b?.type === "tool_result");
}

const turnText = (o) => {
  const c = o.message?.content;
  return typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (b?.type === "text" ? b.text : "")).join("\n") : "";
};

// 一个转录文件 → [{ ts, keys[] }](只留用到过东西的轮)
export async function scanFile(file) {
  const turns = [];
  let cur = null;
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    // 先按字面粗筛,省掉绝大多数行的 JSON.parse(tool_result 行动辄几百 KB)
    const userLine = line.includes('"type":"user"') && !line.includes('"tool_result"');
    if (!userLine && !line.includes('"tool_use"')) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(o.timestamp) || 0;
    if (isTurnStart(o)) {
      cur = { ts, keys: new Set() };
      // 自己输入 /xxx 触发的也算一次:转录里记成 <command-name>/xxx</command-name>(紧跟一条 isMeta 的 skill 正文)。
      // /compact、/model 这类内置命令也会进来,但列表里没有同名行,不影响
      const cmd = /<command-name>\/([^<\s]+)<\/command-name>/.exec(turnText(o));
      if (cmd) { turns.push(cur); cur.keys.add("s:" + cmd[1]); }
      continue;
    }
    if (o.type !== "assistant" || !Array.isArray(o.message?.content)) continue;
    for (const b of o.message.content) {
      if (b?.type !== "tool_use") continue;
      const k = toolKey(b.name, b.input);
      if (!k) continue;
      if (!cur) cur = { ts, keys: new Set() }; // 子 agent 转录 / 截断的日志:开头没有 user 行,整段算一轮
      if (!cur.keys.size) turns.push(cur);
      cur.keys.add(k);
    }
  }
  return turns.map((t) => ({ ts: t.ts, keys: [...t.keys] }));
}

async function listJsonl(dir, since, out = []) {
  let ents = [];
  try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await listJsonl(p, since, out);
    else if (e.name.endsWith(".jsonl")) {
      try { const st = await fs.promises.stat(p); if (st.mtimeMs >= since) out.push({ p, st }); } catch {}
    }
  }
  return out;
}

// 按 mtime+size 缓存每个文件的结果:第一次全扫(本机约 1GB),之后只重扫有变化的(一般就正在跑的那几个会话)
const cache = new Map();
let running = null;

export function projectsDir() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
}

export function extUsage(dir = projectsDir(), now = Date.now()) {
  if (running) return running; // 设置页连点几次不要并发扫
  running = (async () => {
    const since = now - WINDOW_DAYS * DAY;
    const files = await listJsonl(dir, since);
    const seen = new Set();
    const turns = [];
    for (const { p, st } of files) {
      seen.add(p);
      let c = cache.get(p);
      if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
        try { c = { mtimeMs: st.mtimeMs, size: st.size, turns: await scanFile(p) }; } catch { continue; }
        cache.set(p, c);
      }
      for (const t of c.turns) if (t.ts >= since) turns.push(t.keys);
    }
    for (const p of cache.keys()) if (!seen.has(p)) cache.delete(p);
    return turns;
  })().finally(() => { running = null; });
  return running;
}
