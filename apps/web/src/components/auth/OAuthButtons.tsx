import { secondaryButtonClass } from "./AuthShell";

function GoogleMark() {
  return (
    <svg aria-hidden="true" role="img" viewBox="0 0 24 24" className="h-4 w-4">
      <title>Google</title>
      <path
        fill="#EA4335"
        d="M12 10.2v3.9h5.4c-.2 1.3-1.6 3.9-5.4 3.9-3.3 0-5.9-2.7-5.9-6s2.6-6 5.9-6c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.8 3.4 14.6 2.4 12 2.4 6.7 2.4 2.4 6.7 2.4 12S6.7 21.6 12 21.6c5.5 0 9.2-3.9 9.2-9.4 0-.6-.1-1.1-.2-1.6H12z"
      />
    </svg>
  );
}

function GitHubMark() {
  return (
    <svg aria-hidden="true" role="img" viewBox="0 0 24 24" className="h-4 w-4 fill-current">
      <title>GitHub</title>
      <path d="M12 .5C5.7.5.5 5.7.5 12c0 5.1 3.3 9.4 7.9 10.9.6.1.8-.3.8-.6v-2.1c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.7 1.3 3.4 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.7 0-1.3.4-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.8.1 3.1.8.8 1.2 1.8 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6 4.6-1.5 7.9-5.8 7.9-10.9C23.5 5.7 18.3.5 12 .5z" />
    </svg>
  );
}

/**
 * Provider sign-in. Plain links to server routes: the OAuth dance starts and
 * finishes on the server, so no provider key and no Supabase client reach the
 * browser.
 */
export function OAuthButtons({ next, verb = "Continue" }: { next?: string; verb?: string }) {
  const q = next ? `?next=${encodeURIComponent(next)}` : "";
  return (
    <div className="grid gap-3">
      <a href={`/api/auth/oauth/google${q}`} className={secondaryButtonClass}>
        <GoogleMark />
        {verb} with Google
      </a>
      <a href={`/api/auth/oauth/github${q}`} className={secondaryButtonClass}>
        <GitHubMark />
        {verb} with GitHub
      </a>
    </div>
  );
}

export function Divider({ label = "or" }: { label?: string }) {
  return (
    <div className="my-6 flex items-center gap-3 text-[11px] uppercase tracking-wider text-zinc-600">
      <span className="h-px flex-1 bg-zinc-800" />
      {label}
      <span className="h-px flex-1 bg-zinc-800" />
    </div>
  );
}
