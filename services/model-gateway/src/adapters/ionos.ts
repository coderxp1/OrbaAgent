import * as fs from "node:fs";
import {
  type ChatCompletionRequest,
  type NormalizedEvent,
  OrbaError,
  type ProviderId,
  type ToolCall,
  type UsageStats,
} from "@orbaagent/shared";
import type { IModelProviderAdapter } from "./base.js";

export interface IonosAdapterConfig {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

export class IonosAdapter implements IModelProviderAdapter {
  public readonly providerId: ProviderId = "ionos";
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(config?: IonosAdapterConfig) {
    this.apiKey = this.resolveApiKey(config?.apiKey);
    this.baseUrl = (
      config?.baseUrl ||
      process.env.IONOS_BASE_URL ||
      "https://openai.inference.de-txl.ionos.com/v1"
    ).replace(/\/+$/, "");
    this.timeoutMs = config?.timeoutMs || Number(process.env.IONOS_TIMEOUT_MS) || 30000;
    this.maxRetries = config?.maxRetries ?? Number(process.env.IONOS_MAX_RETRIES ?? 2);
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  private resolveApiKey(explicitKey?: string): string | undefined {
    if (explicitKey && explicitKey !== "undefined" && explicitKey.trim().length > 0) {
      return explicitKey.trim();
    }

    // Check secure file indirection first (preferred: keeps secrets out of process listings & inspect)
    const secretFilePath =
      process.env.IONOS_API_KEY_FILE ||
      process.env.IONOS_TOKEN_FILE ||
      "/opt/orbaagent-staging/secrets/ionos.token";

    if (secretFilePath) {
      try {
        if (fs.existsSync(secretFilePath)) {
          const content = fs.readFileSync(secretFilePath, "utf-8").trim();
          if (content.length > 0) {
            return content;
          }
        }
      } catch {
        // Fall back to environment variables if file read fails
      }
    }

    const raw =
      process.env.IONOS_API_TOKEN ||
      process.env.IONOS_API_KEY ||
      process.env.IONOS_TOKEN;

    return raw && raw !== "undefined" && raw.trim().length > 0 ? raw.trim() : undefined;
  }

  async *streamChat(
    request: ChatCompletionRequest,
  ): AsyncGenerator<NormalizedEvent, void, unknown> {
    const isProd = process.env.NODE_ENV === "production";
    const allowMock =
      process.env.USE_MOCK_PROVIDERS === "true" || process.env.ALLOW_MOCK_PROVIDERS === "true";

    // Enforce production security credentials
    if (!this.apiKey && isProd) {
      throw new OrbaError(
        "IONOS API key (IONOS_API_TOKEN / IONOS_API_KEY_FILE) is missing in production environment",
        "MISSING_PRODUCTION_CREDENTIALS",
        401,
      );
    }

    // Dev/Test Mock Streaming Fallback if credentials missing and mock explicitly enabled
    if (!this.apiKey && allowMock) {
      yield* this.streamMock(request);
      return;
    }

    if (!this.apiKey) {
      throw new OrbaError(
        "IONOS API key missing. Set IONOS_API_TOKEN or configure IONOS_API_KEY_FILE.",
        "MISSING_API_KEY",
        401,
      );
    }

    let response: Response | null = null;
    let lastError: Error | null = null;

    // Bounded retries for connection & initial HTTP request
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const payload: Record<string, unknown> = {
          model: request.modelId || "openai/gpt-oss-120b",
          messages: request.messages.map((m) => {
            if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
              return {
                role: "assistant",
                content: m.content || null,
                tool_calls: m.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function",
                  function: {
                    name: tc.name,
                    arguments:
                      typeof tc.arguments === "string"
                        ? tc.arguments
                        : JSON.stringify(tc.arguments),
                  },
                })),
              };
            }
            if (m.role === "tool") {
              return { role: m.role, content: m.content, tool_call_id: m.toolCallId };
            }
            return {
              role: m.role,
              content: m.content,
            };
          }),
          stream: true,
          stream_options: { include_usage: true },
        };

        if (request.temperature !== undefined) {
          payload.temperature = request.temperature;
        }
        if (request.maxTokens !== undefined) {
          payload.max_tokens = request.maxTokens;
        }

        if (request.tools && request.tools.length > 0) {
          payload.tools = request.tools.map((t) => ({
            type: "function",
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }));
        }

        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
            "User-Agent": "OrbaAgent-ModelGateway/1.0",
          },
          signal: controller.signal,
          body: JSON.stringify(payload),
        });

        clearTimeout(timer);

        if (res.ok) {
          response = res;
          break;
        }

        await res.body?.cancel().catch(() => undefined);
        if (res.status === 401 || res.status === 403) {
          throw new OrbaError(
            "IONOS authentication failed: check IONOS_API_TOKEN credentials",
            "INVALID_CREDENTIALS",
            res.status,
          );
        }

        if (res.status === 429) {
          throw new OrbaError(
            "IONOS rate limit reached",
            "RATE_LIMITED",
            429,
          );
        }

        lastError = new OrbaError(
          `IONOS API returned HTTP ${res.status}`,
          "PROVIDER_ERROR",
          res.status,
        );

        // Don't retry client 4xx errors other than rate limits
        if (res.status >= 400 && res.status < 500) {
          throw lastError;
        }
      } catch (err: unknown) {
        clearTimeout(timer);
        if (err instanceof OrbaError && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 429) {
          throw err;
        }
        lastError = err instanceof Error ? err : new Error(String(err));
      }

      if (attempt < this.maxRetries) {
        // Exponential backoff
        await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** attempt, 4000)));
      }
    }

    if (!response) {
      throw lastError || new Error("Failed to connect to IONOS API after retries");
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response reader from IONOS API stream");

    const controller = new AbortController();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    let streamTimer: NodeJS.Timeout | null = null;
    const resetStreamTimer = () => {
      if (streamTimer) clearTimeout(streamTimer);
      streamTimer = setTimeout(() => {
        controller.abort(
          new OrbaError(
            `IONOS stream stalled: no chunk received for ${this.timeoutMs}ms`,
            "PROVIDER_TIMEOUT",
            504,
          ),
        );
      }, this.timeoutMs);
    };

    resetStreamTimer();

    const toolCallAccumulator: Record<number, { id: string; name: string; args: string }> = {};

    try {
      while (true) {
        if (controller.signal.aborted) {
          throw (
            controller.signal.reason ||
            new OrbaError(
              `IONOS stream timed out after ${this.timeoutMs}ms`,
              "PROVIDER_TIMEOUT",
              504,
            )
          );
        }

        const readPromise = reader.read();
        const timeoutPromise = new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => {
            reject(
              controller.signal.reason ||
                new OrbaError(
                  `IONOS stream timed out after ${this.timeoutMs}ms`,
                  "PROVIDER_TIMEOUT",
                  504,
                ),
            );
          });
        });

        const { done, value } = await Promise.race([readPromise, timeoutPromise]);
        if (done) break;

        resetStreamTimer();

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(":")) continue;
          if (trimmed === "data: [DONE]") break;

          if (trimmed.startsWith("data: ")) {
            try {
              const parsed = JSON.parse(trimmed.slice(6));
              const upstreamModel = typeof parsed.model === "string" && /^[a-zA-Z0-9._:/-]{1,160}$/.test(parsed.model)
                ? parsed.model : undefined;
              const choice = parsed.choices?.[0];
              const delta = choice?.delta;

              // Parse reasoning tokens (gpt-oss-120b and thinking models)
              const reasoning = delta?.reasoning || delta?.reasoning_content;
              if (reasoning) {
                yield {
                  type: "thinking_delta",
                  traceId: request.trace.traceId,
                  thinkingDelta: reasoning,
                };
              }

              // Parse standard response text
              if (delta?.content) {
                yield {
                  type: "text_delta",
                  traceId: request.trace.traceId,
                  textDelta: delta.content,
                };
              }

              // Parse tool calls
              if (delta?.tool_calls) {
                for (const tc of delta.tool_calls) {
                  const idx = tc.index ?? 0;
                  if (!toolCallAccumulator[idx]) {
                    toolCallAccumulator[idx] = {
                      id: tc.id || `call_${Date.now()}_${idx}`,
                      name: tc.function?.name || "",
                      args: "",
                    };
                  }
                  if (tc.id) toolCallAccumulator[idx].id = tc.id;
                  if (tc.function?.name) {
                    const incoming = tc.function.name;
                    const current = toolCallAccumulator[idx].name;
                    if (!current) {
                      toolCallAccumulator[idx].name = incoming;
                    } else if (incoming.startsWith(current)) {
                      toolCallAccumulator[idx].name = incoming;
                    } else if (!current.includes(incoming)) {
                      toolCallAccumulator[idx].name += incoming;
                    }
                  }
                  if (tc.function?.arguments) {
                    toolCallAccumulator[idx].args += tc.function.arguments;
                  }
                }
              }

              if (parsed.usage) {
                yield {
                  type: "usage",
                  traceId: request.trace.traceId,
                  usage: {
                    promptTokens: parsed.usage.prompt_tokens ?? 0,
                    completionTokens: parsed.usage.completion_tokens ?? 0,
                    totalTokens: parsed.usage.total_tokens ?? 0,
                  },
                };
              }

              if (choice?.finish_reason) {
                // Flush any accumulated tool calls
                for (const idx of Object.keys(toolCallAccumulator)) {
                  const acc = toolCallAccumulator[Number(idx)];
                  if (acc && acc.name) {
                    let parsedArgs: Record<string, unknown> = {};
                    try {
                      parsedArgs = JSON.parse(acc.args || "{}");
                    } catch {
                      parsedArgs = { raw: acc.args };
                    }
                    yield {
                      type: "tool_call_start",
                      traceId: request.trace.traceId,
                      toolCall: {
                        id: acc.id,
                        name: acc.name,
                        arguments: parsedArgs,
                      },
                    };
                  }
                }

                yield {
                  type: "done",
                  traceId: request.trace.traceId,
                  upstreamModel,
                  finishReason: choice.finish_reason,
                };
              }
            } catch {
              // Ignore malformed JSON chunks in SSE stream
            }
          }
        }
      }
    } finally {
      if (streamTimer) clearTimeout(streamTimer);
      try {
        await reader.cancel();
      } catch {
        // Reader cancellation cleanup
      }
    }
  }

  private async *streamMock(
    request: ChatCompletionRequest,
  ): AsyncGenerator<NormalizedEvent, void, unknown> {
    const isReasoning = request.modelId?.includes("gpt-oss");
    if (isReasoning) {
      yield {
        type: "thinking_delta",
        traceId: request.trace.traceId,
        thinkingDelta:
          "[IONOS Reasoning Engine] Step-by-step reasoning trace executed via hosted fallback...",
      };
    }

    const responseText = isReasoning
      ? "OrbaAgent reasoning task executed via IONOS hosted reasoning fallback (openai/gpt-oss-120b)."
      : "OrbaAgent conversational task executed via IONOS hosted assistant (mistralai/Mistral-Small-24B-Instruct).";

    for (const char of responseText) {
      yield {
        type: "text_delta",
        traceId: request.trace.traceId,
        textDelta: char,
      };
    }

    yield {
      type: "usage",
      traceId: request.trace.traceId,
      usage: { promptTokens: 12, completionTokens: 28, totalTokens: 40 },
    };

    yield { type: "done", traceId: request.trace.traceId, finishReason: "stop" };
  }

  async chat(request: ChatCompletionRequest): Promise<{
    text: string;
    thinking?: string;
    toolCalls?: ToolCall[];
    usage: UsageStats;
    finishReason: string;
  }> {
    let text = "";
    let thinking = "";
    const toolCalls: ToolCall[] = [];
    let usage: UsageStats = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let finishReason = "stop";

    for await (const event of this.streamChat(request)) {
      if (event.type === "text_delta" && event.textDelta) {
        text += event.textDelta;
      } else if (event.type === "thinking_delta" && event.thinkingDelta) {
        thinking += event.thinkingDelta;
      } else if (event.type === "tool_call_start" && event.toolCall) {
        toolCalls.push(event.toolCall);
      } else if (event.type === "usage" && event.usage) {
        usage = event.usage;
      } else if (event.type === "done" && event.finishReason) {
        finishReason = event.finishReason;
      }
    }

    return { text, thinking: thinking || undefined, toolCalls, usage, finishReason };
  }
}
