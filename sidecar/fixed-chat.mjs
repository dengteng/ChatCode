import fs from "node:fs";
import path from "node:path";

// 固定入口的键同时用于服务端和界面，独立于可改名的会话标题。
export const FIXED_CHAT_ID = "fixed-casual";
const LIMIT = 500_000_000;

export function localDay(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

export function recentCutoff(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
}

function parts(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => /^\d{13}\.jsonl$/.test(name)).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function messages(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

export function createFixedChatHistory(dir, { limit = LIMIT } = {}) {
  let active;
  let dropping = false;
  function trim(incoming) {
    const files = parts(dir).map((name) => {
      const file = path.join(dir, name);
      return { file, bytes: fs.statSync(file).size };
    });
    let bytes = incoming + files.reduce((total, file) => total + file.bytes, 0);
    for (const file of files) {
      if (bytes <= limit) break;
      fs.unlinkSync(file.file);
      bytes -= file.bytes;
      if (file.file === active) {
        active = undefined;
        dropping = true;
      }
    }
  }
  return {
    append(message, beginsTurn) {
      fs.mkdirSync(dir, { recursive: true });
      if (beginsTurn) {
        const last = parts(dir).at(-1);
        const sequence = Math.max(Date.now(), last ? Number(last.slice(0, 13)) + 1 : 0);
        active = path.join(dir, `${sequence}.jsonl`);
        dropping = false;
      }
      if (!active || dropping) return;
      const line = JSON.stringify(message) + "\n";
      const incoming = Buffer.byteLength(line);
      if (incoming > limit) {
        fs.rmSync(active, { force: true });
        active = undefined;
        dropping = true;
        return;
      }
      trim(incoming);
      if (active) fs.appendFileSync(active, line);
    },
    read() {
      return parts(dir).flatMap((name) => messages(path.join(dir, name)));
    },
    page({ before = Infinity, rounds = 40, untilTs } = {}) {
      const files = parts(dir).filter((name) => Number(name.slice(0, 13)) < before);
      let start = Math.max(0, files.length - rounds);
      while (start > 0 && untilTs && Number(files[start].slice(0, 13)) > untilTs) start--;
      return {
        messages: files.slice(start).flatMap((name) => messages(path.join(dir, name))),
        before: start ? Number(files[start].slice(0, 13)) : null,
        more: start,
      };
    },
    recent(now = new Date()) {
      const cutoff = recentCutoff(now);
      const records = [];
      let remaining = 96_000;
      let imageBudget = 4_000_000;
      // 从最新回合向前回放，避免历史过大挤满模型窗口。按角色保留正文。
      for (const name of parts(dir).reverse()) {
        if (Number(name.slice(0, 13)) < cutoff || remaining <= 0) break;
        const lines = messages(path.join(dir, name)).flatMap((msg) => {
          const role = msg.message?.role;
          if (msg.parent_tool_use_id || !["user", "assistant"].includes(role) ||
              !(Date.parse(msg.timestamp) >= cutoff)) return [];
          const content = msg.message.content;
          if (typeof content === "string") return content ? [{ role, text: content }] : [];
          if (!Array.isArray(content) || content.some((block) => block.type === "tool_result")) return [];
          const text = content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
          const images = content.filter((block) => block.type === "image" && block.source?.type === "base64");
          return text || images.length ? [{ role, text, images }] : [];
        });
        for (const record of lines.reverse()) {
          if (remaining <= 0) break;
          const text = record.text.slice(-remaining);
          const images = (record.images || []).filter((image) => {
            const size = image.source.data?.length;
            if (!size || size > imageBudget) return false;
            imageBudget -= size;
            return true;
          });
          if (text || images.length) records.push({ role: record.role, text, images });
          remaining -= text.length;
        }
      }
      return records.reverse();
    },
    clear() {
      fs.rmSync(dir, { recursive: true, force: true });
      active = undefined;
      dropping = false;
    },
  };
}
