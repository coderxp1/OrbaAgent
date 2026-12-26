"use strict";
// Isolated world only. No IPC, access tokens or native globals are
// exported to the workspace or to untrusted preview documents.
if (process.isMainFrame && location.origin === "http://127.0.0.1:41731") {
  const get = key => { try { return localStorage.getItem("orba.desktop." + key); } catch {return null;} };
  const save = (key,value) => { try { localStorage.setItem("orba.desktop." + key,value); } catch {} };
  // Next may replace the document body on hydration, route recovery
  // or an HMR refresh. Do not write to the server-rendered tree before
  // hydration. Reattach chrome after a replacement without touching
  // conversation markup or creating multiple keyboard handlers.
  const initialize = () => {
    let html = document.documentElement;
    const bar = document.createElement("header");
    bar.id = "orba-desktop";
    bar.setAttribute("aria-label","OrbaAgent desktop controls");
    function action(name, label, shape, handler) {
      const b = document.createElement("button");
      b.id = "orba-desktop-"+name;
      b.type = "button";
      b.title = label;
      b.setAttribute("aria-label",label);
      const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
      svg.setAttribute("viewBox","0 0 24 24");
      svg.setAttribute("aria-hidden","true");
      const path = document.createElementNS(svg.namespaceURI,"path");
      path.setAttribute("d",shape);
      svg.append(path);
      b.append(svg);
      b.addEventListener("click",handler);
      bar.append(b);
      return b;
    }
    const sidebar = action("sidebar","Toggle sidebar (Ctrl+B)",
      "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M9 4v16",
      () => collapse(html.dataset.orbaRail !== "closed"));
    function collapse(closed) {
      html.dataset.orbaRail = closed ? "closed":"open";
      sidebar.setAttribute("aria-expanded",String(!closed));
      save("rail",html.dataset.orbaRail);
    }
    collapse(get("rail")==="closed");
    action("back","Back","M15 5l-7 7 7 7",()=>history.back());
    action("forward","Forward","M9 5l7 7-7 7",()=>history.forward());
    const brand = document.createElement("a");
    brand.href = "/app";
    brand.title = "OrbaAgent workspace";
    const logo = document.createElement("img");
    logo.src = "/brand/orba-mark-180.png";
    logo.alt = "";
    brand.append(logo,"OrbaAgent");
    bar.append(brand);
    const space = document.createElement("span");
    space.className = "grow";
    bar.append(space);
    const theme = action("theme","Appearance","",()=>apply(html.dataset.orbaMode !== "light"));
    function apply(light) {
      html.dataset.orbaMode = light ? "light":"dark";
      const label = light ? "Switch to dark theme":"Switch to light theme";
      theme.title = label;
      theme.setAttribute("aria-label",label);
      theme.querySelector("path").setAttribute("d",light ?
        "M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z" :
        "M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0 M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1");
      save("mode",html.dataset.orbaMode);
    }
    apply(get("mode")==="light");
    const panel = document.createElement("nav");
    panel.id = "orba-account-panel";
    panel.popover = "auto";
    panel.setAttribute("aria-label","Workspace settings");
    const account = action("account","Account and workspace settings",
      "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M15 9a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M6 18a7 5 0 0 1 12 0",
      () => panel.togglePopover());
    account.setAttribute("aria-controls",panel.id);
    account.setAttribute("aria-expanded","false");
    panel.addEventListener("toggle",e => account.setAttribute("aria-expanded",String(e.newState==="open")));
    for (const [label, route] of [["My projects","projects"],["Skills","settings/skills"],
      ["Agents","settings/agents"],["Permissions","settings/permissions"],["Connections","integrations/marketplace"]]) {
      const link = document.createElement("a");
      link.textContent=label;
      link.href="/app/"+route;
      panel.append(link);
    }
    bar.append(panel);
    function restore() {
      if (!document.body || !document.documentElement) return;
      html = document.documentElement;
      if (bar.parentElement !== document.body) document.body.append(bar);
      if (!html.dataset.orbaMode) apply(get("mode")==="light");
      if (!html.dataset.orbaRail) collapse(get("rail")==="closed");
    }
    restore();
    const observer = new MutationObserver(restore);
    observer.observe(document, {childList:true,subtree:true,attributes:true,attributeFilter:["data-orba-mode","data-orba-rail"]});
    window.addEventListener("keydown",event=>{
      if (event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase()==="b" &&
          !event.target.closest?.("input,textarea,[contenteditable=true]") &&
          document.querySelector(".orba-chat-shell") && innerWidth>=768) {
        event.preventDefault();
        sidebar.click();
      }
    });
  };
  const ready = () => setTimeout(initialize,350);
  if (document.readyState==="complete") ready();
  else window.addEventListener("load", ready, {once:true});
}
