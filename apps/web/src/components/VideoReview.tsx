"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";

type Connection = {
  endpoint: string;
  scope: string;
  enabled: boolean;
  disconnected: boolean;
  tools: Array<{ name: string }>;
};

export function VideoReview({ initialBrief = "" }: { initialBrief?: string }) {
  const [tools, setTools] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [review, setReview] = useState<{
    brief: string; format: string; language: string; duration: string; tool: string; orientation: "portrait" | "landscape";
  } | null>(null);

  useEffect(() => {
    fetch("/api/integrations/mcp", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Unable to check your HeyGen connection.");
        const { connections } = await response.json() as { connections: Connection[] };
        const connection = connections.find(({ endpoint, scope, enabled, disconnected }) =>
          new URL(endpoint).href.replace(/\/$/, "") === "https://mcp.heygen.com/mcp/v1" &&
          scope === "personal" && enabled && !disconnected,
        );
        setTools(connection?.tools.map(({ name }) => name) ?? []);
      })
      .catch(() => setError("Unable to check your HeyGen connection. Reload this page to retry."));
  }, []);

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setReview(null);
    const form = new FormData(event.currentTarget);
    const tool = form.get("mode") === "avatar" ? "create_video_from_avatar" : "create_video_agent";
    if (!tools?.includes(tool)) {
      setError("Your HeyGen connection did not expose a compatible tool. Test the connection in Orba Connectors.");
      return;
    }
    const brief = String(form.get("brief") ?? "").trim();
    if (!brief) {
      setError("Describe the video you want to make.");
      return;
    }
    setReview({
      brief,
      tool,
      orientation: form.get("format") === "Vertical 9:16" ? "portrait" : "landscape",
      format: String(form.get("format")),
      language: String(form.get("language")),
      duration: String(form.get("duration")),
    });
  }

  const field = "w-full rounded-lg border border-zinc-700 bg-[#1a1a1d] px-3 py-2 text-sm text-zinc-100";
  return (
    <div className="space-y-4">
        {tools === null && !error && <p role="status">Checking your HeyGen connection…</p>}
        {tools?.length === 0 && (
          <a className="text-sm underline" href="/app/integrations/mcp">Connect HeyGen in Orba Connectors</a>
        )}
        {!!tools?.length && (
          <form onSubmit={prepare} onChange={() => setReview(null)} className="space-y-4 rounded-xl border border-zinc-800 p-4">
            <label className="block space-y-1">
              <span>Describe your video</span>
              <textarea name="brief" defaultValue={initialBrief} required maxLength={4000} rows={5} className={field}
                placeholder="A cinematic commercial with professional female narration and subtle background music" />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label>Video type
                <select name="mode" className={field}><option value="commercial">Commercial</option><option value="avatar">Avatar presentation</option></select>
              </label>
              <label>Format
                <select name="format" className={field}><option>Vertical 9:16</option><option>Horizontal 16:9</option></select>
              </label>
              <label>Narration language
                <select name="language" className={field}><option>English</option><option>Spanish</option></select>
              </label>
              <label>Target duration in seconds
                <input name="duration" type="number" defaultValue={30} min={5} max={30} required className={field} />
              </label>
            </div>
            <button type="submit" className="rounded-lg bg-zinc-100 px-4 py-2 font-medium text-zinc-900">
              Review video request
            </button>
          </form>
        )}
        {error && <p role="alert" className="text-red-300">{error}</p>}
        {review && (
          <section aria-label="Video request review" className="space-y-3 rounded-xl border border-zinc-800 p-4">
            <h2 className="text-xl font-medium">Video request review</h2>
            <p className="whitespace-pre-wrap break-words">{review.brief}</p>
            <p>{review.format} · {review.language} · {review.duration}s target</p>
            <p>HeyGen tool detected <code>{review.tool}</code></p>
            {review.tool === "create_video_agent" && (
              <p className="text-sm text-zinc-400">HeyGen supports {review.orientation} orientation. Duration, narration, music and resolution in the brief are requests for the Video Agent.</p>
            )}
            <p className="text-sm text-amber-200">HeyGen has not supplied an exact charge or workspace balance. Generation is disabled on this review page.</p>
          </section>
        )}
    </div>
  );
}


export function VideoReviewDialog({ initialBrief, onClose }: {
  initialBrief: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="create-video-title"
      className="m-auto max-h-[85dvh] w-[min(94vw,42rem)] overflow-auto rounded-xl border border-zinc-700 bg-[#111111] p-5 text-zinc-100 backdrop:bg-black/70">
      <header className="mb-4 flex items-center justify-between gap-4">
        <h2 id="create-video-title" className="text-xl font-semibold">Create video</h2>
        <form method="dialog"><button className="rounded px-2 py-1 hover:bg-zinc-800">Close</button></form>
      </header>
      <VideoReview initialBrief={initialBrief} />
    </dialog>
  );
}
