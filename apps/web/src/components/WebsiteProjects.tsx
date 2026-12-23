"use client";
import { useEffect, useState } from "react";

interface WebsiteProject {
  project: string;
  conversation: string;
  created: number;
  updated: number;
  versions: number;
  latestArtifact: string | null;
  latestSha256: string | null;
  latestCreated: number | null;
}

/** Published website projects (worker deliveries) for the signed-in
 * account. These live in a different store from the media projects
 * below; listing them here keeps a published website reachable from
 * the owner's account instead of only from the chat that built it. */
export function WebsiteProjects() {
  const [projects, setProjects] = useState<WebsiteProject[] | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/worker-projects/list", {signal: controller.signal, cache: "no-store"})
      .then(async (res) => {
        if (!res.ok) { setProjects([]); return; }
        const data = await res.json() as {projects?: WebsiteProject[]};
        setProjects(Array.isArray(data.projects) ? data.projects : []);
      })
      .catch(() => { if (!controller.signal.aborted) setProjects([]); });
    return () => controller.abort();
  }, []);
  if (!projects || projects.length === 0) return null;
  return (
    <section aria-label="Website projects" className="mx-auto max-w-6xl mt-6">
      <h2 className="text-lg font-semibold">Website projects</h2>
      <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {projects.map((p) => (
          <li key={p.project} className="rounded border border-zinc-700 bg-zinc-900 p-4">
            <a className="font-medium text-white underline" href={`/app/projects/website?conversation=${encodeURIComponent(p.conversation)}`}>
              Website · {new Date(p.latestCreated ?? p.updated).toLocaleString()}
            </a>
            <p className="mt-1 text-xs text-zinc-400">
              {p.versions} published version{p.versions === 1 ? "" : "s"}
              {p.latestSha256 ? ` · ${p.latestSha256.slice(0, 8)}` : ""}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
