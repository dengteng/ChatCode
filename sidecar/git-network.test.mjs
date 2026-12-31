import assert from "node:assert/strict";
import {gitProxyConfig,gitNetworkCommand,gitEnv} from "./git-network.mjs";
import {spawn} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import net from "node:net";
import {once} from "node:events";
import {setTimeout as sleep} from "node:timers/promises";
import WebSocket from "ws";

for (const url of ["http://evil.invalid:80","http://localhost:0","http://user@localhost:80","http://localhost:65536","http://localhost:80;id"])
  assert.throws(()=>gitProxyConfig(url));
assert.deepEqual(gitEnv(gitProxyConfig("")),{});
assert.equal(gitEnv(gitProxyConfig("socks5://localhost:1080"),{}).GIT_CONFIG_VALUE_0,"socks5h://localhost:1080");
for(const cmd of ["git pull","git -C 'a b' fetch","git push -u origin main","git ls-remote origin","git clone repo"])
  assert(gitNetworkCommand(cmd));
assert(!gitNetworkCommand("git status"));

const dir = mkdtempSync(join(tmpdir(),"cc-git-"));
const listen = async server => {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  return server.address().port;
};
const proxy = net.createServer();
const url = "http://127.0.0.1:" + await listen(proxy);
const reserve = net.createServer();
const port = await listen(reserve);
reserve.close();
const child = spawn(process.execPath,["sidecar/server.mjs"],{stdio:"ignore",env:{
  ...process.env, CHAT_CODE_DATA_DIR:dir, CHAT_CODE_PORT:String(port), CHAT_CODE_TOKEN:"",
  GIT_CONFIG_GLOBAL:"/dev/null",NO_PROXY:"",no_proxy:""
}});
let ws;
const sockets = new Set();
const deadline = setTimeout(()=>{child.kill();process.exit(1)},15000);
try {
  for(let i=0;i<60;i++){
    ws=new WebSocket("ws://127.0.0.1:"+port);
    try {await once(ws,"open"); break;} catch {await sleep(100);}
  }
  assert.equal(ws.readyState, WebSocket.OPEN);
  const send = body => ws.send(JSON.stringify(body));
  const wait = predicate => new Promise(resolve=>{
    function handler(raw) {
      const m=JSON.parse(raw);
      if(predicate(m)){ ws.off("message",handler); resolve(m); }
    }
    ws.on("message",handler);
  });
  async function settings(data){
    const reply=wait(m=>m.reqId==="settings");
    send({type:"git_proxy",reqId:"settings",...data});
    return await reply;
  }
  assert((await settings({url,ssh:true})).ok);
  assert.equal((await settings({})).url,url);
  assert.equal((await settings({url:"http://bad"})).ok,false);
  for (const [runId,target,expected] of [
    ["https","https://example.invalid/test","CONNECT example.invalid:443"],
    ["ssh","git@example.invalid:test","CONNECT example.invalid:22"]
  ]) {
    const result=wait(m=>m.type==="terminal_result" && m.runId===runId);
    const connected=once(proxy,"connection");
    send({type:"terminal_command",sessionId:"home:"+dir,runId,command:"git ls-remote "+target});
    const [socket]=await connected;
    sockets.add(socket);
    const [data]=await once(socket,"data");
    assert(String(data).startsWith(expected));
    const closed=once(socket,"close");
    send({type:"cancel_git",runId});
    assert.equal((await result).exitCode,130);
    await closed;
    console.log(runId,"proxy + cancellation OK");
  }
  assert.equal((await settings({url:""})).ssh,false);
} finally {
  clearTimeout(deadline);
  ws?.terminate();
  for(const s of sockets) s.destroy();
  proxy.close();
  child.kill();
  await once(child,"exit");
  rmSync(dir,{recursive:true,force:true});
}
