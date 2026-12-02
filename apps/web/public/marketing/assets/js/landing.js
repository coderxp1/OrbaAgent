/* Orba site behaviour */
(function () {
  "use strict";
  var doc = document.documentElement;
  doc.classList.remove("no-js");
  var reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* ---------- header ---------- */
  var hdr = $(".hdr");
  if (hdr) {
    var onScroll = function () { hdr.classList.toggle("scrolled", window.scrollY > 8); };
    onScroll(); window.addEventListener("scroll", onScroll, { passive: true });
    var mb = $(".menu-btn");
    if (mb) mb.addEventListener("click", function () {
      var open = hdr.classList.toggle("open");
      mb.setAttribute("aria-expanded", open ? "true" : "false");
    });
    if (mb) document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && hdr.classList.contains("open")) { hdr.classList.remove("open"); mb.setAttribute("aria-expanded", "false"); mb.focus(); }
    });
  }
  $$("[data-year]").forEach(function (el) { el.textContent = new Date().getFullYear(); });
  /* ---------- reveal on scroll ---------- */
  var rv = $$(".rv");
  if (reduce || !("IntersectionObserver" in window)) rv.forEach(function (el) { el.classList.add("in"); });
  else {
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
    rv.forEach(function (el) { io.observe(el); });
  }

  /* ---------- hero app: messages appear in sequence ---------- */
  var seq = $("[data-chat-seq]");
  if (seq && !reduce && "IntersectionObserver" in window) {
    var items = Array.prototype.slice.call(seq.children);
    var keep = 3;
    items.forEach(function (el, k) { if (k >= keep) el.classList.add("pending"); });
    var played = false;
    new IntersectionObserver(function (es, obs) {
      es.forEach(function (e) {
        if (!e.isIntersecting || played) return;
        played = true; obs.disconnect();
        items.slice(keep).forEach(function (el, k) { setTimeout(function () { el.classList.remove("pending"); }, 700 + k * 900); });
      });
    }, { threshold: 0.4 }).observe(seq);
  }

  /* ---------- jobs: phone follows the selected agent ---------- */
  var jobs = $$(".job[data-job]"), phChat = $("[data-ph-chat]");
  if (jobs.length && phChat) {
    var phName = $("[data-ph-name]"), phCap = $("[data-ph-cap]"), phField = $("[data-ph-field]");
    var pick = function (job) {
      var i = job.getAttribute("data-job"), t = $('template[data-chat="' + i + '"]');
      if (!t || job.getAttribute("aria-pressed") === "true") return;
      jobs.forEach(function (x) { x.setAttribute("aria-pressed", x === job ? "true" : "false"); });
      phChat.classList.add("swap");
      setTimeout(function () {
        phChat.innerHTML = t.innerHTML;
        var botEl = job.querySelector(".job-hd .bot");
        phName.innerHTML = (botEl ? botEl.outerHTML : "") + "<span></span>";
        phName.lastChild.textContent = t.getAttribute("data-name");
        phCap.textContent = t.getAttribute("data-cap");
        phField.textContent = "Message " + t.getAttribute("data-name") + "\u2026";
        phChat.classList.remove("swap");
      }, reduce ? 0 : 220);
    };
    jobs.forEach(function (job) {
      job.addEventListener("click", function () { pick(job); });
      job.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(job); } });
    });
  }

  /* ---------- jobs carousel ---------- */
  var track = $("[data-track]");
  if (track) {
    var prev = $("[data-prev]"), next = $("[data-next]");
    var by = function () { var c = track.querySelector(".job"); return c ? c.getBoundingClientRect().width + 16 : 320; };
    var upd = function () { prev.disabled = track.scrollLeft < 4; next.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 4; };
    prev.addEventListener("click", function () { track.scrollBy({ left: -by(), behavior: reduce ? "auto" : "smooth" }); });
    next.addEventListener("click", function () { track.scrollBy({ left: by(), behavior: reduce ? "auto" : "smooth" }); });
    track.addEventListener("scroll", upd, { passive: true }); window.addEventListener("resize", upd); upd();
  }

  /* ---------- tabs ---------- */
  $$("[role=tablist]").forEach(function (list) {
    var tabs = $$("[role=tab]", list);
    var select = function (t) {
      tabs.forEach(function (x) {
        var on = x === t;
        x.setAttribute("aria-selected", on ? "true" : "false");
        x.tabIndex = on ? 0 : -1;
        var p = document.getElementById(x.getAttribute("aria-controls"));
        if (p) p.hidden = !on;
      });
    };
    tabs.forEach(function (t, idx) {
      t.addEventListener("click", function () { select(t); });
      t.addEventListener("keydown", function (e) {
        var d = (e.key === "ArrowDown" || e.key === "ArrowRight") ? 1 : (e.key === "ArrowUp" || e.key === "ArrowLeft") ? -1 : 0;
        if (!d) return; e.preventDefault();
        var n = tabs[(idx + d + tabs.length) % tabs.length]; select(n); n.focus();
      });
    });
  });
})();
