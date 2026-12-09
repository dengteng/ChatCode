// progressOf 自检。跑法(零新依赖):
//   npx esbuild src/lib/bgprogress.check.ts --bundle --format=esm | node --input-type=module
import { progressOf as p, fmtRate, unmark, stripOsc } from "./bgprogress";

const eq = (got: unknown, want: unknown, name: string) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`✗ ${name}\n  got : ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`);
  console.log(`✓ ${name}`);
};
const dt = (x: ReturnType<typeof p>) => x && [x.done, x.total];

eq(dt(p("17:06:20 [字节跳动] bytedance-seed: papers so far 30\n")), null, "没有分母:不给进度");
eq(dt(p("[635/1000] 华为云 huaweicloud\n")), [635, 1000], "约定格式 [a/b]");
eq(dt(p("[3/12] 第 5/40 页\n")), [3, 12], "一行两个取打头的总进度");
eq(dt(p(" 45%|████▌     | 635/1000 [00:10<00:05]\n")), [635, 1000], "tqdm 优先取分数");
eq(dt(p("Downloading 45%\n")), [45, 100], "只有百分比");
eq(dt(p("[1/10] a\n[2/10] b\nsaved to out.json\n\n")), [2, 10], "最后一行没进度:往前找");
eq(dt(p("build 2026/12/09 done\n")), null, "日期不算");
eq(dt(p("open src/a/b.ts 12/09\n")), null, "路径不算;12/09 分子大于分母不算");
eq(dt(p("v1.2/3 http://x.com/1/2\n")), null, "版本号和 URL 不算");
eq(dt(p("step 1/1\n")), null, "分母 1 不算");
eq(dt(p("a 10/100\r a 20/100\r a 30/100")), [30, 100], "回车刷新同一行取最新");
eq(dt(p("[1/5] x\n" + "noise\n".repeat(40))), null, "太早的进度行不算");

// 标记行
eq(dt(p("##PROGRESS 635/1000 华为云\n")), [635, 1000], "标记行 a/b");
eq(dt(p("##PROGRESS 65 papers\n" + "noise 3/4\n".repeat(50))), [65, null], "只有计数的标记行;远处的也认,压过猜测");
eq(p("##PROGRESS 65 x\n")?.pct ?? null, null, "没总数就没有百分比");
eq(dt(p("##PROGRESS 1/3\n##PROGRESS 1/8\n")), [1, 8], "换阶段取最新一行");
eq(dt(p("echo ##PROGRESS 65\n")), null, "不在行首的不算标记");
// OSC 9;4
eq(dt(p("build\x1b]9;4;1;42\x07 ok\n")), [42, 100], "OSC 9;4 百分比");
eq(dt(p("\x1b]9;4;1;42\x07\x1b]9;4;0\x07 done 3/4\n")), [3, 4], "OSC 清除后退回猜测");
eq(stripOsc("a\x1b]9;4;1;42\x07b"), "ab", "展示时剥掉 OSC");
eq(unmark("##PROGRESS 635/1000 华为云 x"), "华为云 x", "标记行展示去前缀");
// 速度
eq(fmtRate(2 / 1000), "2.0/s", "每秒");
eq(fmtRate(12 / 60000), "12/min", "每分钟");
eq(fmtRate(20 / 3600000), "20/h", "每小时");
