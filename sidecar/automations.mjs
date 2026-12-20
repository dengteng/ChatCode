import fs from "node:fs";
import {randomUUID} from "node:crypto";

// Local wall time. Skip missed occurrences instead of replaying a backlog on wake.
export function nextRun(task, now = Date.now()) {
  const d = new Date(now);
  const [h,m] = task.time.split(":").map(Number);
  if (task.frequency === "hourly") {
    d.setMinutes(m,0,0);
    if (+d <= now) d.setHours(d.getHours()+1);
  } else {
    d.setHours(h,m,0,0);
    const weekly = task.frequency === "weekly";
    if (weekly) d.setDate(d.getDate() + (task.day - d.getDay()+7)%7);
    if (+d <= now) d.setDate(d.getDate()+(weekly ? 7 : 1));
  }
  return +d;
}
export function scheduler(file, lookup, busy, deliver, notify = () => {}) {
  let tasks = [];
  try {
    tasks = JSON.parse(fs.readFileSync(file,"utf8"));
    for(const task of tasks) for(const r of task.history) if(r.status==="running") r.status="interrupted";
  } catch(e) { if(e.code!=="ENOENT") console.error("automations",e); tasks=[]; }
  function save(next) {
    fs.writeFileSync(file+".tmp",JSON.stringify(next),{mode:0o600});
    fs.renameSync(file+".tmp",file);
    tasks=next;
    notify(tasks);
  }
  function finish(sessionId,status) {
    const task=tasks.find(x=>x.sessionId===sessionId && x.history[0]?.status==="running");
    if(!task) return;
    task.history[0].status=status;
    try { save(tasks); } catch(e) { console.error("automation history",e); }
  }
  function run(task,manual) {
    const entry=lookup(task.sessionId);
    if (!entry || task.cwd !== entry.cwd) throw Error("主会话不可用或项目目录已变化，请重新选择会话");
    if (busy(entry)) {
      if (manual) throw Error("会话忙碌或工作目录已改变，请稍后再试");
      return;
    }
    const now=Date.now();
    const row={at:now,status:"running"};
    const updated={...task,next:manual?task.next:nextRun(task,now),history:[row,...task.history].slice(0,20)};
    save(tasks.map(x=>x===task?updated:x));
    try { deliver(entry,task.prompt); }
    catch(e) { finish(entry.id,"failed"); throw e; }
  }
  function action({action,id,draft}) {
    const old=tasks.find(x=>x.id===id);
    if(action==="list") return tasks;
    if(id && !old) throw Error("任务不存在");
    if(action==="save") {
      const {sessionId,frequency,time,day}=draft;
      const name=String(draft.name||"").trim(),prompt=String(draft.prompt||"").trim();
      if(!name || !prompt || !lookup(sessionId) || !["hourly","daily","weekly"].includes(frequency)
        || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || !Number.isInteger(day) || day<0 || day>6)
        throw Error("请检查任务名称、会话、时间和指令");
      if(old?.history[0]?.status==="running") throw Error("任务运行中");
      const task={id:id||randomUUID(),sessionId,cwd:lookup(sessionId).cwd,name,prompt,frequency,time,day,enabled:old?.enabled??true,history:old?.history||[]};
      task.next=nextRun(task);
      save(old ? tasks.map(x=>x===old?task:x) : [...tasks,task]);
    } else if(!old) throw Error("任务不存在");
    else if(action==="run") run(old,true);
    else if(action==="toggle") save(tasks.map(x=>x===old?{...x,enabled:!x.enabled,next:nextRun(x)}:x));
    else if(action==="delete") save(tasks.filter(x=>x!==old));
    else throw Error("未知操作");
    return tasks;
  }
  function tick() {
    for(const t of tasks) {
      if(!t.enabled || t.next>Date.now()) continue;
      try {
        const entry=lookup(t.sessionId);
        if (!entry || entry.cwd !== t.cwd) { action({action:"toggle",id:t.id}); continue; }
        run(t,false);
      } catch(e) { console.error("automation",e); }
    }
  }
  return {action,tick,finish};
}
