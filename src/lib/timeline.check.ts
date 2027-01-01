// lib/timeline.ts 的自检。跑法(零新依赖,同 memtext.check.ts):
//   npx esbuild src/lib/timeline.check.ts --bundle --format=esm | node --input-type=module
//
// 这些函数以前埋在 Chat.tsx 里,只能靠 scripts/*.check.mjs 拿正则扫源码 —— 那种断言锁的是
// "代码长什么样",改个变量名就红,真算错了反倒不吭声。搬到 lib/ 就是为了换成下面这种真调用。
import {
  aggregateRound, failedEdits, groupTurns, latestTodos, liveBgTasks, nextSteps, pendingBgTasks, permWaitMs, recheckOf,
  turnProgress, turnCopyText, usedMemories, usedSkillsMcp, workFeed,
} from "./timeline";
import type { TimelineItem } from "../types";

let n = 0;
const ok = (cond: boolean, name: string) => {
  if (!cond) throw new Error(`✗ ${name}`);
  n++;
};
const eq = (got: unknown, want: unknown, name: string) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) throw new Error(`✗ ${name}\n  got : ${g}\n  want: ${w}`);
  n++;
};
// 造 timeline 条目。字段随 kind 变,这里不较真类型,只要跑起来的形状对。
const it = (o: any): TimelineItem => ({ ts: 0, ...o }) as TimelineItem;
{
  const items = [it({ kind: "tool", name: "Bash", result: "##PROGRESS 1/2 已生成签名包\n…(日志已截断)" })];
  eq(turnProgress(items, [], true)?.pct, 50, "运行中保留进度");
  eq(turnProgress(items, [], false), null, "历史记录不重放截断的脚本进度");
  eq(turnProgress(items, [{ content: "检查", status: "pending" }], false), null, "结束后不显示未更新的计划");
  eq(turnProgress([it({ kind: "agent_text", text: "当前进度 1/2" })], [], false), null, "结束后不重放口头进度");
}

const t = ((k: string, p?: any) => (p ? `${k}:${JSON.stringify(p)}` : k)) as any;

// ---------- groupTurns:回合切分 ----------
{
  const groups = groupTurns([
    it({ kind: "user", text: "a" }),
    it({ kind: "tool", name: "Bash" }),
    it({ kind: "terminal", command: "git status", output: "" }), // 用户自己跑的命令:独立成组
    it({ kind: "agent_text", text: "接着说" }),                   // 但不能因此把这轮切成两半
    it({ kind: "result" }),
  ]);
  eq(groups.map((g) => Object.keys(g)[0]), ["user", "agent", "solo"], "终端命令独立成组,且不切断 agent 回合");
  eq((groups[1] as any).agent.length, 3, "终端之后的 agent 动作要回到同一回合(含 result)");

  // 落单 result:前面没有任何 agent 动作(压缩、控制指令的静默轮次)。自成一组会渲染出空僵尸气泡。
  eq(groupTurns([it({ kind: "user" }), it({ kind: "result" })]).length, 1, "落单 result 要丢掉,不能自成一张卡");
  // 新的用户消息才关掉上一回合
  const two = groupTurns([it({ kind: "user" }), it({ kind: "agent_text", text: "x" }), it({ kind: "user" }), it({ kind: "agent_text", text: "y" })]);
  eq(two.length, 4, "第二条用户消息要另起一回合");
}

// ---------- permWaitMs / aggregateRound:耗时要扣掉等人的时间 ----------
{
  const items = [
    it({ kind: "permission", ts: 1000, decidedTs: 4000, decision: "allow" }), // 等了 3s
    it({ kind: "result", ts: 10_000, durationMs: 0, usage: { output_tokens: 5 } }),
  ];
  eq(permWaitMs(items, 10_000), 3000, "已作答的授权:算 ts → decidedTs");
  eq(permWaitMs([it({ kind: "permission", ts: 1000 })], 6000), 5000, "还挂着的授权:算到此刻");
  eq(permWaitMs([it({ kind: "permission", ts: 1000, decision: "allow" })], 6000), 0, "已决定但没记 decidedTs 的不算等待");

  const r = aggregateRound(items, 1000)!; // 回合从 1000 开始,到最后一条 result 的 10000
  eq(r.durationMs, 6000, "墙上时间 9s 扣掉 3s 等人 = 6s");
  eq(aggregateRound(items, 0)!.durationMs, 0, "startTs 缺省(0)时墙上时间不算,只剩 sumDur");

  // 回放历史:所有 ts 都是回放那一瞬,墙上时间≈0,要退回累加各 result 自带的 durationMs
  const replay = aggregateRound([
    it({ kind: "result", ts: 500, durationMs: 1200, usage: { output_tokens: 1 } }),
    it({ kind: "result", ts: 500, durationMs: 800, usage: { output_tokens: 1 } }),
  ], 500)!;
  eq(replay.durationMs, 2000, "墙上时间为 0 时退回累加 durationMs");
  eq(replay.usage.output_tokens, 2, "一回合多条 result 的 token 要累加");

  // 全 0 token 且没中断没报错 = 静默轮次(压缩/控制指令),不该渲染结算行
  eq(aggregateRound([it({ kind: "result", ts: 1, usage: {} })], 0), null, "静默轮次返回 null");
  ok(aggregateRound([it({ kind: "result", ts: 1, usage: {}, aborted: true })], 0) !== null, "中断的轮次即使 0 token 也要显示");
  eq(aggregateRound([it({ kind: "agent_text", text: "x" })], 0), null, "没有 result 就没有结算");
}

// ---------- failedEdits:只有"发起过且全失败"才算落空 ----------
{
  const edit = (isError: boolean) => it({ kind: "tool", name: "Edit", result: "r", isError });
  eq(failedEdits([edit(true), edit(true)]), { failed: 2, allFailed: true }, "全失败 = 落空");
  eq(failedEdits([edit(true), edit(false)]), { failed: 1, allFailed: false }, "部分成功不算落空");
  eq(failedEdits([]), { failed: 0, allFailed: false }, "没发起过写文件工具,别误报");
  eq(failedEdits([it({ kind: "tool", name: "Edit" })]), { failed: 0, allFailed: false }, "还没回结果的不算");
}

// ---------- pendingBgTasks:认启动标记,别认正文里提到的词 ----------
{
  const launch = it({
    kind: "tool", name: "Bash", ts: 7, input: { description: "跑构建" },
    result: "Command running in background with ID: abc123. Output is being written to: /tmp/x.log",
  });
  const tasks = pendingBgTasks([launch], t);
  eq(tasks.length, 1, "shell 后台任务要认出来");
  eq([tasks[0].id, tasks[0].kind, tasks[0].out, tasks[0].ts], ["abc123", "shell", "/tmp/x.log", 7], "id / 类型 / 输出文件 / 起点都要带上");

  // 本轮里又去读过它 → 已了结,不该继续悬着
  const readBack = it({ kind: "tool", name: "Read", input: { file_path: "/tmp/tasks/abc123.output" }, result: "…" });
  eq(pendingBgTasks([launch, readBack], t).length, 0, "本轮又读过它就算了结");

  // 光提到 agentId 不算:分析类会话的工具结果里常出现这个词
  eq(pendingBgTasks([it({ kind: "tool", name: "Bash", result: "日志里写着 agentId: fake999,仅供参考" })], t).length, 0,
    "没有启动标记的裸 agentId 不能算后台任务(否则提示永远挂着)");
  eq(pendingBgTasks([it({ kind: "tool", name: "Bash", result: "Async agent launched successfully\nagentId: zz9" })], t)[0].kind, "agent",
    "子 agent 的启动标记要认");
  eq(pendingBgTasks([it({ kind: "tool", name: "Bash", isError: true, result: "Command running in background with ID: e1. Output is being written to: /tmp/e.log" })], t).length, 0,
    "报错的工具压根没跑起来");

  // 前台命令跑超时被挪去后台:SDK 回的是另一种句式,漏认的话输入框按钮还在(打断)、气泡却是完成态
  const moved = pendingBgTasks([it({
    kind: "tool", name: "Bash", ts: 9, input: { description: "补完东芝详情" },
    result: "Command did not complete within its 600s timeout and was moved to the background (ID: b9o9d8ck6). Output is being written to: /tmp/tasks/b9o9d8ck6.output",
  })], t);
  eq([moved.length, moved[0]?.id, moved[0]?.out], [1, "b9o9d8ck6", "/tmp/tasks/b9o9d8ck6.output"], "超时转后台的任务也要认,id 不能带上右括号");
}

// ---------- liveBgTasks:以 SDK 电平为准,整条时间线只负责补标题 ----------
{
  const old = it({ kind: "tool", name: "Bash", ts: 1, input: { description: "等 OCR 结束" },
    result: "Command running in background with ID: old1. Output is being written to: /tmp/old1.log" });
  const peek = it({ kind: "tool", name: "Read", input: { file_path: "/tmp/tasks/old1.output" }, result: "[3/49] …" });
  const cur = it({ kind: "tool", name: "Bash", ts: 5, input: { description: "补完详情" },
    result: "Command did not complete within its 600s timeout and was moved to the background (ID: new2). Output is being written to: /tmp/new2.log" });
  const live = liveBgTasks([old, peek, cur], ["old1", "new2"], t);
  eq(live.map((k) => k.id), ["old1", "new2"], "前几轮起的任务还在跑也要列出来,不能只看本轮");
  eq(live[0].title, "等 OCR 结束", "中途读过一次输出不等于跑完 —— 电平说在跑就还在跑");
  eq(liveBgTasks([old], ["zz9"], t).map((k) => [k.id, k.title]), [["zz9", "后台任务"]], "时间线里找不到启动记录的也要占一行,不能漏");
  eq(liveBgTasks([old, cur], [], t).length, 0, "电平为空就是没有在跑的,时间线里发起过的一律不算");
  // Workflow 的启动句式漏认时,弹窗只剩一条标题「后台任务」、正文是裸 id 的占位
  const wf = it({ kind: "tool", name: "Workflow", ts: 7, input: { script: "…" },
    result: "Workflow launched in background. Task ID: wwgpmhwtt\nSummary: 电视品牌技术目录：9 批 18 个品牌\nTranscript dir: /tmp/wf" });
  eq(liveBgTasks([wf], ["wwgpmhwtt"], t).map((k) => [k.kind, k.title]), [["workflow", "电视品牌技术目录：9 批 18 个品牌"]], "Workflow 任务要认出来,标题取 Summary");
  // Monitor 的启动句式漏认时,bar 上永远是占位 + 「已跑 0s」(占位没有 ts)。句子是 jddb 会话日志里的原样回包
  const mon = it({ kind: "tool", name: "Monitor", ts: 9, input: { description: "能效备案查询进度/结束", command: "tail -f /tmp/x.log" },
    result: "Monitor started (task bz7kfgxzo, expires in 30m unless the source ends first; you get one notice at expiry). You will be notified on each event." });
  eq(liveBgTasks([mon], ["bz7kfgxzo"], t).map((k) => [k.title, k.ts]), [["能效备案查询进度/结束", 9]], "Monitor 任务要认出来,带启动时刻");
}

// ---------- nextSteps:末尾那行「本轮建议」 ----------
{
  const say = (text: string) => [it({ kind: "agent_text", text })];
  eq(nextSteps(say("正文\n本轮建议：提交并推送 | 加个测试")), ["提交并推送", "加个测试"], "半角竖线分隔");
  eq(nextSteps(say("**本轮建议**：甲｜乙")), ["甲", "乙"], "强调只包标签、全角竖线也要认");
  eq(nextSteps(say("本轮建议：甲丨乙丨丙")), ["甲", "乙", "丙"], "「丨」U+4E28 汉字竖也切");
  eq(nextSteps(say("本轮建议：1 | 2 | 3 | 4")), ["1", "2", "3"], "最多留 3 条");
  eq(nextSteps(say("本轮建议：早的\n后面还有话\n本轮建议：晚的")), ["晚的"], "从后往前找,取最后一行");
  eq(nextSteps(say("没有建议行")), [], "没有就空数组");
}

// ---------- recheckOf:末尾那行「定时回查」 ----------
{
  const say = (text: string) => [it({ kind: "agent_text", text })];
  const now = new Date(2026, 9, 5, 14, 0).getTime();
  eq(recheckOf(say("正文\n定时回查：2026-10-05 23:05 | 检查上报\n本轮建议：甲"), now), { at: new Date(2026, 9, 5, 23, 5).getTime(), text: "检查上报" }, "带日期");
  eq(recheckOf(say("**定时回查**：09:30 ｜ 看部署"), now), { at: new Date(2026, 9, 6, 9, 30).getTime(), text: "看部署" }, "只写时刻且已过 = 明天");
  eq(recheckOf(say("定时回查：2026-10-04 23:05 | 过去了"), now), null, "过去的不认");
  eq(recheckOf(say("定时回查：2026-11-05 23:05 | 太远"), now), null, "7 天外不认");
  eq(recheckOf(say("没有回查行"), now), null, "没有就 null");
}

// ---------- turnCopyText:复制时抹掉「本轮小结」那行 ----------
{
  eq(turnCopyText([it({ kind: "agent_text", text: "正文\n本轮小结：做了 X" })]), "正文", "小结行是给 commit 汇总用的,复制时要抹掉");
  eq(turnCopyText([it({ kind: "agent_text", text: "一段" }), it({ kind: "agent_text", text: "二段" })]), "一段\n\n二段", "一回合多段正文按序拼接");
}

// ---------- usedMemories:MEMORY.md 是索引,不算引用 ----------
{
  const read = (p: string, body = "---\nname: x\n---\n正文") => it({ kind: "tool", name: "Read", input: { file_path: p }, result: body });
  eq(usedMemories([read("/Users/me/.claude/projects/p/memory/a.md")]).length, 1, "读记忆文件 = 引用");
  eq(usedMemories([read("/Users/me/.claude/projects/p/memory/MEMORY.md")]).length, 0, "MEMORY.md 是索引,每次都翻,不算引用某条");
  eq(usedMemories([read("/tmp/memory/a.md")]).length, 0, "不在 .claude 下的不算");
  const V = "/Users/me/Vault/claude-memory/p";
  eq(usedMemories([read(`${V}/a.md`)], V).map((m) => m.file), ["a.md"], "autoMemoryDirectory 改到库里:目录下的记忆照样算引用");
  eq(usedMemories([read(`${V}/MEMORY.md`), read(`${V}/sub/b.md`), read(`${V}/c.txt`)], V).length, 0, "库目录里的索引、子目录、非 md 都不算");
  eq(usedMemories([read(`${V}/a.md`)]).length, 0, "不给目录就不认库里的文件");
  // 同一文件既读又写 = 更新(rank: write/edit > read)
  const both = usedMemories([
    read("/Users/me/.claude/projects/p/memory/a.md"),
    it({ kind: "tool", name: "Write", input: { file_path: "/Users/me/.claude/projects/p/memory/a.md", content: "新正文" } }),
  ]);
  eq([both.length, both[0].action], [1, "write"], "既读又写按更新算,且只留一条");
  // Edit:old/new 收进 edits;本轮读过就把替换套到正文上,body = 改完后的全文
  const P = "/Users/me/.claude/projects/p/memory/a.md";
  const edit = (old_string: string, new_string: string, extra = {}) => it({ kind: "tool", name: "Edit", input: { file_path: P, old_string, new_string, ...extra } });
  const e1 = usedMemories([edit("旧", "新")]);
  eq([e1[0].action, e1[0].body, e1[0].edits], ["edit", "", [{ old: "旧", new: "新" }]], "没读过:全文空,改动块留着");
  const e2 = usedMemories([read(P, "---\nname: x\n---\n旧的 旧"), edit("旧", "新"), edit("新", "更新", { replace_all: true })]);
  eq([e2.length, e2[0].body, e2[0].edits.length], [1, "更新的 旧", 2], "读过再连改两次:替换逐次套上(默认只换首个),edits 累计");
  const e3 = usedMemories([it({ kind: "tool", name: "MultiEdit", input: { file_path: P, edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }] } })]);
  eq(e3[0].edits.length, 2, "MultiEdit 的 edits 数组逐条收");
}

// ---------- usedSkillsMcp:没回结果的要标成"正在跑" ----------
{
  const r = usedSkillsMcp([
    it({ kind: "tool", name: "Skill", input: { skill: "ponytail" }, result: "done" }),
    it({ kind: "tool", name: "SlashCommand", input: { command: "/code-review 高" } }), // 还没回结果
    it({ kind: "tool", name: "mcp__pencil__open_document", result: "ok" }),
  ]);
  eq(r.skills, ["ponytail", "code-review"], "斜杠和参数都要剥掉,只留名字");
  eq([...r.activeSkills], ["code-review"], "没回结果的才算正在跑");
  eq(r.mcps, ["pencil"], "mcp__<server>__<tool> 取中间那段");
}

// ---------- latestTodos:TodoWrite 覆盖,Task* 增量 ----------
{
  eq(latestTodos([
    it({ kind: "tool", name: "TodoWrite", input: { todos: [{ content: "旧", status: "completed" }] } }),
    it({ kind: "tool", name: "TodoWrite", input: { todos: [{ content: "新", status: "pending" }] } }),
  ], t), [{ content: "新", status: "pending" }], "TodoWrite 是整份快照,直接覆盖");

  eq(latestTodos([
    it({ kind: "tool", name: "TaskCreate", input: { taskId: "1", subject: "甲" } }),
    it({ kind: "tool", name: "TaskCreate", input: { taskId: "2", subject: "乙" } }),
    it({ kind: "tool", name: "TaskUpdate", input: { taskId: "2", status: "in_progress" } }),
  ], t), [{ content: "甲", status: "pending" }, { content: "乙", status: "in_progress" }], "Task* 按 taskId 增量重放");

  // taskId 缺省时按出现顺序从 1 起补号(SDK 就是这么分配的)
  eq(latestTodos([
    it({ kind: "tool", name: "TaskCreate", input: { subject: "甲" } }),
    it({ kind: "tool", name: "TaskUpdate", input: { taskId: "1", status: "completed" } }),
  ], t)[0].status, "completed", "没给 taskId 时按顺序补号");
}

// ---------- workFeed:活流封顶 + 抹小结行 ----------
{
  const long = Array.from({ length: 300 }, (_, i) => `行${i}`).join("\n");
  eq(workFeed([it({ kind: "agent_text", text: long })], t).length, 200, "尾部封顶 200 行,防长会话 DOM 爆炸");
  eq(workFeed([it({ kind: "agent_text", text: "正文\n本轮小结：X" })], t), [{ t: "正文" }], "活流里也不显示小结行");
  eq(workFeed([it({ kind: "tool", name: "TodoWrite", input: { todos: [] } })], t), [], "todo 系记账工具不算'在干活'");
  const edit = workFeed([it({ kind: "tool", name: "Edit", result: "ok", input: { file_path: "/Users/me/p/a.ts", old_string: "旧", new_string: "新" } })], t);
  eq(edit, [{ t: "Edit ~/p/a.ts", c: "head" }, { t: "- 旧", c: "del" }, { t: "+ 新", c: "add" }], "Edit 展开成增删行,home 目录缩成 ~");
  eq(workFeed([it({ kind: "tool", name: "Bash", input: { command: "ls" } })], t)[0].t, "▶ Bash ls", "还没回结果的动作带 ▶");
}

console.log(`✓ timeline 自检通过(${n} 条)`);
