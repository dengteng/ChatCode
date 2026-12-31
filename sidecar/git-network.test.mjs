import assert from "node:assert/strict";
import {gitProxySettings,parseSystemProxy,gitProxyConfig,gitNetworkCommand,gitEnv} from "./git-network.mjs";
import {spawn} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import net from "node:net";
import {once} from "node:events";
import {setTimeout as sleep} from "node:timers/promises";
import WebSocket from "ws";

for (const url of ["http://evil.invalid:80","http://localhost:0","http://user@localhost:80","http://localhost:65536","http://localhost:80;id"])
  assert.throws(()=>gitProxyConfig(url));
const system = (port, kind="HTTPS", host="127.0.0.1") => `
  ${kind}Enable : 1
  ${kind}Proxy : ${host}
  ${kind}Port : ${port}`;
const snapshot = fields => parseSystemProxy("<dictionary> {\n" + fields + "\n}");
const auto = gitProxySettings();
assert.equal(auto.mode, "system");
assert.deepEqual(gitEnv(auto, {}, ()=>""), {});
assert.equal(snapshot(system(1234).replace("Enable : 1","Enable : 0")), "");
assert.equal(snapshot(system(65536)), "");
assert.equal(snapshot(system(8888, "HTTP", "external.invalid")), "");
assert.equal(snapshot(system(1080,"SOCKS","localhost")), "socks5h://localhost:1080");
assert.equal(snapshot(system(7878,"HTTP")), "http://127.0.0.1:7878");
assert.equal(snapshot(system(7897)+system(8080,"HTTP")+"\n __SCOPED__ : <dictionary> {"+system(99)+"\n }"),"http://127.0.0.1:7897");
assert.throws(()=>gitProxySettings({mode:"manual"}));
assert.throws(()=>gitProxySettings({mode:"invalid"}));
const unexpected = () => assert.fail("must not detect");
const manual = {url:"http://localhost:7897",ssh:true};
assert.equal(gitProxySettings(manual).mode,"manual");
assert.equal(gitEnv(manual,{},unexpected).GIT_CONFIG_VALUE_0,manual.url);
const off = gitEnv({...manual,mode:"off"},{},unexpected);
assert.equal(off.GIT_CONFIG_VALUE_0,"");
assert.equal(off.GIT_CONFIG_COUNT,"1");
let active = system(7897);
const read = () => gitEnv({...manual,mode:"system"}, {}, ()=>snapshot(active));
assert.equal(read().GIT_CONFIG_VALUE_0,"http://127.0.0.1:7897");
active = system(1080,"SOCKS");
assert.match(read().GIT_CONFIG_VALUE_1,/-X 5 -x 127.0.0.1:1080/);
active = "";
assert.deepEqual(read(),{});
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
// Stub only scutil in the isolated sidecar. Keep the shell and Git real.
const snapshotFile = join(dir,"scutil.txt");
const preload = join(dir,"scutil.mjs");
writeFileSync(snapshotFile,"<dictionary> {"+system(1)+"\n}");
writeFileSync(preload, `
  import cp from "node:child_process";
  import {syncBuiltinESMExports} from "node:module";
  import {readFileSync} from "node:fs";
  const exec = cp.execFileSync;
  cp.execFileSync = (bin,...args) => bin === "/usr/sbin/scutil"
    ? readFileSync(${JSON.stringify(snapshotFile)},"utf8") : exec(bin,...args);
  syncBuiltinESMExports();
`);
const child = spawn(process.execPath,["--import",preload,"sidecar/server.mjs"],{stdio:"ignore",env:{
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
  assert.equal((await settings({})).mode,"system");
  assert.equal((await settings({mode:"off"})).mode,"off");
  assert.equal((await settings({mode:"manual",url:""})).ok,false);
  assert.equal((await settings({})).mode,"off");
  assert.equal((await settings({mode:"system",url,ssh:true})).mode,"system");
  assert.equal((await settings({})).url,url);
  assert.equal((await settings({url,ssh:true})).mode,"manual");
  assert.equal((await settings({})).url,url);
  assert.equal((await settings({url:"http://bad"})).ok,false);
  for (const [runId,target,expected] of [
    ["https","https://example.invalid/test","CONNECT example.invalid:443"],
    ["ssh","git@example.invalid:test","CONNECT example.invalid:22"],
    ...process.platform === "darwin" ? [["auto","https://example.invalid/test","CONNECT example.invalid:443"]] : []
  ]) {
    if (runId === "auto") {
      assert.equal((await settings({mode:"system",url:""})).detected,"http://127.0.0.1:1");
      writeFileSync(snapshotFile,"<dictionary> {"+system(proxy.address().port)+"\n}");
    }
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
  writeFileSync(snapshotFile,"<dictionary> {\n}");
  assert.equal((await settings({})).detected,"");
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
