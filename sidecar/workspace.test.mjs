import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync,mkdirSync,writeFileSync,existsSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createWorktree,finishWorktree} from "./workspace.mjs";

const git=(cwd,...args)=>execFileSync("git", args,{cwd,encoding:"utf8"}).trim();
const commit=(cwd,name,text)=>{
  writeFileSync(join(cwd,name),text);
  git(cwd,"add",name);
  git(cwd,"commit","-qm",text);
};
async function fixture(t){
  const root=mkdtempSync(join(tmpdir(),"cc-work-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cwd=join(root,"project"),dir=join(root,"work trees");
  mkdirSync(cwd);
  git(cwd,"init","-q","-b","main");
  git(cwd,"config","user.email","qa@example.com");
  git(cwd,"config","user.name","QA");
  git(cwd,"config","commit.gpgSign","false");
  commit(cwd,"a","initial");
  const p={id:"root",cwd};
  const c=await createWorktree(p,dir,"one");
  return {cwd,c,finish:merge=>finishWorktree(p,c,dir,merge)};
}
test("isolated edits, dirty guards, clean non-fast-forward merge",async t=>{
  const {cwd,c,finish}=await fixture(t);
  writeFileSync(join(c.cwd,"b"),"draft");
  assert.ok(!existsSync(join(cwd,"b")));
  await assert.rejects(finish(false),/未提交/);
  commit(c.cwd,"b","feature");
  writeFileSync(join(cwd,"a"),"draft");
  await assert.rejects(finish(true),/未提交/);
  commit(cwd,"a","parent");
  await finish(true);
  assert.ok(!existsSync(c.cwd));
  assert.equal(git(cwd,"show","HEAD:b"),"feature");
  assert.equal(git(cwd,"branch","--list",c.workspace.head),"");
});
test("conflicts leave main clean, closing preserves unmerged branch",async t=>{
  const {cwd,c,finish}=await fixture(t);
  commit(c.cwd,"a","feature");
  commit(cwd,"a","parent");
  await assert.rejects(finish(true),/冲突/);
  assert.equal(git(cwd,"status","--porcelain"),"");
  assert.equal(git(cwd,"show","HEAD:a"),"parent");
  assert.equal((await finish(false)).kept,c.workspace.head);
  assert.equal(git(cwd,"show",c.workspace.head+":a"),"feature");
});
test("changing the parent branch blocks merge",async t=>{
  const {cwd,c,finish}=await fixture(t);
  git(cwd,"checkout","-qb","other");
  await assert.rejects(finish(true),/切回/);
  assert.ok(existsSync(c.cwd));
});
