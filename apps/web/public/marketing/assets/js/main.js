/* Orba site behaviour */
(function () {
  "use strict";
  var doc = document.documentElement;
  doc.classList.remove("no-js");
  var cfg = window.ORBA_CONFIG || {};
  var Auth = window.OrbaAuth;
  var page = document.body.getAttribute("data-page");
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
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && hdr.classList.contains("open")) { hdr.classList.remove("open"); mb.setAttribute("aria-expanded", "false"); mb.focus(); }
    });
  }
  $$("[data-year]").forEach(function (el) { el.textContent = new Date().getFullYear(); });
  $$("[data-contact]").forEach(function (el) {
    if (cfg.CONTACT_EMAIL) { el.href = "mailto:" + cfg.CONTACT_EMAIL + (el.dataset.subject ? "?subject=" + encodeURIComponent(el.dataset.subject) : ""); if (el.dataset.contact === "text") el.textContent = cfg.CONTACT_EMAIL; }
  });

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

  /* ---------- auth-aware header ---------- */
  if (Auth && Auth.configured()) {
    Auth.getSession().then(function (s) {
      if (!s) return;
      $$("[data-auth=signin]").forEach(function (a) { a.textContent = "Account"; a.href = "account.html"; });
      $$("[data-auth=signup]").forEach(function (a) { a.hidden = true; });
    });
  }

  /* ---------- helpers ---------- */
  function msg(el, kind, text) { if (!el) return; el.className = "notice form-msg " + (kind || ""); el.textContent = text || ""; if (!text) el.className = "form-msg"; }
  function busy(btn, on, label) {
    if (!btn) return;
    if (on) { btn.dataset.label = btn.innerHTML; btn.setAttribute("aria-busy", "true"); btn.disabled = true; btn.innerHTML = '<span class="spinner" aria-hidden="true"></span>' + (label || "Please wait\u2026"); }
    else { btn.removeAttribute("aria-busy"); btn.disabled = false; if (btn.dataset.label) btn.innerHTML = btn.dataset.label; }
  }
  var params = new URLSearchParams(location.search);
  var hashParams = new URLSearchParams(location.hash.replace(/^#/, ""));
  function notConfigured(box) {
    msg(box, "warn", "Sign-in isn\u2019t connected yet. Add your Supabase URL and anon key in assets/js/config.js.");
  }
  function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v); }

  /* ---------- OAuth buttons (login + signup) ---------- */
  $$("[data-oauth]").forEach(function (btn) {
    var provider = btn.getAttribute("data-oauth");
    if (cfg.OAUTH_PROVIDERS && cfg.OAUTH_PROVIDERS.indexOf(provider) === -1) { btn.hidden = true; return; }
    btn.addEventListener("click", function () {
      var box = $(".form-msg");
      if (!Auth || !Auth.configured()) return notConfigured(box);
      busy(btn, true, "Redirecting\u2026");
      Auth.oauth(provider, params.get("next")).catch(function (e) { busy(btn, false); msg(box, "err", Auth.friendly(e)); });
    });
  });

  /* ---------- sign in ---------- */
  if (page === "login") {
    var f = $("#login-form"), box = $(".form-msg");
    if (!Auth || !Auth.configured()) notConfigured(box);
    var err = params.get("error_description") || hashParams.get("error_description");
    if (err) msg(box, "err", err);
    if (params.get("reset") === "1") msg(box, "ok", "Password updated. Sign in with your new password.");
    // already signed in?
    if (Auth && Auth.configured()) Auth.getSession().then(function (s) { if (s) location.replace(Auth.safeNext(params.get("next"))); });
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      var email = f.email.value.trim(), pw = f.password.value, btn = $("button[type=submit]", f);
      f.email.setAttribute("aria-invalid", validEmail(email) ? "false" : "true");
      if (!validEmail(email)) return msg(box, "err", "Enter a valid e-mail address.");
      if (!pw) return msg(box, "err", "Enter your password.");
      if (!Auth.configured()) return notConfigured(box);
      busy(btn, true, "Signing in\u2026"); msg(box);
      Auth.signIn(email, pw).then(function () { location.replace(Auth.safeNext(params.get("next"))); })
        .catch(function (er) { busy(btn, false); msg(box, "err", Auth.friendly(er)); });
    });
  }

  /* ---------- sign up ---------- */
  if (page === "signup") {
    var sf = $("#signup-form"), sbox = $(".form-msg");
    if (!Auth || !Auth.configured()) notConfigured(sbox);
    sf.addEventListener("submit", function (e) {
      e.preventDefault();
      var name = sf.name.value.trim(), email = sf.email.value.trim(), pw = sf.password.value, btn = $("button[type=submit]", sf);
      if (name.length < 2) return msg(sbox, "err", "Please enter your name.");
      if (!validEmail(email)) { sf.email.setAttribute("aria-invalid", "true"); return msg(sbox, "err", "Enter a valid e-mail address."); }
      sf.email.setAttribute("aria-invalid", "false");
      if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return msg(sbox, "err", "Use at least 8 characters, including a letter and a number.");
      if (!sf.terms.checked) return msg(sbox, "err", "Please accept the Terms and Privacy Policy.");
      if (!Auth.configured()) return notConfigured(sbox);
      busy(btn, true, "Creating account\u2026"); msg(sbox);
      Auth.signUp(email, pw, name, params.get("next")).then(function (data) {
        if (data && data.session) return location.replace(Auth.takeNext());
        busy(btn, false); sf.reset();
        msg(sbox, "ok", "Almost there! We sent a confirmation link to " + email + ". Open it to activate your account.");
      }).catch(function (er) { busy(btn, false); msg(sbox, "err", Auth.friendly(er)); });
    });
  }

  /* ---------- forgot password ---------- */
  if (page === "forgot") {
    var ff = $("#forgot-form"), fbox = $(".form-msg");
    if (!Auth || !Auth.configured()) notConfigured(fbox);
    ff.addEventListener("submit", function (e) {
      e.preventDefault();
      var email = ff.email.value.trim(), btn = $("button[type=submit]", ff);
      if (!validEmail(email)) return msg(fbox, "err", "Enter a valid e-mail address.");
      if (!Auth.configured()) return notConfigured(fbox);
      busy(btn, true, "Sending\u2026");
      Auth.resetPassword(email).then(function () {
        busy(btn, false);
        // Same message whether or not the account exists (no user enumeration)
        msg(fbox, "ok", "If an account exists for " + email + ", a reset link is on its way.");
      }).catch(function (er) { busy(btn, false); msg(fbox, "err", Auth.friendly(er)); });
    });
  }

  /* ---------- reset password ---------- */
  if (page === "reset") {
    var rf = $("#reset-form"), rbox = $(".form-msg");
    if (!Auth || !Auth.configured()) { notConfigured(rbox); }
    else Auth.getSession().then(function (s) {
      if (!s) { msg(rbox, "err", "This reset link is invalid or has expired. Request a new one."); rf.hidden = true; }
    });
    rf.addEventListener("submit", function (e) {
      e.preventDefault();
      var pw = rf.password.value, pw2 = rf.confirm.value, btn = $("button[type=submit]", rf);
      if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return msg(rbox, "err", "Use at least 8 characters, including a letter and a number.");
      if (pw !== pw2) return msg(rbox, "err", "Passwords don\u2019t match.");
      busy(btn, true, "Saving\u2026");
      Auth.updatePassword(pw).then(function () { return Auth.signOut(); })
        .then(function () { location.replace("login.html?reset=1"); })
        .catch(function (er) { busy(btn, false); msg(rbox, "err", Auth.friendly(er)); });
    });
  }

  /* ---------- OAuth / e-mail confirmation callback ---------- */
  if (page === "callback") {
    var cbox = $(".form-msg"), title = $("[data-cb-title]");
    var e1 = params.get("error_description") || hashParams.get("error_description");
    var fail = function (t) { if (title) title.textContent = "Sign-in didn\u2019t complete"; msg(cbox, "err", t); $("[data-cb-actions]").hidden = false; };
    if (e1) fail(e1);
    else if (!Auth || !Auth.configured()) { if (title) title.textContent = "Not configured"; notConfigured(cbox); $("[data-cb-actions]").hidden = false; }
    else {
      var c = Auth.client(), code = params.get("code");
      var done = function () { location.replace(Auth.takeNext()); };
      // supabase-js exchanges ?code= automatically (detectSessionInUrl); getSession waits for it.
      Auth.getSession().then(function (s) {
        if (s) return done();
        if (!code) return fail("No sign-in data found. Please try again.");
        return c.auth.exchangeCodeForSession(code).then(function (r) { if (r.error) throw r.error; done(); });
      }).catch(function (er) { fail(Auth.friendly(er)); });
    }
  }

  /* ---------- account ---------- */
  if (page === "account") {
    var abox = $(".form-msg");
    if (!Auth || !Auth.configured()) { notConfigured(abox); }
    else Auth.getSession().then(function (s) {
      if (!s) return location.replace("login.html?next=" + encodeURIComponent("account.html"));
      var u = s.user || {}, md = u.user_metadata || {};
      var name = md.full_name || md.name || (u.email || "").split("@")[0];
      var set = function (k, v) { var el = $("[data-u=" + k + "]"); if (el) { el.textContent = v; el.classList.remove("skeleton"); } };
      set("name", name); set("email", u.email || "\u2014");
      set("provider", ((u.app_metadata && u.app_metadata.provider) || "email").replace(/^\w/, function (c) { return c.toUpperCase(); }));
      set("created", u.created_at ? new Date(u.created_at).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) : "\u2014");
      set("plan", (u.app_metadata && u.app_metadata.plan) || "Starter");
      var av = $("[data-u=avatar]");
      if (av) {
        var url = md.avatar_url || md.picture;
        if (url && /^https:\/\//.test(url)) { var img = new Image(); img.alt = ""; img.referrerPolicy = "no-referrer"; img.src = url; img.width = 64; img.height = 64; av.replaceWith(img); }
        else av.textContent = (name || "?").charAt(0).toUpperCase();
      }
      if (cfg.APP_URL) { var ap = $("[data-app-link]"); if (ap) { ap.href = cfg.APP_URL; ap.hidden = false; } }
    });
    var so = $("[data-signout]");
    if (so) so.addEventListener("click", function () { busy(so, true, "Signing out\u2026"); Auth.signOut().then(function () { location.replace("index.html"); }); });
  }

  /* ---------- download ---------- */
  var dl = cfg.DOWNLOAD && cfg.DOWNLOAD.windows;
  if (dl) {
    $$("[data-dl-link]").forEach(function (a) { a.href = dl.url; a.setAttribute("download", dl.file); });
    $$("[data-dl=version]").forEach(function (el) { el.textContent = "v" + dl.version; });
    $$("[data-dl=size]").forEach(function (el) { el.textContent = dl.size; });
    $$("[data-dl=sha]").forEach(function (el) { el.textContent = dl.sha256; });
  }
  if (page === "download" && dl) {
    var ua = navigator.userAgent || "", isWin = /Windows/i.test(ua) && !/Windows Phone/i.test(ua);
    var isMobile = /Android|iPhone|iPad|iPod/i.test(ua);
    var st = $("[data-dl-status]");
    var start = params.get("start") === "1";
    if (start && isWin) {
      st.className = "notice ok";
      st.innerHTML = "<b>Your download is starting\u2026</b> If nothing happens in a few seconds, use the button above.";
      setTimeout(function () { window.location.href = dl.url; }, 700);
    } else if (start && !isWin) {
      st.className = "notice warn";
      st.innerHTML = "<b>Orba Desktop is Windows-only for now.</b> " + (isMobile ? "Open this page on your Windows PC to install it, or use the web app." : "macOS and Linux builds are on the roadmap. You can still download the Windows installer below.");
    } else if (!isWin) {
      st.className = "notice warn";
      st.innerHTML = "<b>Heads up:</b> this preview build runs on Windows 10/11 (x64).";
    } else st.hidden = true;
  }
})();
