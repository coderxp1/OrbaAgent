"use client";

import type { ChatPlugin } from "@/lib/chat-plugins";

import type { AgentActivity, ChatMessage, NormalizedEvent, UsageStats } from "@orbaagent/shared";
import { useCallback, useRef, useState } from "react";
import { loadSelection } from "../lib/intelligence/profiles";
import {
  type RecoveredMediaJob,
  type RecoveryIds,
  applyRecoveredJobs,
  fetchMediaJobHistory,
  fetchMediaJobs,
  foldHistoryJobs,
  pendingRecovery,
  runMediaRecovery,
} from "./mediaRecovery";
import { fetchChatRuns, foldHistoryRuns, messageFromRun, pollRunUntilDone } from "./runRecovery";

export interface MediaRecoveryState {
  status: "recovering" | "recovered" | "failed" | "exhausted";
  message: string;
  attempts: number;
  messageId: string;
  ids: RecoveryIds;
}

export function useAgentChat(
  approvalMode: "standard" | "read-only" = "standard",
  conversationId = "default-conv",
) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [latestUsage, setLatestUsage] = useState<UsageStats | null>(null);
  const [activeTraceId, setActiveTraceIdState] = useState<string | null>(null);
  const activeTraceIdRef = useRef<string | null>(null);
  const setActiveTraceId = (value: string | null) => {
    activeTraceIdRef.current = value;
    setActiveTraceIdState(value);
  };
  const [activeActivity, setActiveActivity] = useState<AgentActivity | null>(null);
  const [recovery, setRecovery] = useState<MediaRecoveryState | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const recoveryAbortRef = useRef<AbortController | null>(null);
  const runRecoveryAbortRef = useRef<AbortController | null>(null);
  // Transcript generation: bumped whenever the visible transcript
  // is replaced or a new turn starts. Async history folds capture
  // the generation they belong to and refuse to land anywhere else
  // (2026-12-09: a slow journal fetch for the Bean & Leaf
  // conversation resolved after the user had started a new chat,
  // and its recovered runs were folded — and then persisted — into
  // the new conversation's record).
  const generationRef = useRef(0);
  // The client request id of the most recent turn, keyed by its
  // user message id. Retry reuses it (run-concurrency guard): the
  // server recognises a retry carrying the same id as the SAME
  // turn and attaches it to the detached original instead of
  // starting a second run beside it.
  const lastClientRequestIdRef = useRef<{ userMessageId: string; clientRequestId: string } | null>(
    null,
  );

  /**
   * Live reconnection (paul, 2026-12-08): when a turn's stream
   * breaks, the run itself is detached and keeps working
   * server-side. Poll its journal and fold the real outcome into
   * the placeholder message — never ask for a regeneration, never
   * duplicate the work.
   */
  const startRunRecovery = useCallback(
    (messageId: string, traceId: string | undefined) => {
      if (!traceId) {
        setError({
          code: "CONNECTION_LOST",
          message:
            "The connection dropped before the answer finished. You can retry — work already done in your workspace is kept.",
        });
        return;
      }
      runRecoveryAbortRef.current?.abort();
      const controller = new AbortController();
      runRecoveryAbortRef.current = controller;
      setError(null);
      void (async () => {
        const run = await pollRunUntilDone({
          conversationId,
          traceId,
          signal: controller.signal,
          onProgress: (current) => {
            setIsGenerating(true);
            if (current.text) {
              setMessages((prev) =>
                prev.map((msg) => (msg.id === messageId ? { ...msg, content: current.text } : msg)),
              );
            }
          },
        });
        if (controller.signal.aborted) return;
        runRecoveryAbortRef.current = null;
        setIsGenerating(false);
        if (!run) {
          setError({
            code: "CONNECTION_LOST",
            message:
              "The connection dropped before the answer finished. You can retry — work already done in your workspace is kept.",
          });
          return;
        }
        if (run.status === "completed") {
          setMessages((prev) =>
            prev.map((msg) => (msg.id === messageId ? messageFromRun(run, messageId) : msg)),
          );
          return;
        }
        if (run.status === "running") {
          setError({
            code: "RUN_BACKGROUND",
            message:
              "Still working in the background — the finished answer will appear in this conversation when you return.",
          });
          return;
        }
        if (run.text) {
          setMessages((prev) =>
            prev.map((msg) => (msg.id === messageId ? { ...msg, content: run.text } : msg)),
          );
        }
        setError({
          code: "RUN_FAILED",
          message:
            "The agent's run did not finish. Work already done in your workspace is kept, and you can ask it to continue.",
        });
      })();
    },
    [conversationId],
  );

  const stopRecovery = useCallback(() => {
    if (recoveryAbortRef.current) {
      recoveryAbortRef.current.abort();
      recoveryAbortRef.current = null;
    }
    setRecovery(null);
  }, []);

  /**
   * Connection-independent recovery: poll the durable media job journal for
   * the original request and fold the real outcome into the assistant turn.
   * The conversation is preserved; nothing is regenerated.
   */
  const startRecovery = useCallback(
    (messageId: string, ids: RecoveryIds) => {
      if (!ids.requestId && !ids.traceId) return;
      stopRecovery();
      const controller = new AbortController();
      recoveryAbortRef.current = controller;
      const startedAt = new Date().toISOString();
      setRecovery({
        status: "recovering",
        message: "Connection lost. Recovering your media job from the server…",
        attempts: 0,
        messageId,
        ids,
      });
      setError(null);
      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === messageId
            ? applyRecoveredJobs(msg, [], {
                requestId: ids.requestId ?? "",
                traceId: ids.traceId,
                status: "recovering",
                startedAt,
              })
            : msg,
        ),
      );
      const applyJobs = (jobs: RecoveredMediaJob[], attempts: number) => {
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === messageId
              ? applyRecoveredJobs(msg, jobs, { attempts, traceId: jobs[0]?.traceId })
              : msg,
          ),
        );
        const pending = jobs.filter((j) => !j.terminal);
        setRecovery((current) =>
          current && current.messageId === messageId
            ? {
                ...current,
                attempts,
                message:
                  pending.length > 0
                    ? `Connection lost. Your ${pending[0].kind} is still being produced on the server (${pending[0].status}); checking again shortly…`
                    : current.message,
              }
            : current,
        );
      };
      void runMediaRecovery({ ids, signal: controller.signal, onJobs: applyJobs }).then(
        (result) => {
          if (controller.signal.aborted || result.outcome === "aborted") return;
          recoveryAbortRef.current = null;
          const finalStatus = result.outcome;
          const note =
            result.outcome === "recovered"
              ? "Media job recovered after a connection loss."
              : result.outcome === "failed"
                ? result.jobs.find((j) => j.error)?.error?.message || "Media generation failed."
                : result.outcome === "exhausted"
                  ? result.reason
                  : "Recovery stopped.";
          setMessages((prev) =>
            prev.map((msg) => {
              if (msg.id !== messageId) return msg;
              const updated = applyRecoveredJobs(msg, result.jobs, {
                status: finalStatus,
                attempts: result.attempts,
                note,
              });
              if (finalStatus === "recovered") return updated;
              // Terminal without an artifact: close any orphaned media tool calls
              // so the cards offer a retry instead of spinning forever.
              const results = updated.toolResults ?? [];
              const orphaned = (updated.toolCalls ?? [])
                .filter((tc) => !results.some((tr) => tr.toolCallId === tc.id))
                .map((tc) => ({
                  toolCallId: tc.id,
                  name: tc.name,
                  success: false,
                  error: note || "Generation could not be recovered.",
                  output: "",
                }));
              return orphaned.length > 0
                ? { ...updated, toolResults: [...results, ...orphaned] }
                : updated;
            }),
          );
          setRecovery((current) =>
            current && current.messageId === messageId
              ? {
                  ...current,
                  status: finalStatus,
                  attempts: result.attempts,
                  message:
                    finalStatus === "recovered"
                      ? "Connection was lost, but your media job completed on the server and has been recovered."
                      : finalStatus === "failed"
                        ? `Media job finished with an error: ${note}`
                        : `Could not recover the media job: ${note}. You can retry; an existing job is checked first.`,
                }
              : current,
          );
          if (finalStatus === "recovered")
            setTimeout(
              () =>
                setRecovery((c) =>
                  c?.messageId === messageId && c.status === "recovered" ? null : c,
                ),
              8000,
            );
        },
      );
    },
    [stopRecovery],
  );

  const cancelGeneration = useCallback(() => {
    // Runs are detached from this connection: aborting the local fetch
    // only stops the stream. Stopping the RUN is an explicit server
    // action keyed by the active trace.
    const traceId = activeTraceIdRef.current;
    if (traceId) {
      void fetch("/api/chat/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ traceId }),
      }).catch(() => {});
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
      setIsGenerating(false);
    }
  }, []);

  const sendMessage = useCallback(
    async (
      userContent: string,
      attachments?: Array<{
        artifactId: string;
        name?: string;
        type?: string;
        size?: number;
        relPath?: string;
        url?: string;
        file?: File;
      }>,
      plugins: ChatPlugin[] = [],
      reuseClientRequestId?: string,
    ) => {
      if (!userContent.trim() || isGenerating) return;

      // A new turn supersedes any history fold still in flight for
      // the previous transcript state.
      generationRef.current++;
      setError(null);
      const userMsgId = `msg_user_${Date.now()}`;
      const assistantMsgId = `msg_ast_${Date.now()}`;
      // A fresh send mints a fresh client request id; a retry of
      // the same turn reuses the failed turn's id (passed in by
      // retryLastMessage) so the server's run admission treats it
      // as the same turn.
      const traceId =
        reuseClientRequestId ?? `trace_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      lastClientRequestIdRef.current = { userMessageId: userMsgId, clientRequestId: traceId };

      setActiveTraceId(traceId);

      const userMsg: ChatMessage = {
        id: userMsgId,
        role: "user",
        content: userContent,
        timestamp: new Date().toISOString(),
        plugins: plugins.map(({ id, name }) => ({ id, name })),
        attachments: attachments?.map((att) => ({
          artifactId: att.artifactId,
          name: att.name,
          type: att.type,
          size: att.size,
          relPath: att.relPath,
          url: att.url,
          previewUrl: (att as any).previewUrl || att.url,
        })),
      };

      const assistantMsg: ChatMessage = {
        id: assistantMsgId,
        role: "assistant",
        content: "",
        toolCalls: [],
        timestamp: new Date().toISOString(),
      };

      const updatedMessages = [...messages, userMsg];
      setMessages([...updatedMessages, assistantMsg]);
      setIsGenerating(true);

      const controller = new AbortController();
      abortControllerRef.current = controller;
      // Server trace id (authoritative job key) learned from the first event;
      // the client request id is journaled alongside it as a fallback key.
      let serverTraceId: string | undefined;
      let streamOpened = false;
      let streamCompleted = false;
      let recovering = false;
      // Media-job recovery only makes sense when this turn actually
      // started media work; a dropped stream on a text/build run is a
      // plain connection loss (paul's trio, 2026-12-08: a failed
      // portfolio build was misreported as an unrecoverable media job).
      let mediaInFlight = false;

      try {
        const MAX_IMAGE_SIZE = 15 * 1024 * 1024;
        let apiPayloadContent: any = userContent;

        if (
          attachments?.some(
            (a) =>
              a.type?.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(a.name || ""),
          )
        ) {
          const parts: any[] = [{ type: "text", text: userContent }];
          for (const att of attachments) {
            const isImage =
              att.type?.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(att.name || "");
            if (isImage) {
              if ((att.size || 0) > MAX_IMAGE_SIZE) {
                setError({
                  code: "image_too_large",
                  message: `Image exceeds limit: ${att.name || "Unknown"}`,
                });
                setIsGenerating(false);
                setMessages(messages);
                return;
              }

              let imgUrl: string | null = null;
              if (att.url) {
                imgUrl = att.url.startsWith("http")
                  ? att.url
                  : `${window.location.origin}${att.url}`;
              } else if (att.file && att.file.size < 500 * 1024) {
                // Only fallback to small data URL if not yet uploaded and < 500KB
                try {
                  imgUrl = await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result as string);
                    reader.onerror = reject;
                    reader.readAsDataURL(att.file as File);
                  });
                } catch (e) {
                  console.warn("Could not read File via FileReader:", e);
                }
              }

              if (imgUrl) {
                parts.push({ type: "image_url", image_url: { url: imgUrl } });
              }
            }
          }

          if (parts.length > 1) {
            apiPayloadContent = parts;
          }
        }

        const response = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            modelId: "auto",
            messages: updatedMessages.map((m) => ({
              role: m.role,
              content: m.id === userMsgId ? apiPayloadContent : m.content,
            })),
            stream: true,
            intelligence: loadSelection(conversationId),
            pluginIds: plugins.map(({ id }) => id),
            approvalMode,
            attachments:
              attachments && attachments.length > 0
                ? attachments.map((a) => ({
                    artifactId: a.artifactId,
                    name: a.name,
                    type: a.type,
                    size: a.size,
                    relPath: a.relPath,
                    url: a.url,
                  }))
                : undefined,
            trace: {
              traceId,
              conversationId,
              agentRunId: `run_${Date.now()}`,
            },
          }),
        });

        if (!response.ok) {
          if (response.status === 401) {
            // The session is missing or expired: send the operator to the
            // sign-in screen rather than showing a broken conversation.
            window.location.assign("/login");
          }
          const errData = await response.json().catch(() => ({}));
          if (
            response.status === 409 &&
            errData?.code === "RUN_ALREADY_ACTIVE" &&
            typeof errData.traceId === "string" &&
            errData.traceId
          ) {
            // A different turn's run is still working in this
            // conversation (run-concurrency guard): attach to that
            // run's journal through the existing run-recovery path
            // instead of surfacing a send failure that would invite
            // another retry beside it.
            recovering = true;
            setActiveTraceId(errData.traceId);
            startRunRecovery(assistantMsgId, errData.traceId);
            return;
          }
          const details = errData?.error ? `: ${errData.error}` : "";
          throw new Error(`HTTP ${response.status}${details}`);
        }

        const reader = response.body?.getReader();
        if (!reader) throw new Error("No response stream reader available");
        streamOpened = true;

        const decoder = new TextDecoder("utf-8");
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith(":")) continue;
            if (trimmed === "data: [DONE]") {
              streamCompleted = true;
              break;
            }

            if (trimmed.startsWith("data: ")) {
              try {
                const event = JSON.parse(trimmed.slice(6)) as NormalizedEvent;
                if (!serverTraceId && typeof event.traceId === "string" && event.traceId) {
                  serverTraceId = event.traceId;
                  // The server's trace id keys the background-run journal;
                  // it is the id explicit cancellation posts back.
                  setActiveTraceId(event.traceId);
                }

                if (event.type === "stream_reset") {
                  setMessages((prev) =>
                    prev.map((msg) => (msg.id === assistantMsgId ? { ...msg, content: "" } : msg)),
                  );
                } else if (event.type === "text_delta" && event.textDelta) {
                  setMessages((prev) =>
                    prev.map((msg) =>
                      msg.id === assistantMsgId
                        ? {
                            ...msg,
                            content:
                              (typeof msg.content === "string" ? msg.content : "") +
                              event.textDelta,
                          }
                        : msg,
                    ),
                  );
                } else if (event.type === "tool_call_start" && event.toolCall) {
                  const tc = event.toolCall;
                  if (/media_(image|video)/.test(tc.name)) mediaInFlight = true;
                  setMessages((prev) =>
                    prev.map((msg) => {
                      if (msg.id !== assistantMsgId) return msg;
                      const existing = msg.toolCalls || [];
                      return { ...msg, toolCalls: [...existing, tc] };
                    }),
                  );
                } else if (event.type === "tool_call_result" && event.toolResult) {
                  const tr = event.toolResult;
                  setMessages((prev) =>
                    prev.map((msg) => {
                      if (msg.id !== assistantMsgId) return msg;
                      const existing = msg.toolResults || [];
                      return { ...msg, toolResults: [...existing, tr] };
                    }),
                  );
                } else if (
                  event.type === "agent_activity" &&
                  typeof event.durationMs === "number"
                ) {
                  // Run finalization (Langdock-primary runs): fold the
                  // working narration into the run summary and leave
                  // only the final answer as the message body.
                  const durationMs = event.durationMs;
                  const narration =
                    typeof event.narration === "string" ? event.narration : undefined;
                  const agentLabel =
                    typeof event.agentLabel === "string" ? event.agentLabel : undefined;
                  setMessages((prev) =>
                    prev.map((msg) => {
                      if (msg.id !== assistantMsgId) return msg;
                      const content = typeof msg.content === "string" ? msg.content : "";
                      const stripped =
                        narration && content.startsWith(narration)
                          ? content.slice(narration.length).replace(/^\s+/, "")
                          : content;
                      return {
                        ...msg,
                        content: stripped,
                        runSummary: { durationMs, ...(narration ? { narration } : {}) },
                        ...(agentLabel ? { agentLabel } : {}),
                      };
                    }),
                  );
                } else if (event.type === "agent_activity" && event.activity) {
                  setActiveActivity(event.activity);
                  if (
                    event.activity.step === "Activated installed skills" &&
                    event.activity.details
                  ) {
                    const activatedSkills = event.activity.details;
                    setMessages((prev) =>
                      prev.map((message) =>
                        message.id === assistantMsgId ? { ...message, activatedSkills } : message,
                      ),
                    );
                  }
                } else if (event.type === "file_changes_detected" && event.changes) {
                  const detectedChanges = event.changes;
                  setMessages((prev) =>
                    prev.map((msg) => {
                      if (msg.id !== assistantMsgId) return msg;
                      return { ...msg, fileChanges: detectedChanges };
                    }),
                  );
                } else if (event.type === "usage" && event.usage) {
                  setLatestUsage(event.usage);
                } else if (event.type === "error" && event.error) {
                  // A server-reported error is a deliberate end of the turn, not a lost connection.
                  streamCompleted = true;
                  setError({ code: event.error.code, message: event.error.message });
                }
              } catch {
                // Non-JSON SSE chunk fallback
              }
            }
          }
        }
        if (!streamCompleted && !controller.signal.aborted) {
          // The server closed the stream without [DONE]: treat like a broken connection.
          throw new Error("stream ended before completion");
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") {
          // User explicitly cancelled generation
        } else if (streamOpened && !controller.signal.aborted && mediaInFlight) {
          // The request was accepted and processing continues server-side.
          // Recover the durable media job instead of asking for a regeneration.
          recovering = true;
          startRecovery(assistantMsgId, { requestId: traceId, traceId: serverTraceId });
        } else if (streamOpened && !controller.signal.aborted) {
          // The stream broke, but the run is detached and continues
          // server-side: reconnect to its journal instead of
          // declaring the turn lost.
          recovering = true;
          startRunRecovery(assistantMsgId, serverTraceId);
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          // Normalize common fetch/network failures for clearer UX
          const lower = msg.toLowerCase();
          const isNetwork =
            lower.includes("networkerror") ||
            lower.includes("network error") ||
            lower.includes("failed to fetch") ||
            lower.includes("fetch failed") ||
            lower.includes("load failed") ||
            lower.includes("typeerror");
          setError({
            code: isNetwork ? "CLIENT_ERROR" : "client_error",
            message: isNetwork
              ? "network error — verify the API is reachable and streaming is allowed through the proxy"
              : msg,
          });
        }
      } finally {
        // Guarantee that no media tool call remains orphaned in pending state if stream ends or aborts.
        // While recovering, pending cards stay pending: the recovery fills in the real result.
        setMessages((prev) =>
          prev.map((msg) => {
            if (msg.id !== assistantMsgId || recovering) return msg;
            if (!msg.toolCalls || msg.toolCalls.length === 0) return msg;
            const existingResults = msg.toolResults || [];
            const missingResults = msg.toolCalls
              .filter((tc) => !existingResults.some((tr) => tr.toolCallId === tc.id))
              .map((tc) => ({
                toolCallId: tc.id,
                name: tc.name,
                success: false,
                error:
                  "Generation ended or connection closed before receiving the artifact. You can retry the generation below.",
                output: "",
              }));
            if (missingResults.length === 0) return msg;
            return {
              ...msg,
              toolResults: [...existingResults, ...missingResults],
            };
          }),
        );
        setIsGenerating(false);
        setActiveActivity(null);
        abortControllerRef.current = null;
      }
    },
    [approvalMode, conversationId, isGenerating, messages, startRecovery, startRunRecovery],
  );

  const reviewFileChange = useCallback(
    async (
      action: "accept" | "reject" | "accept_all" | "reject_all",
      changeId?: string,
      agentRunId?: string,
    ) => {
      try {
        await fetch("/api/changes/review", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, changeId, agentRunId }),
        });

        // Optimistically update local message state
        setMessages((prev) =>
          prev.map((msg) => {
            if (!msg.fileChanges || msg.fileChanges.length === 0) return msg;
            const updated = msg.fileChanges.map((change) => {
              if (action === "accept_all") {
                return { ...change, reviewStatus: "accepted" as const };
              }
              if (action === "reject_all") {
                return { ...change, reviewStatus: "rejected" as const };
              }
              if (change.changeId === changeId) {
                return {
                  ...change,
                  reviewStatus: (action === "accept" ? "accepted" : "rejected") as
                    | "accepted"
                    | "rejected",
                };
              }
              return change;
            });
            return { ...msg, fileChanges: updated };
          }),
        );
      } catch (err) {
        console.error("Failed to review file change:", err);
      }
    },
    [],
  );

  const retryLastMessage = useCallback(async () => {
    const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
    if (!lastUserMsg) return;
    const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
    const marker = lastAssistant?.mediaRecovery;
    // Retry checks the durable job first: a generation that is still running or
    // already completed on the server is recovered, never submitted twice.
    if (lastAssistant?.id && marker && marker.status !== "recovered") {
      const ids: RecoveryIds = { requestId: marker.requestId, traceId: marker.traceId };
      try {
        const jobs = await fetchMediaJobs(ids);
        if (jobs?.some((j) => j.status !== "failed")) {
          startRecovery(lastAssistant.id, ids);
          return;
        }
      } catch {
        // journal unreachable: fall through to a fresh request
      }
    }
    stopRecovery();
    setMessages((prev) => prev.slice(0, -1)); // Remove failed assistant msg
    const attachments = Array.isArray(lastUserMsg.attachments)
      ? lastUserMsg.attachments.filter((a) => a && typeof a.artifactId === "string")
      : undefined;
    // Run-concurrency guard: the retry carries the failed turn's
    // client request id, so if the original run is still working
    // server-side the server attaches this request to it — the
    // turn is never submitted twice.
    const lastClientRequest = lastClientRequestIdRef.current;
    const reuseClientRequestId =
      lastClientRequest && lastClientRequest.userMessageId === lastUserMsg.id
        ? lastClientRequest.clientRequestId
        : undefined;
    sendMessage(
      typeof lastUserMsg.content === "string"
        ? lastUserMsg.content
        : lastUserMsg.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
      attachments && attachments.length > 0 ? attachments : undefined,
      lastUserMsg.plugins,
      reuseClientRequestId,
    );
  }, [messages, sendMessage, startRecovery, stopRecovery]);

  const clearChat = useCallback(() => {
    generationRef.current++;
    cancelGeneration();
    stopRecovery();
    setMessages([]);
    setError(null);
    setLatestUsage(null);
    setActiveTraceId(null);
    setActiveActivity(null);
  }, [cancelGeneration, stopRecovery]);

  // Fold work that finished server-side while no client was
  // attached into the visible transcript: media jobs completed by
  // the background reconciler, and background runs (including
  // platform notes such as a permission dispatch's outcome) that
  // completed out-of-band. Called by loadMessages when a
  // conversation is restored, and by refreshHistory when an
  // already-open page learns the conversation changed underneath
  // it (stability backlog item 7). The generation is the caller's:
  // a fold that resolves after the transcript was replaced or a
  // new turn started lands nowhere.
  const foldRemoteHistory = (historyConversationId: string, generation: number) => {
    // Persistent history: a job that completed while no client was polling
    // (for example finished by the server's background reconciler) is
    // folded back into its original turn, beyond the resume window, so
    // Web and Desktop show the same finished video.
    void fetchMediaJobHistory(historyConversationId)
      .then((jobs) => {
        if (generationRef.current !== generation) return;
        if (jobs && jobs.length > 0) setMessages((prev) => foldHistoryJobs(prev, jobs));
      })
      .catch(() => {
        // History is best-effort; the persisted conversation still renders.
      });
    // Background runs that finished while no client was attached are
    // folded back into the conversation the same way.
    void fetchChatRuns(historyConversationId)
      .then((runs) => {
        if (generationRef.current !== generation) return;
        if (!runs) return;
        // Self-heal: a recovered message belongs in this
        // conversation only when its run is in THIS conversation's
        // journal. Records written before the generation guard
        // existed can carry another conversation's recovered runs
        // (the 2026-12-09 run-9 record held Bean & Leaf's); drop
        // those, keep this conversation's own.
        const ownRunIds = new Set(runs.map((run) => run.runId));
        setMessages((prev) => {
          const healed = prev.filter(
            (message) =>
              !message.id?.startsWith("recovered_") ||
              ownRunIds.has(message.id.slice("recovered_".length)),
          );
          return foldHistoryRuns(healed, runs);
        });
      })
      .catch(() => {});
  };

  // Stability backlog item 7: an already-open page never re-ran
  // the history fold, so records written out-of-band (a permission
  // dispatch's outcome note, a background run that finished while
  // the tab was away) rendered only after a reload or a new turn.
  // The page calls this when the user returns to the tab and when
  // the permission-counts poll shows this conversation's pending
  // count changed. It folds into the CURRENT transcript without
  // replacing it: while a turn is generating it does nothing (the
  // stream owns the transcript then; the next trigger or the next
  // conversation load folds what completed meanwhile), and the
  // generation guard keeps a late fold out of a transcript that
  // advanced after the fetch started. Dedupe is foldHistoryRuns'
  // own (content + recovered-id set), so a redundant call is a
  // no-op.
  const refreshHistory = useCallback(() => {
    if (isGenerating) return;
    foldRemoteHistory(conversationId, generationRef.current);
  }, [conversationId, isGenerating]);

  const loadMessages = useCallback(
    (newMessages: ChatMessage[], forConversationId?: string) => {
      // History folds must query the conversation being restored, not
      // the one the hook was rendered with: the page switches sessions
      // with setCurrentSessionId + loadMessages in the same handler,
      // and the state update lands only on the next render — querying
      // with the stale id silently recovered nothing (staging,
      // 2026-12-08: a background run's result never appeared in its
      // reopened conversation).
      const historyConversationId = forConversationId ?? conversationId;
      const generation = ++generationRef.current;
      cancelGeneration();
      stopRecovery();
      setMessages(newMessages);
      setError(null);
      setLatestUsage(null);
      setActiveTraceId(null);
      setActiveActivity(null);
      // A conversation restored after a refresh may still own a pending media
      // job; resume recovery instead of leaving the card stuck or regenerating.
      const pending = pendingRecovery(newMessages);
      if (pending?.message.id) startRecovery(pending.message.id, pending.ids);
      foldRemoteHistory(historyConversationId, generation);
    },
    [cancelGeneration, stopRecovery, startRecovery, conversationId],
  );

  return {
    messages,
    isGenerating,
    error,
    latestUsage,
    activeTraceId,
    activeActivity,
    recovery,
    sendMessage,
    cancelGeneration,
    retryLastMessage,
    clearChat,
    loadMessages,
    refreshHistory,
    reviewFileChange,
    dismissRecovery: stopRecovery,
  };
}
