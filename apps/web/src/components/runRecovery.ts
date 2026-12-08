import type { ChatMessage } from "@orbaagent/shared";

/**
 * Client side of background chat runs. Runs continue server-side when
 * the browser closes; when the user returns to a conversation, the
 * runs that finished in their absence are folded back in as assistant
 * messages — the same recovery pattern the media job history uses.
 * Dedupe is by content: an uninterrupted run already produced an
 * assistant message with exactly this text, so nothing is appended
 * twice; a per-browser recovered-id set guards the rest.
 */

export interface ChatRunSummary {
  runId: string;
  traceId: string;
  status: "running" | "completed" | "cancelled" | "failed" | "interrupted";
  text: string;
  createdAt: number;
  finishedAt: number | null;
}

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

export async function fetchChatRuns(
  conversationId: string,
  fetchImpl: FetchImpl = fetch,
): Promise<ChatRunSummary[] | null> {
  try {
    const response = await fetchImpl(
      `/api/chat/runs?conversationId=${encodeURIComponent(conversationId)}`,
    );
    if (!response.ok) return null;
    const data = (await response.json()) as { runs?: ChatRunSummary[] };
    return Array.isArray(data.runs) ? data.runs : null;
  } catch {
    return null;
  }
}

const RECOVERED_KEY = "orba_recovered_runs";

function recoveredIds(): Set<string> {
  try {
    const raw = localStorage.getItem(RECOVERED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function rememberRecovered(ids: string[]): void {
  try {
    const next = [...recoveredIds(), ...ids].slice(-200);
    localStorage.setItem(RECOVERED_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: content-based dedupe still applies.
  }
}

export function foldHistoryRuns(prev: ChatMessage[], runs: ChatRunSummary[]): ChatMessage[] {
  const seen = recoveredIds();
  const existingTexts = new Set(
    prev.filter((m) => m.role === "assistant").map((m) => (typeof m.content === "string" ? m.content.trim() : "")),
  );
  const additions: ChatMessage[] = [];
  const foldedIds: string[] = [];
  for (const run of runs) {
    if (run.status !== "completed") continue;
    const text = run.text.trim();
    if (!text) continue;
    if (seen.has(run.runId) || existingTexts.has(text)) continue;
    additions.push({
      id: `recovered_${run.runId}`,
      role: "assistant",
      content: run.text,
    } as ChatMessage);
    foldedIds.push(run.runId);
    existingTexts.add(text);
  }
  if (foldedIds.length > 0) rememberRecovered(foldedIds);
  return additions.length > 0 ? [...prev, ...additions] : prev;
}
