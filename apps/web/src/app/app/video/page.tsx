import { VideoReview } from "@/components/VideoReview";

export default function CreateVideoPage() {
  return (
    <main className="min-h-dvh bg-[#111111] px-4 py-8 text-zinc-100">
      <div className="mx-auto max-w-2xl space-y-6">
        <a className="text-sm text-zinc-300 underline" href="/app">Back to Orba Chat</a>
        <h1 className="text-3xl font-semibold">Create video</h1>
        <VideoReview />
      </div>
    </main>
  );
}
