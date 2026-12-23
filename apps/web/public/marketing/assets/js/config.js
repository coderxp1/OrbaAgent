/*
 * Orba site configuration
 * ---------------------------------------------------------------
 * Fill in your Supabase project values (Supabase Dashboard ->
 * Project Settings -> API). The "anon / publishable" key is designed
 * to be public and is safe to ship in the browser, as long as Row
 * Level Security is enabled on your tables.
 *
 * NEVER put the service_role / secret key in this file.
 */
window.ORBA_CONFIG = {
  SUPABASE_URL: "",          // e.g. "https://abcdefghijklmnop.supabase.co"
  SUPABASE_ANON_KEY: "",     // e.g. "eyJhbGciOi..." or "sb_publishable_..."

  // OAuth providers shown on sign-in / sign-up (enable them in Supabase -> Authentication -> Providers)
  OAUTH_PROVIDERS: ["google", "github"],

  // Where users land after signing in when no ?next= is given
  DEFAULT_AFTER_LOGIN: "account.html",

  // Optional: your hosted web app. Leave "" to hide the "Open web app" button.
  APP_URL: "",

  // Desktop app download (GitHub release asset)
  DOWNLOAD: {
    windows: {
      url: "https://github.com/coderxp1/OrbaAgent/releases/download/desktop-v1.0.0-preview.1/Orba-Desktop-Windows-x64.exe",
      version: "1.0.0-preview.1",
      file: "Orba-Desktop-Windows-x64.exe",
      size: "66.7 MB",
      sha256: "C43E5CD4E4BDCCAB69EB1915BB91F12AB080CCA3B0169C1F84B63FF19AE0FCB5"
    }
  },

  CONTACT_EMAIL: "hello@orbaagent.dev"
};
