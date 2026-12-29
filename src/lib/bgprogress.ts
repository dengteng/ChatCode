// 后台任务的整体进度:从输出里认出「已完成/总数」,给后台任务栏画进度条。
// 三个来源,按可信度从高到低,前一个有就不看后一个:
//   1. 标记行 `##PROGRESS 635/1000 …` / `##PROGRESS 635 …`(没总数)。sidecar 的 PROGRESS_INSTRUCTION
//      让 agent 写的脚本都这么打。专门的前缀不会和普通输出撞,所以不限只看最后几行。
//   2. OSC 9;4(`ESC ] 9;4;状态;百分比 BEL`):终端进度条的事实标准(Windows Terminal、iTerm2、
//      Ghostty 都认,cargo / pv -9 / systemd 会发)。输出里不可见,只能在这里认。
//   3. 普通文本里猜:tqdm 的 `635/1000`、`(3/12)`、`45%`,别人家的命令也能吃到一点。
//      猜出来的只信最近 30 行,也只认带分母的 —— 「papers so far 65」这种编不出百分比就不给。
export type Progress = { done: number; total: number | null; pct: number | null }; // pct: 0-100;total=null 只有计数

const MARK = /^\s*##PROGRESS\s+(\d{1,9})(?:\s*\/\s*(\d{1,9}))?(?=\s|$)/;
// 状态 1 正常 / 2 出错 / 4 暂停 带百分比;0 清除、3 不定进度 没有数
const OSC = /\x1b\]9;4;([0-4])(?:;(\d{1,3}))?(?:\x07|\x1b\\)/g;
const OSC_ANY = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// a/b:两侧不能紧挨字母数字、斜杠、点、冒号 —— 排掉 2026/12/09、路径 a/b/c、版本号 1.2/3、URL。
const FRAC = /(?<![\w/.:\\-])(\d{1,9})\s*\/\s*(\d{1,9})(?![\w/.:\\-])/g;
const PCT = /(?<![\w.])(\d{1,3}(?:\.\d+)?)\s*%(?!\w)/g;

const frac = (done: number, total: number): Progress => ({ done, total, pct: Math.min(100, (done / total) * 100) });

function guess(line: string): Progress | null {
  // 一行有多个取第一个:`[3/12] 第 5/40 页` 里,打头的是总进度,后面的是这一项的明细
  for (const m of line.matchAll(FRAC)) {
    const done = +m[1], total = +m[2];
    if (total >= 2 && done <= total) return frac(done, total); // 12/09 这种日期、3/2 这种比值都不是进度
  }
  for (const m of line.matchAll(PCT)) {
    const p = +m[1];
    if (p <= 100) return { done: p, total: 100, pct: p };
  }
  return null;
}

/** 去掉输出里不可见的 OSC 控制序列(进度、标题、超链接),给日志展示用 */
export const stripOsc = (s: string) => s.replace(OSC_ANY, "");
/** 标记行给人看时去掉前缀和数字,只留说明 —— 数字进度条上已经有了 */
export const unmark = (line: string) => line.replace(/^\s*##PROGRESS\s+\S+\s*/, "");

export function markedProgress(out: string): Progress | null {
  const lines = out.split(/\r?\n|\r/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = MARK.exec(lines[i]);
    if (!m) continue;
    const done = +m[1], total = m[2] ? +m[2] : 0;
    return total > 0 ? frac(Math.min(done, total), total) : { done, total: null, pct: null };
  }
  return null;
}

export function progressOf(out: string | null | undefined): Progress | null {
  if (!out) return null;
  const marked = markedProgress(out);
  if (marked) return marked;
  const lines = out.replace(/\s+$/, "").split(/\r?\n|\r/);
  let osc: RegExpExecArray | null = null;
  for (const m of out.matchAll(OSC)) osc = m;
  if (osc && osc[2] && osc[1] !== "0" && osc[1] !== "3") {
    const p = Math.min(100, +osc[2]);
    return { done: p, total: 100, pct: p };
  }
  let seen = 0;
  for (let i = lines.length - 1; i >= 0 && seen < 30; i--) {
    const line = stripOsc(lines[i]);
    if (!line.trim()) continue;
    seen++;
    const p = guess(line);
    if (p) return p;
  }
  return null;
}

export const fmtPct = (p: number) => (p >= 99.95 ? "100" : p.toFixed(1)) + "%";

/** 速度(项/毫秒)→ 「12/s」「3.5/min」「20/h」 */
export function fmtRate(perMs: number): string {
  const s = perMs * 1000, m = s * 60;
  const n = (x: number) => (x >= 10 ? Math.round(x).toString() : x.toFixed(1));
  return s >= 1 ? `${n(s)}/s` : m >= 1 ? `${n(m)}/min` : `${n(m * 60)}/h`;
}
