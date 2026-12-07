// 划选复制:把消息正文里的一段选区转成「粘到哪都不散架」的两份剪贴板内容。
// 浏览器默认复制有两个毛病(粘进 tt center 写邮件 / 自动发邮件的正文变量时暴露):
// ① text/plain 里列表的 1. / • 符号和嵌套缩进全丢,纯文本框(textarea)里一坨平铺的句子;
// ② text/html 里带着引用块外壳(agent 爱用 > 包邮件正文),选区从列表中间起手时 <li> 还没了 <ol> 外壳。
// 这里:纯文本按 Markdown 列表写法出(1. / - + 缩进),纯文本里可读,marked 渲染模板也认;
// HTML 剥掉引用块外壳和界面按钮,补回列表外壳(有序列表续上起始序号)。
// 只接管落在单个 .md 正文块内的选区;跨气泡、跨界面的划选仍走浏览器默认,不冒险。

export type Clip = { html: string; text: string };

const BLOCK = new Set(["P", "DIV", "SECTION", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "PRE", "TABLE", "BLOCKQUOTE", "HR"]);

const isEl = (n: Node): n is HTMLElement => n.nodeType === 1;

// 行内:文字节点的空白压成一个空格(源码里的软换行在屏幕上本来就是空格),<br> 才是真换行
function inline(n: Node): string {
  if (n.nodeType === 3) return (n.textContent ?? "").replace(/\s+/g, " ");
  if (!isEl(n)) return "";
  if (n.tagName === "BR") return "\n";
  if (n.tagName === "BUTTON") return "";
  const inner = [...n.childNodes].map(inline).join("");
  if (n.tagName === "A") {
    const href = n.getAttribute("href") ?? "";
    // 链接文字和地址不同时把地址带上,否则纯文本里只剩一个没法点的词
    if (/^https?:|^mailto:/.test(href) && href.replace(/^mailto:/, "") !== inner.trim()) return `${inner} (${href.replace(/^mailto:/, "")})`;
  }
  return inner;
}

const clean = (s: string) => s.split("\n").map((l) => l.trim()).join("\n").replace(/^\n+|\n+$/g, "");

// 一个容器的子节点 → 块列表(相邻的行内节点并成一块)
function blocks(parent: Node): string[] {
  const out: string[] = [];
  let buf = "";
  const flush = () => { const s = clean(buf); if (s) out.push(s); buf = ""; };
  for (const c of parent.childNodes) {
    if (isEl(c) && BLOCK.has(c.tagName)) { flush(); const b = block(c); if (b) out.push(b); }
    else buf += inline(c);
  }
  flush();
  return out;
}

function block(el: HTMLElement): string {
  switch (el.tagName) {
    case "PRE": { // 代码块的复制按钮就在 <pre> 里,取文字前剥掉
      const c = el.cloneNode(true) as HTMLElement;
      c.querySelectorAll("button").forEach((b) => b.remove());
      return (c.textContent ?? "").replace(/\n+$/, "");
    }
    case "HR": return "---";
    case "TABLE": return [...(el as HTMLTableElement).rows].map((r) => [...r.cells].map((c) => (c.textContent ?? "").replace(/\s+/g, " ").trim()).join("\t")).join("\n");
    case "UL": case "OL": return list(el);
    case "LI": return item(el, "- ");
    default: return blocks(el).join("\n\n"); // P / H* / DIV / 引用块:引用块只要内容,不加 >
  }
}

// 列表项:首块跟在符号后,其余块按符号宽度缩进。嵌套列表紧跟一行;
// 列表后的续段空一行,否则 Markdown 会把它当成上一个子项的续行并进去
function item(li: HTMLElement, marker: string): string {
  const pad = " ".repeat(marker.length);
  const bs = blocks(li);
  let s = "";
  bs.forEach((b, i) => {
    const isList = /^(\d+\. |- )/.test(b);
    s += i === 0 ? b : (isList ? "\n" : "\n\n") + b;
  });
  return s.split("\n").map((l, i) => (i === 0 ? marker + l : l ? pad + l : l)).join("\n");
}

function list(el: HTMLElement): string {
  const ordered = el.tagName === "OL";
  let n = Number(el.getAttribute("start") ?? 1) || 1;
  return [...el.children].filter((c) => c.tagName === "LI").map((li) => item(li as HTMLElement, ordered ? `${n++}. ` : "- ")).join("\n");
}

export function clipText(root: Node): string {
  return blocks(root).join("\n\n");
}

// HTML 份:剥按钮、拆引用块外壳、表格边框内联(粘贴目标不认外部 CSS)
const CELL_STYLE = "border:1px solid #d0d0d0;padding:4px 8px;text-align:left;vertical-align:top";
export function clipHtml(root: HTMLElement): string {
  root.querySelectorAll("button").forEach((b) => b.remove());
  for (const q of [...root.querySelectorAll("blockquote")].reverse()) q.replaceWith(...q.childNodes);
  for (const el of root.querySelectorAll("table")) el.setAttribute("style", "border-collapse:collapse");
  for (const el of root.querySelectorAll("td")) el.setAttribute("style", CELL_STYLE);
  for (const el of root.querySelectorAll("th")) el.setAttribute("style", `${CELL_STYLE};background:#f2f2f2;font-weight:600`);
  return root.innerHTML;
}

// 选区 → Clip。选区不在单个 .md 块内(或是空的)返回 null,调用方走默认复制。
export function selectionClip(range: Range): Clip | null {
  if (range.collapsed) return null;
  const ca = range.commonAncestorContainer;
  const caEl = isEl(ca) ? ca : ca.parentElement;
  if (!caEl?.closest(".md")) return null;
  const doc = caEl.ownerDocument;
  const root = doc.createElement("div");
  let frag: Node = range.cloneContents();
  // 选区从列表中间起手:cloneContents 只给一串 <li>,补回列表外壳;有序列表续上第一项的真实序号
  if (caEl.tagName === "OL" || caEl.tagName === "UL") {
    const shell = caEl.cloneNode(false) as HTMLElement;
    if (caEl.tagName === "OL") {
      const lis = [...caEl.children].filter((c) => c.tagName === "LI");
      const sc = range.startContainer;
      const first = lis.findIndex((li) => li === sc || li.contains(sc));
      const start = (Number(caEl.getAttribute("start") ?? 1) || 1) + Math.max(0, first);
      shell.setAttribute("start", String(start));
    }
    shell.appendChild(frag);
    frag = shell;
  }
  root.appendChild(frag);
  const text = clipText(root);
  if (!text.trim()) return null;
  return { text, html: clipHtml(root) };
}
