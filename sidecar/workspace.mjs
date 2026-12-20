import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";

const exec = promisify(execFile);
async function git(cwd, ...args) {
  const {stdout} = await exec("git", args, {cwd, timeout: 30000, maxBuffer: 4e6,
    env: {...process.env, GIT_TERMINAL_PROMPT:"0", GIT_MERGE_AUTOEDIT:"no"}});
  return stdout.trim();
}
async function branch(cwd) {
  const name = await git(cwd,"branch","--show-current");
  if (!name) throw Error("请先切换到本地分支");
  return name;
}
export async function createWorktree(parent, dir, title) {
  const root = await git(parent.cwd,"rev-parse","--show-toplevel");
  const base = await branch(root);
  const start = await git(root,"rev-parse","--verify","HEAD");
  const id = randomUUID();
  const head = "chatcode/" + id.slice(0, 12);
  const folder = path.join(dir,id);
  await mkdir(dir,{recursive:true});
  const relative = path.relative(root,await realpath(parent.cwd));
  if (relative && !(await git(root,"ls-tree","-d",start,"--",relative)))
    throw Error("当前目录尚未提交，不能创建隔离目录");
  await git(root,"worktree","add","-b",head,folder,start);
  return {id, cwd:path.join(folder,relative), title, inheritFrom:parent.id, createdAt:Date.now(),
    model:parent.model, effort:parent.effort, permMode:"default", autoApprove:!!parent.autoApprove,
    sdkSessionId:null, workspace:{base,head,start,folder}};
}
async function ancestor(root, from, to) {
  try { await git(root,"merge-base","--is-ancestor",from,to); return true; }
  catch(e) { if(e.code===1) return false; throw e; }
}
export async function finishWorktree(parent, child, dir, merge) {
  const {base,head,folder,start} = child.workspace;
  if (folder !== path.join(dir,child.id) || child.inheritFrom !== parent.id ||
      await realpath(folder) !== await realpath(await git(folder,"rev-parse","--show-toplevel")) ||
      await branch(folder) !== head) throw Error("隔离目录或分支已变化，请先检查");
  const root = await git(parent.cwd,"rev-parse","--show-toplevel");
  if (await git(folder,"status","--porcelain","--untracked-files=normal"))
    throw Error("隔离目录还有未提交的文件，请先在当前标签的分支面板提交");
  const tip = await git(folder,"rev-parse","HEAD");
  if (!(await ancestor(root,start,tip))) throw Error("子分支历史发生变化，请检查后再合入");
  if (merge) {
    if (await branch(root)!==base) throw Error("请将主会话切回 " + base);
    if (await git(root,"status","--porcelain")) throw Error("主会话有未提交的改动，请先提交或暂存到 stash");
    if (!(await ancestor(root,tip,"HEAD"))) {
      const ff = await ancestor(root,"HEAD",tip);
      if (!ff) {
        try { await git(root,"merge-tree","--write-tree","HEAD",tip); }
        catch(e) { throw Error("无法自动合入，请先在子会话合并 " + base + " 并处理冲突。\n" + (e.stderr || e.stdout || e.message).slice(0,400)); }
      }
      await git(root,"merge",ff ? "--ff-only":"--no-edit",tip);
    }
  }
  // 不强删。合入失败或还有改动时保留工作树供用户继续处理。
  if (await git(folder,"rev-parse","HEAD") !== tip || await branch(folder)!==head)
    throw Error("子分支已更新，请重新检查");
  const merged = await ancestor(root,tip,"refs/heads/"+base);
  await git(root,"worktree","remove",folder);
  if (merged) {
    try { await git(root,"update-ref","-d","refs/heads/"+head,tip); return {}; }
    catch { /* Ref changed. Keep it. */ }
  }
  return {kept:head};
}
