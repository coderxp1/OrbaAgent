/* Orba auth layer — Supabase JS v2 (PKCE flow) */
(function () {
  "use strict";
  var cfg = window.ORBA_CONFIG || {};
  var client = null;
  var NEXT_KEY = "orba_auth_next";

  function configured() {
    return !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY && window.supabase && window.supabase.createClient);
  }

  function getClient() {
    if (client) return client;
    if (!configured()) return null;
    client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: { flowType: "pkce", persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    });
    return client;
  }

  function allowedOrigins() {
    var list = [location.origin];
    if (cfg.APP_URL) { try { list.push(new URL(cfg.APP_URL).origin); } catch (e) {} }
    return list;
  }

  /* Prevent open redirects: only same-origin (or configured APP_URL origin) targets. */
  function safeNext(raw) {
    var fallback = cfg.DEFAULT_AFTER_LOGIN || "account.html";
    if (!raw) return fallback;
    try {
      var u = new URL(raw, location.href);
      if (u.protocol !== "https:" && u.protocol !== "http:") return fallback;
      if (allowedOrigins().indexOf(u.origin) === -1) return fallback;
      // Legacy route from the old site: /app -> APP_URL if configured
      if (u.origin === location.origin && u.pathname === "/app") return cfg.APP_URL || fallback;
      return u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
    } catch (e) { return fallback; }
  }

  function siteUrl(path) { return new URL(path, location.href).href; }
  function rememberNext(next) { try { sessionStorage.setItem(NEXT_KEY, next); } catch (e) {} }
  function takeNext() {
    var v = null;
    try { v = sessionStorage.getItem(NEXT_KEY); sessionStorage.removeItem(NEXT_KEY); } catch (e) {}
    return safeNext(v);
  }

  function friendly(err) {
    var m = (err && (err.message || err.error_description || err)) + "";
    if (/invalid login credentials/i.test(m)) return "Incorrect e-mail or password.";
    if (/email not confirmed/i.test(m)) return "Please confirm your e-mail address first — check your inbox.";
    if (/user already registered/i.test(m)) return "An account with this e-mail already exists. Try signing in instead.";
    if (/rate limit|too many/i.test(m)) return "Too many attempts. Please wait a minute and try again.";
    if (/password.*(at least|short|weak)/i.test(m)) return m;
    if (/provider is not enabled|unsupported provider/i.test(m)) return "This sign-in method isn't enabled yet.";
    if (/failed to fetch|network/i.test(m)) return "Network error — check your connection and try again.";
    return m || "Something went wrong. Please try again.";
  }

  var api = {
    configured: configured,
    client: getClient,
    safeNext: safeNext,
    friendly: friendly,

    getSession: function () {
      var c = getClient();
      if (!c) return Promise.resolve(null);
      return c.auth.getSession().then(function (r) { return r.data ? r.data.session : null; }).catch(function () { return null; });
    },

    oauth: function (provider, next) {
      var c = getClient();
      if (!c) return Promise.reject(new Error("Authentication is not configured yet."));
      rememberNext(safeNext(next));
      return c.auth.signInWithOAuth({
        provider: provider,
        options: { redirectTo: siteUrl("auth-callback.html") }
      }).then(function (r) { if (r.error) throw r.error; return r; });
    },

    signIn: function (email, password) {
      var c = getClient();
      if (!c) return Promise.reject(new Error("Authentication is not configured yet."));
      return c.auth.signInWithPassword({ email: email, password: password })
        .then(function (r) { if (r.error) throw r.error; return r.data; });
    },

    signUp: function (email, password, fullName, next) {
      var c = getClient();
      if (!c) return Promise.reject(new Error("Authentication is not configured yet."));
      rememberNext(safeNext(next));
      return c.auth.signUp({
        email: email, password: password,
        options: { data: { full_name: fullName }, emailRedirectTo: siteUrl("auth-callback.html") }
      }).then(function (r) { if (r.error) throw r.error; return r.data; });
    },

    resetPassword: function (email) {
      var c = getClient();
      if (!c) return Promise.reject(new Error("Authentication is not configured yet."));
      return c.auth.resetPasswordForEmail(email, { redirectTo: siteUrl("reset-password.html") })
        .then(function (r) { if (r.error) throw r.error; });
    },

    updatePassword: function (password) {
      var c = getClient();
      if (!c) return Promise.reject(new Error("Authentication is not configured yet."));
      return c.auth.updateUser({ password: password }).then(function (r) { if (r.error) throw r.error; return r.data; });
    },

    signOut: function () {
      var c = getClient();
      if (!c) return Promise.resolve();
      return c.auth.signOut();
    },

    takeNext: takeNext,
    rememberNext: rememberNext
  };

  window.OrbaAuth = api;
})();
