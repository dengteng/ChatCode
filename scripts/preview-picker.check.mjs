// node --test scripts/preview-picker.check.mjs
// Exercise the same script loaded at document start in WebKit and in srcDoc.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../src/lib/preview-picker.js", import.meta.url), "utf8");
function setup(native) {
  const messages = [], listeners = new Map();
  const postMessage = value => messages.push(value);
  const location = new URL("http://localhost:4000/app?private=yes");
  const window = { ipc: {postMessage} };
  const parent = native ? window : {postMessage};
  window.top = parent;
  const history = {
    pushState(_, __, url) { location.href = new URL(url, location).href; },
    replaceState(_, __, url) { location.href = new URL(url, location).href; },
  };
  class Element {
    id = "save";
    innerText = "Save";
    getAttribute() { return null; }
    closest() { return null; }
    querySelector() { return null; }
    getBoundingClientRect() { return {width:80,height:32}; }
  }
  runInNewContext(script, {
    window, parent, history, location, Element, CSS:{escape: String},
    innerWidth:1000, innerHeight:700, getComputedStyle:()=>({borderRadius:"12px"}),
    document:{createElement:()=>({style:{},remove(){}})},
    requestAnimationFrame:()=>1,
    addEventListener:(name,handler)=>listeners.set(name,handler),
  });
  const fire = (name, detail) => {
    let stopped = false;
    listeners.get(name)({preventDefault(){stopped=true;},stopImmediatePropagation(){},...detail});
    return stopped;
  };
  return {window, history, messages, fire, parent, target:new Element()};
}

test("SPA routes, dynamic element and Escape", () => {
  const {window,history,messages,fire,target}=setup(true);
  assert.equal(fire("click",{target}),false);
  history.pushState({}, "", "/edit?token=private#/panel?key=hidden");
  assert.equal(messages.at(-1),"route:http://localhost:4000/edit#/panel");
  window.__ccSelect(true);
  assert.ok(fire("click",{target}));
  assert.match(messages.at(-1),/^pick:http:\/\/localhost:4000\/edit#\/panel\n#save · Save · 80×32 @ 1000×700/);
  assert.doesNotMatch(messages.join(""),/private|hidden/);
  assert.ok(fire("keydown",{key:"Escape"}));
  assert.equal(messages.at(-1),"cancel");
  assert.equal(fire("click",{target}),false);
});

test("editor only accepts the parent window and skips input content", () => {
  const {messages,fire,parent,target}=setup(false);
  fire("message",{source:{},data:{ccPick:true}});
  assert.equal(fire("click",{target}),false);
  fire("message",{source:parent,data:{ccPick:true}});
  target.closest = selector => selector.includes("input") ? target : null;
  target.innerText="secret";
  assert.ok(fire("click",{target}));
  assert.match(messages[0].ccElement,/#save/);
  assert.doesNotMatch(messages[0].ccElement,/secret/);
});
