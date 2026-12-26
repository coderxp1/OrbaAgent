import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ToolRegistry, ToolRouter } from "@orbaagent/agent-runtime";
import { createMuseRunGateway } from "@orbaagent/model-gateway";
import { type CallerIdentity, entitlementsForPlan, hasFeature } from "@orbaagent/shared";
import postcss from "postcss";
import {
  admitRun,
  getChatRunStore,
  registerRunController,
  unregisterRunController,
} from "./chat-runs";

const root = join(homedir(), ".local/share/orbaagent-muse");
const modelId = "muse-spark-1.3";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export function internalOperator(request: Request, id: CallerIdentity) {
  return (
    process.env.NODE_ENV === "development" &&
    process.env.ORBA_INTERNAL_MUSE_CODE === "true" &&
    request.headers.get("host") === "127.0.0.1:41731" &&
    id.authenticated &&
    id.source === "session" &&
    id.tenantId === process.env.ORBA_MUSE_TENANT &&
    id.userId === process.env.ORBA_MUSE_USER &&
    hasFeature(id.entitlements ?? entitlementsForPlan("free"), "workspace.access")
  );
}
function project(id: CallerIdentity, c: string) {
  if (!/^session_[0-9]{13}$/.test(c)) throw new Error("Invalid conversation");
  return join(root, "projects", hash(JSON.stringify([id.tenantId, id.userId, c])));
}
export async function preview(id: CallerIdentity, c: string) {
  return readFile(join(project(id, c), "dist/index.html"), "utf8");
}

async function generate(prompt: string, signal: AbortSignal) {
  const file = join(root, "pilot", `${randomUUID()}.txt`);
  await writeFile(file, prompt, { mode: 0o600, flag: "wx" });
  const child = spawn(
    join(root, "cli"),
    [
      "exec",
      "--model",
      modelId,
      "--workspace",
      join(root, "pilot/work"),
      "--disable-shell",
      "--disable-write",
      "--disable-web-tools",
      "--disable-reminders",
      "--disable-request-user-input",
      "--no-foreign-personal-context",
      "--no-session-log",
      "--approval-judge",
      "off",
      "--max-model-steps",
      "1",
      "--json",
      "--prompt-file",
      file,
    ],
    {
      cwd: root,
      env: { NODE_ENV: "development", PATH: "/usr/bin:/bin", HOME: root },
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    },
  );
  let data = "";
  const stop = () => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {}
  };
  const abort = AbortSignal.any([signal, AbortSignal.timeout(150000)]);
  abort.addEventListener("abort", stop, { once: true });
  try {
    if (abort.aborted) stop();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      data += chunk;
      if (data.length > 2000000) stop();
    });
    child.stdin.on("error", () => {});
    const exit = new Promise((resolve) => {
      child.on("error", () => resolve(-1));
      child.on("close", resolve);
    });
    child.stdin.end();
    if ((await exit) !== 0) throw new Error("CLI failed");
  } finally {
    abort.removeEventListener("abort", stop);
    await unlink(file);
  }
  const records = data
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).payload);
  const terminal = records.find((p) => p.kind === "run_terminal");
  const usage = records.find((p) => p.kind === "run_usage");
  const model = usage?.models?.[0];
  if (
    terminal?.terminal !== "completed" ||
    !terminal.text ||
    usage?.completed_calls !== 1 ||
    model?.model !== modelId ||
    usage.command_id !== terminal.command_id
  )
    throw new Error("Incomplete CLI response");
  return {
    id: terminal.command_id as string,
    text: terminal.text as string,
    input: Number(model.input_tokens),
    output: Number(model.output_tokens),
  };
}

export function internalSite(request: Request, id: CallerIdentity, c: string, prompt: string) {
  const store = getChatRunStore();
  if (
    !store ||
    !internalOperator(request, id) ||
    !/^session_[0-9]{13}$/.test(c) ||
    !prompt?.trim() ||
    prompt.length > 2000
  )
    return Response.json({ error: "Internal project unavailable" }, { status: 403 });
  const entitlements = id.entitlements ?? entitlementsForPlan("free");
  if (!hasFeature(entitlements, "projects.write") || !hasFeature(entitlements, "agent.code"))
    return new Response(null, { status: 403 });
  const traceId = `trace_${randomUUID()}`;
  const runId = `run_${randomUUID()}`;
  const trace = {
    tenantId: id.tenantId,
    userId: id.userId,
    conversationId: c,
    agentRunId: runId,
    traceId,
  };
  const admission = admitRun(store, { ...trace, runId, clientRequestId: null });
  if (admission.action !== "start") return new Response(null, { status: 409 });
  const abort = new AbortController();
  registerRunController(runId, abort);
  const signal = abort.signal;
  const dir = project(id, c);
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (event: object) =>
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify({ ...event, traceId })}\n\n`),
        );
      const text = (textDelta: string) => {
        store.appendText(runId, textDelta);
        emit({ type: "text_delta", textDelta });
      };
      const tools: { name: string; success: boolean }[] = [];
      const registry = new ToolRegistry({ allowedToolNames: ["read_file", "write_file"] });
      registry.activateTools(["read_file", "write_file"]);
      const router = new ToolRouter({ registry });
      const execute = async (name: string, args: Record<string, unknown>, callId: string) => {
        signal.throwIfAborted();
        const { result } = await router.routeAndExecute(callId, name, args, {
          ...trace,
          workspaceDir: dir,
          signal,
          entitlements,
        });
        tools.push({ name, success: result.success });
        emit({
          type: "tool_call_result",
          toolResult: {
            ...result,
            output: result.success ? "index.html" : "Operation failed",
            error: undefined,
          },
        });
        if (!result.success) throw new Error("Native tool failed");
        return result.output;
      };
      let phase = "initializing";
      try {
        text("Muse Code · Preparing the private workspace.\n");
        await mkdir(join(dir, "dist"), { recursive: true, mode: 0o700 });
        let previous = "";
        try {
          await readFile(join(dir, "index.html"), "utf8");
          previous = String(await execute("read_file", { filePath: "index.html" }, randomUUID()));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        phase = "generation";
        const gateway = createMuseRunGateway({
          scope: trace,
          modelId,
          signal,
          entitled: () => internalOperator(request, id),
          transport: async function* (input, stop) {
            const answer = await generate(
              [
                "You are designing a private static site. Return ONLY one complete HTML5 document starting with <!doctype html>, with exactly one inline <style> and semantic body. No JavaScript, external resources, forms, links to external sites, or markdown. Use elaborate original inline SVG artwork, excellent typography, intentional responsive layout and CSS-only interactive controls. Use under 9000 characters. Never call any tools. The application writes your HTML using write_file. Preserve existing work on edits.",
                "Existing index.html data:",
                previous,
                "Owner request:",
                String(input.messages.at(-1)?.content),
              ].join("\n"),
              stop,
            );
            const html = answer.text
              .trim()
              .replace(/^\x60{3}html\s*/i, "")
              .replace(/\x60{3}$/, "")
              .trim();
            if (
              !/^<!doctype html>/i.test(html) ||
              html.length > 60000 ||
              /<(?:script|iframe|object|base|embed|form)\b|<meta[^>]+http-equiv/i.test(html)
            )
              throw new Error("Invalid site");
            yield {
              kind: "call",
              call: {
                id: answer.id,
                name: "write_file",
                arguments: { filePath: "index.html", content: html },
              },
            };
            yield {
              kind: "end",
              reason: "tool_calls",
              usage: {
                promptTokens: answer.input,
                completionTokens: answer.output,
                totalTokens: answer.input + answer.output,
              },
            };
          },
        });
        const result = await gateway.chat({
          trace,
          modelId,
          messages: [{ role: "user", content: prompt }],
          stream: true,
          tools: registry.getActiveToolDefinitions().filter((t) => t.name === "write_file"),
        });
        const call = result.toolCalls?.[0];
        if (call?.name !== "write_file" || call.arguments.filePath !== "index.html")
          throw new Error("No write");
        phase = "write";
        emit({
          type: "tool_call_start",
          toolCall: { id: call.id, name: call.name, arguments: { filePath: "index.html" } },
        });
        await execute(call.name, call.arguments, call.id);
        text("Wrote index.html · Building CSS and HTML.\n");
        phase = "build";
        const source = String(await execute("read_file", { filePath: "index.html" }, randomUUID()));
        if (!/<\/html>/i.test(source) || !/<body\b/i.test(source)) throw new Error("Missing HTML");
        const style = /<style[^>]*>([\s\S]+?)<\/style>/i.exec(source);
        if (!style) throw new Error("Missing CSS");
        const css = postcss.parse(style[1]);
        css.walkComments((comment) => {
          comment.remove();
        });
        const built = source
          .replace(style[0], () => `<style>${css.toString()}</style>`)
          .replace(/>\s+</g, "><");
        signal.throwIfAborted();
        const tmp = join(dir, "dist", `${runId}.html`);
        await writeFile(tmp, built, { mode: 0o600 });
        await rename(tmp, join(dir, "dist/index.html"));
        const sha = hash(built);
        await appendFile(
          join(dir, "builds.jsonl"),
          `${JSON.stringify({
            runId,
            traceId,
            commandId: call.id,
            modelId,
            usage: result.usage,
            tools,
            sha,
            previous: previous ? hash(previous) : null,
            bytes: Buffer.byteLength(built),
            at: new Date().toISOString(),
          })}\n`,
          { mode: 0o600 },
        );
        text(`Build passed · ${sha.slice(0, 10)}\n[Private preview](/api/internal/site?c=${c})`);
        emit({ type: "usage", usage: result.usage });
        store.recordTrace(runId, {
          profile: "internal",
          reasoning: "standard",
          model: modelId,
          tools,
        });
        store.finish(runId, "completed");
        emit({ type: "done", finishReason: "stop" });
      } catch {
        store.finish(runId, signal.aborted ? "cancelled" : "failed");
        if (!signal.aborted)
          emit({
            type: "error",
            error: { code: "BUILD_FAILED", message: `Internal site failed during ${phase}` },
          });
      } finally {
        unregisterRunController(runId);
        if (!signal.aborted) {
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        }
      }
    },
    cancel() {
      abort.abort();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
  });
}
