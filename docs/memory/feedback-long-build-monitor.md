---
name: feedback-long-build-monitor
description: "长时构建(tauri/cargo)必须增量监控,别让用户干等且看不到进展"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: c8075a0d-7a31-4e53-ab2a-be14ac6234cb
---

用户抱怨过后台任务(tauri build)进展更新不及时:等不及发了新消息问,才被告知已完成。

**Why:** 我上轮用 `npx tauri build 2>&1 | tail -40` 跑后台,`tail` 要等 EOF 才输出,中间任何进展都被吞掉;监控器 grep 的输出文件全程为空,所以全程无事件,用户只看到"任务运行中"。

**How to apply:** 长构建输出直接重定向到日志文件(不接 `tail`),如 `... > /tmp/build.log 2>&1`;再用 Monitor 增量 `tail -f` 该日志,过滤要覆盖进度与失败两类信号,例如 `grep -E --line-buffered "Compiling |Finished release|error\[|Error:|FAILED"`。让用户能实时看到编译到哪个 crate,失败也能第一时间被捕获。

**收尾:** 构建一完成,立刻 `TaskStop` 停掉那个 Monitor(它靠 EOF/超时才结束,`tail -f` 一直开着文件,不停会一直显示"后台任务运行中…")。别再留挂着。

**还有一个坑:** ChatCode app 会扫对话里的 Bash 后台任务(`Command running in background with ID: <id>`),只要后续没有任何工具调用引用过那个 id,气泡底部就永久挂着"后台任务运行中"。所以构建完成后必须引用任务 id 标记了结:优先 `TaskOutput(<id>)`(同轮、任务还在注册表里时);跨会话了就用 `ls`/`cat`/`tail` 后台任务自己的输出文件路径(`.../tasks/<id>.output`,路径含 id 且必定成功)。只读自己重定向的日志文件 `/tmp/*.log` 没用 —— 它不含任务 id。
