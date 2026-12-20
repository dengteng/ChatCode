// Shared by the standalone WebKit guest and the sandboxed HTML editor preview.
// Do not access app state here. This script executes inside the user's page.
(() => {
  const native = window === window.top && typeof window.ipc?.postMessage === "function";
  const send = msg => native && window.ipc.postMessage(msg);
  let enabled = false, selected = null, hover = null, raf = 0;
  const box = document.createElement("div");
  box.style.cssText = "display:none;position:fixed;pointer-events:none;z-index:2147483647;outline:2px solid #2878ff;background:rgba(40,120,255,.12);border-radius:3px;";
  function draw() {
    raf = 0;
    const el = selected || hover;
    if (!enabled || !el?.isConnected) { box.remove(); return; }
    if (!box.isConnected) document.documentElement.appendChild(box);
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { display:"block", left:r.left+"px", top:r.top+"px", width:r.width+"px", height:r.height+"px" });
  }
  function redraw() {
    if (enabled && !raf) raf = requestAnimationFrame(draw);
  }
  function toggle(on) {
    enabled = on;
    selected = hover = null;
    box.remove();
  }
  // Never include credentials, URL queries, form values or editable content in notes.
  function route() {
    const hash = location.hash.startsWith("#/") ? location.hash.split("?")[0] : "";
    return (location.origin + location.pathname + hash).slice(0, 500);
  }
  if (native) {
    Object.defineProperty(window, "__ccSelect", {value: toggle});
    let previous;
    const update = () => {
      const value = route();
      if (value !== previous) { previous = value; send("route:" + value); }
    };
    update();
    for (const method of ["pushState", "replaceState"]) {
      const original = history[method];
      history[method] = function (...args) {
        const result = original.apply(this, args);
        update();
        return result;
      };
    }
    for (const event of ["popstate","hashchange","pageshow"]) addEventListener(event, update);
  } else {
    addEventListener("message", e => {
      if (e.source === parent && typeof e.data?.ccPick === "boolean") toggle(e.data.ccPick);
    });
  }

  function describe(el) {
    const r = el.getBoundingClientRect(), css = getComputedStyle(el);
    const parts = [];
    for (let p=el; p && parts.length<6; p=p.parentElement) {
      if (p.id) { parts.unshift("#"+CSS.escape(p.id)); break; }
      const test = p.getAttribute("data-testid");
      if (test) { parts.unshift("[data-testid="+CSS.escape(test)+"]"); break; }
      const idx = p.parentElement ? Array.prototype.indexOf.call(p.parentElement.children,p)+1 : 1;
      parts.unshift(p.localName+":nth-child("+idx+")");
    }
    const line = el.closest("[data-cc-line]")?.getAttribute("data-cc-line");
    const text = el.closest("input,textarea,select,[contenteditable]") || el.querySelector("textarea,[contenteditable]") ? "" :
      (el.getAttribute("aria-label") || el.innerText || "").trim().replace(/\s+/g," ").slice(0,70);
    return [
      parts.join(" > ").slice(-280) + (line ? " (L"+line+")" : ""), text,
      Math.round(r.width)+"×"+Math.round(r.height)+" @ "+innerWidth+"×"+innerHeight,
      css.fontSize+" "+css.color, "background "+css.backgroundColor,
      "padding "+css.padding, "radius "+css.borderRadius
    ].filter(Boolean).join(" · ").slice(0,700);
  }

  addEventListener("keydown", e => {
    if (!enabled || e.key !== "Escape") return;
    e.preventDefault(); e.stopImmediatePropagation();
    toggle(false);
    if (native) send("cancel"); else parent.postMessage({ccCancel:true},"*");
  },true);
  addEventListener("pointermove",e=>{
    if (enabled && !selected) { hover=e.target; redraw(); }
  },true);
  addEventListener("scroll",redraw,true);
  addEventListener("resize",redraw);
  for (const type of ["pointerdown","pointerup","mousedown","mouseup","click","submit"]) {
    addEventListener(type,e=>{
      if (!enabled) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (type!=="click" || selected || !(e.target instanceof Element)) return;
      selected = e.target;
      redraw();
      const hint = describe(selected);
      if (native) send("pick:"+route()+"\n"+hint);
      else parent.postMessage({ccElement:hint},"*");
    },true);
  }
})();
