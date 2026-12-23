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
  trace?: { profile?: string; model?: string; tools: Array<{ name: string; success: boolean }> };
  result?: { durationMs?: number; narration?: string; agentLabel?: string };
}

/**
 * Rebuild the assistant message a completed run would have produced
 * live: the journaled text split into narration + answer, the
 * measured duration, the agent attribution, and the activity record
 * rebuilt from the run's tool trace.
 */
export function messageFromRun(run: ChatRunSummary, id: string): ChatMessage {
  const narration = run.result?.narration;
  const full = run.text;
  const content = narration && full.startsWith(narration)
    ? full.slice(narration.length).replace(/^\s+/, "")
    : full;
  const durationMs = run.result?.durationMs
    ?? (run.finishedAt != null ? Math.max(0, run.finishedAt - run.createdAt) : 0);
  const tools = run.trace?.tools ?? [];
  return {
    id,
    role: "assistant",
    content,
    ...(durationMs > 0
      ? { runSummary: { durationMs, ...(narration ? { narration } : {}) } }
      : {}),
    ...(run.result?.agentLabel ? { agentLabel: run.result.agentLabel } : {}),
    ...(tools.length
      ? {
          toolCalls: tools.map((tool, i) => ({
            id: `${run.runId}-tool-${i}`,
            name: tool.name,
            arguments: {},
          })),
          toolResults: tools.map((tool, i) => ({
            toolCallId: `${run.runId}-tool-${i}`,
            name: tool.name,
            success: tool.success,
            output: "",
          })),
        }
      : {}),
  } as ChatMessage;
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

/**
 * Live reconnection for a turn whose stream broke: poll the run
 * journal until the detached run reaches a terminal state. Returns
 * the terminal run, the last-seen running run when the wait budget
 * expires, or null when no such run exists in the journal (caller
 * falls back to a plain connection error).
 */
export async function pollRunUntilDone(args: {
  conversationId: string;
  traceId: string;
  signal: AbortSignal;
  onProgress?: (run: ChatRunSummary) => void;
  fetchImpl?: FetchImpl;
  intervalMs?: number;
  maxMs?: number;
}): Promise<ChatRunSummary | null> {
  const intervalMs = args.intervalMs ?? 2500;
  const maxMs = args.maxMs ?? 30 * 60_000;
  const started = Date.now();
  let lastSeen: ChatRunSummary | null = null;
  let misses = 0;
  let interruptedSince: number | null = null;
  while (!args.signal.aborted && Date.now() - started < maxMs) {
    const runs = await fetchChatRuns(args.conversationId, args.fetchImpl);
    // The latest run carrying this trace wins: since cycle 103 an
    // interrupted run is re-driven server-side as a NEW run under
    // the SAME trace id, and the poll must follow the resume, not
    // the corpse.
    const matches = (runs ?? []).filter((entry) => entry.traceId === args.traceId);
    const run = matches.length > 0 ? matches[matches.length - 1] : null;
    if (run) {
      lastSeen = run;
      if (run.status === "interrupted") {
        // The journal read that produced this list also triggers
        // the resume; give it a grace window to appear before the
        // caller surfaces RUN_FAILED.
        if (interruptedSince === null) interruptedSince = Date.now();
        if (Date.now() - interruptedSince < 60_000) {
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
          if (args.signal.aborted) return null;
          continue;
        }
        return run;
      }
      if (run.status !== "running") return run;
      args.onProgress?.(run);
    } else if (lastSeen === null && ++misses >= 3) {
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    if (args.signal.aborted) return null;
  }
  return lastSeen;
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
    const candidate = messageFromRun(run, `recovered_${run.runId}`);
    const candidateText = typeof candidate.content === "string" ? candidate.content.trim() : "";
    if (seen.has(run.runId) || existingTexts.has(text) || (candidateText !== "" && existingTexts.has(candidateText))) continue;
    additions.push(candidate);
    foldedIds.push(run.runId);
    existingTexts.add(text);
  }
  if (foldedIds.length > 0) rememberRecovered(foldedIds);
  return additions.length > 0 ? [...prev, ...additions] : prev;
}
