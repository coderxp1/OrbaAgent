"use client";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ProjectWorkspace } from "@/components/ProjectWorkspace";

/** Standalone viewer for a published website project, reached from
 * the Projects page. The workspace panel self-loads the delivery for
 * the conversation, so the owner can preview, inspect and download a
 * published site without the original chat open. */
function WebsiteProjectViewer() {
  const conversation = useSearchParams().get("conversation") ?? "";
  if (!conversation) return <main className="p-8 text-zinc-200">No project was selected.</main>;
  return (
    <main className="min-h-screen bg-[#141414] text-zinc-100 p-4 md:p-8">
      <p className="mb-4"><a className="text-zinc-300 underline" href="/app/projects">Back to projects</a></p>
      <ProjectWorkspace conversation={conversation} busy={false} />
    </main>
  );
}

export default function WebsiteProjectPage() {
  return (
    <Suspense fallback={null}>
      <WebsiteProjectViewer />
    </Suspense>
  );
}
