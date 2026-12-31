// 回复正文里没包反引号的路径(`公证包已经打好：/Users/x/Luna.dmg`)也要能 hover 出操作菜单。
// 以前只有 `code` 和链接会变成 PathToken,模型一忘记包反引号,路径就是一段死文字。
//
// 正文比 code 里脏得多,所以规则比 Chat.tsx 的 LINK_RE 紧:
//   - 只认 / 或 ~/ 开头的,和带斜杠的相对路径;裸文件名(Node.js、README.md)不认,正文里误中太多。
//   - 全角标点(，。：（）、)一律当边界:中文正文里路径后面往往直接跟标点,不打空格。
//   - 最终算不算路径由调用方的 ok() 定(文件系统根 / 已知扩展名),这里只管切。
// 前缀用捕获组而不是 (?<!…):老 WKWebView(macOS 13.3 以前)不认 lookbehind,正则字面量直接是语法错误。
const RE = /(^|[^\w\/.~:\-@])(~?\/[^\s<>"'`()　-〿＀-￯]+|[\w.\-@]+(?:\/[\w.\-@]+)+)/g;

// 延长已有路径，而不是让通用正则跨空白贪吃。保留原始空格，不跨行、参数或另一条独立路径。
export function spacedPath(text: string, start: number, head: string, ok: (raw: string) => boolean): string {
  const end = start + head.length;
  if (text[end] !== ' ' || !head.includes('/') || /\/$|\.[\w-]+$/.test(head)) return head;
  if (/^\/(?:usr\/)?s?bin\//.test(head)) return head; // 可执行文件与参数分开
  const word = / +([\w@\u3400-\u9fff][\w.@\u3400-\u9fff-]*(?:\/[\w.@\u3400-\u9fff-]+)*)/y;
  word.lastIndex = end;
  // 上限避免长日志中的大量候选反复扫描整行。
  let directory = head;
  for (let i = 0; i < 12; i++) {
    const m = word.exec(text);
    if (!m || /^(?:and|or|to|和|或|与|及)$/i.test(m[1])) break;
    const part = m[1].replace(/\.+$/, '');
    const raw = text.slice(start, word.lastIndex - m[1].length + part.length);
    if (/\.[a-z][\w-]*$/i.test(part)) {
      const next = text[start + raw.length];
      if ((!next || /[\s.,:;!?"'`()，。；：、）]/.test(next)) && ok(raw)) return raw;
      break;
    }
    if (part.includes('/') && ok(raw)) directory = raw;
  }
  return directory;
}

export type Piece = string | { path: string };

export function prosePaths(text: string, ok: (raw: string) => boolean): Piece[] {
  const out: Piece[] = [];
  let last = 0;
  for (const m of text.matchAll(RE)) {
    let raw = m[2].replace(/[.,;:!?]+$/, ""); // 句尾标点不属于路径
    // "/Users/x/Luna.dmg已生成":扩展名后面直接跟的中文是正文
    const cut = raw.match(/^(.*\.[A-Za-z]\w{0,7})[⺀-鿿]+$/);
    if (cut) raw = cut[1];
    const start = m.index! + m[1].length;
    if (start < last) continue;
    raw = spacedPath(text, start, raw, ok);
    if (!raw || !ok(raw)) continue;
    if (start > last) out.push(text.slice(last, start));
    out.push({ path: raw });
    last = start + raw.length;
  }
  if (!out.length) return [text];
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// File references may carry a source line (and optional column). Keep the
// suffix in the label, while filesystem operations receive the filename.
export function fileReferencePath(raw: string, isFile: (path: string) => boolean): string {
  const match = /^(.*\.[A-Za-z][\w-]*):[1-9]\d*(?::[1-9]\d*)?$/.exec(raw);
  return match && isFile(match[1]) ? match[1] : raw;
}

// Markdown 的链接目标会经过 URI 编码。本地路径还原一次后才能交给文件菜单。
export function decodeMarkdownPath(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

const FILE_CITATION = /:codex-file-citation\{((?:\s*[\w-]+="[^"\r\n]*")+\s*)\}/g;

function proseLinks(text: string, ok: (raw: string) => boolean) {
  const pieces: (Piece | { citation: string })[] = [];
  let end = 0;
  for (const match of text.matchAll(FILE_CITATION)) {
    const path = [...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].find((attribute) => attribute[1] === "path")?.[2];
    if (!path || /[\u0000-\u001f]/.test(path) || /^(?:[\w+.-]+:|\/\/)/.test(path)) continue;
    pieces.push(...prosePaths(text.slice(end, match.index), ok), { citation: path });
    end = match.index! + match[0].length;
  }
  pieces.push(...prosePaths(text.slice(end), ok));
  return pieces;
}

// rehype 插件:把正文文本节点里的路径换成 <a href=路径>,Chat 的 a 组件本来就把它渲染成 PathToken。
// 排在 sanitize 之后挂(见 lib/mdhtml)。code / pre / a 里的不动 —— 那几处各有自己的识别。
export const rehypeProsePaths = (ok: (raw: string) => boolean) => () => (tree: any) => {
  const walk = (node: any) => {
    if (!node.children || ["code", "pre", "a"].includes(node.tagName)) return;
    node.children = node.children.flatMap((c: any) => {
      if (c.type !== "text") { walk(c); return [c]; }
      const pieces = proseLinks(c.value, ok);
      if (pieces.length === 1 && typeof pieces[0] === "string") return [c];
      return pieces.map((piece) => {
        if (typeof piece === "string") return { type: "text", value: piece };
        const citation = "citation" in piece;
        const path = citation ? piece.citation : piece.path;
        const label = citation ? path.split("/").filter(Boolean).pop() ?? path : path;
        const properties = citation
          ? { href: encodeURIComponent(path), dataFileCitation: true }
          : { href: path, dataProsePath: true };
        return { type: "element", tagName: "a", properties, children: [{ type: "text", value: label }] };
      });
    });
  };
  walk(tree);
};

// Markdown links only, before rehypeRaw + sanitize. Never allow file: as a
// WebView protocol (including images), or turn network shares into local paths.
export const rehypeLocalFiles = () => (tree: any) => {
  const visit = (node: any) => {
    if (node.tagName === "a") {
      const href = node.properties?.href;
      if (typeof href === "string" && /^file:\/\/(?:localhost)?\/(?!\/)/i.test(href)) {
        try {
          const { pathname, host } = new URL(href);
          const path = decodeURIComponent(pathname);
          if (!host && path.startsWith("/") && !path.startsWith("//") && !/[\x00-\x1f\x7f\\]/.test(path)) {
            node.properties.href = pathname;
          }
        } catch { /* leave malformed URLs for the sanitizer to remove */ }
      }
    }
    node.children?.forEach(visit);
  };
  visit(tree);
};
