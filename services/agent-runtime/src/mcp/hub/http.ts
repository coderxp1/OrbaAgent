import { resolve4 } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
export class HubError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "HubError";
  }
}
const blocked = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(ip, bits, "ipv4");
export function publicIPv4(ip: string): boolean {
  return isIP(ip) === 4 && !blocked.check(ip, "ipv4");
}
export function validateEndpoint(endpoint: string, approved: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new HubError("INVALID_ENDPOINT");
  }
  if (
    !approved.includes(endpoint) ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port && url.port !== "443") ||
    isIP(url.hostname) ||
    !url.hostname.includes(".")
  )
    throw new HubError("ENDPOINT_NOT_APPROVED");
  return url;
}
export interface HttpReply {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}
export type HttpPost = (
  url: string,
  headers: Record<string, string>,
  body: string,
  responseId?: number,
) => Promise<HttpReply>;
/** Exact allowlist, public IPv4 DNS pinning and verified TLS. Never follows redirects or retries. */
export function createPublicHttpsPost(
  approved: readonly string[],
  timeoutMs = 30000,
  maxBytes = 2000000,
  deniedAddresses: readonly string[] = [],
): HttpPost {
  const allowlist = [...approved];
  return async (endpoint, headers, body, responseId) => {
    const url = validateEndpoint(endpoint, allowlist);
    const deadline = Date.now() + timeoutMs;
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    let addresses: string[];
    try {
      addresses = await Promise.race([
        resolve4(url.hostname),
        new Promise<never>((_, reject) => {
          dnsTimer = setTimeout(() => reject(new HubError("DNS_TIMEOUT")), timeoutMs);
        }),
      ]);
    } catch {
      throw new HubError("DNS_FAILED");
    } finally {
      clearTimeout(dnsTimer);
    }
    if (!addresses.length || addresses.some((a) => !publicIPv4(a) || deniedAddresses.includes(a)))
      throw new HubError("PRIVATE_DESTINATION_BLOCKED");
    if (Buffer.byteLength(body) > maxBytes) throw new HubError("REQUEST_TOO_LARGE");
    return new Promise<HttpReply>((resolve, reject) => {
      let settled = false;
      let total = 0;
      let buffer = "";
      const finish = (err?: HubError, reply?: HttpReply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(reply!);
        req.destroy();
      };
      const req = request(
        url,
        {
          method: "POST",
          agent: false,
          family: 4,
          lookup: (_host, _options, callback) => callback(null, addresses[0], 4),
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "User-Agent": "Orba-MCP-Hub/0.1.0",
            ...headers,
          },
        },
        (res) => {
          const status = res.statusCode || 0;
          const responseHeaders: Record<string, string> = {};
          for (const name of ["content-type", "mcp-session-id"])
            if (typeof res.headers[name] === "string")
              responseHeaders[name] = res.headers[name] as string;
          if (status < 200 || status >= 300) {
            finish(new HubError(status === 401 ? "AUTH_REQUIRED" : `HTTP_${status}`));
            return;
          }
          if (status === 202 || status === 204) {
            finish(undefined, { status, headers: responseHeaders, body: null });
            return;
          }
          const sse = String(res.headers["content-type"]).includes("text/event-stream");
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            total += Buffer.byteLength(chunk);
            if (total > maxBytes) {
              finish(new HubError("RESPONSE_TOO_LARGE"));
              return;
            }
            buffer += chunk;
            if (sse) {
              while (true) {
                const match = /\r?\n\r?\n/.exec(buffer);
                if (!match) break;
                const event = buffer.slice(0, match.index);
                buffer = buffer.slice(match.index + match[0].length);
                const data = event
                  .split(/\r?\n/)
                  .filter((l) => l.startsWith("data:"))
                  .map((l) => l.slice(5).replace(/^ /, ""))
                  .join("\n");
                if (!data) continue;
                try {
                  const parsed = JSON.parse(data);
                  if (responseId !== undefined && parsed.id === responseId) {
                    finish(undefined, { status, headers: responseHeaders, body: parsed });
                    return;
                  }
                } catch {
                  finish(new HubError("INVALID_SSE"));
                  return;
                }
              }
            }
          });
          res.on("end", () => {
            if (settled) return;
            if (sse) {
              finish(new HubError("MISSING_RPC_RESPONSE"));
              return;
            }
            try {
              finish(undefined, {
                status,
                headers: responseHeaders,
                body: buffer ? JSON.parse(buffer) : null,
              });
            } catch {
              finish(new HubError("INVALID_JSON"));
            }
          });
          res.on("error", () => finish(new HubError("TRANSPORT_FAILED")));
        },
      );
      const timer = setTimeout(
        () => finish(new HubError("TRANSPORT_TIMEOUT")),
        Math.max(1, deadline - Date.now()),
      );
      req.on("error", () => finish(new HubError("TRANSPORT_FAILED")));
      req.end(body);
    });
  };
}
export type StreamingChunkHandler = (chunk: unknown) => void;
export type StreamingHttpPost = (
  url: string,
  headers: Record<string, string>,
  body: string,
  onChunk: StreamingChunkHandler,
  signal?: AbortSignal,
) => Promise<{ status: number; skippedLines?: number }>;

/**
 * Streaming sibling of createPublicHttpsPost with the same allowlist,
 * DNS pinning and TLS discipline. The timeout is an IDLE timeout: it
 * resets on every received chunk, because the caller uses it for
 * long-running provider streams (Langdock agent runs) whose total
 * duration is legitimate as long as the provider keeps sending —
 * the pattern that survives proxy idle limits (HTTP 524) that kill
 * buffered responses. A hard byte cap still bounds the total reply,
 * and an abort signal cancels the request.
 */
export function createStreamingHttpsPost(
  approved: readonly string[],
  idleTimeoutMs = 150_000,
  maxBytes = 33_554_432,
  deniedAddresses: readonly string[] = [],
): StreamingHttpPost {
  const allowlist = [...approved];
  return async (endpoint, headers, body, onChunk, signal) => {
    const url = validateEndpoint(endpoint, allowlist);
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    let addresses: string[];
    try {
      addresses = await Promise.race([
        resolve4(url.hostname),
        new Promise<never>((_, reject) => {
          dnsTimer = setTimeout(() => reject(new HubError("DNS_TIMEOUT")), idleTimeoutMs);
        }),
      ]);
    } catch {
      throw new HubError("DNS_FAILED");
    } finally {
      clearTimeout(dnsTimer);
    }
    if (!addresses.length || addresses.some((a) => !publicIPv4(a) || deniedAddresses.includes(a)))
      throw new HubError("PRIVATE_DESTINATION_BLOCKED");
    if (Buffer.byteLength(body) > maxBytes) throw new HubError("REQUEST_TOO_LARGE");
    return new Promise<{ status: number; skippedLines?: number }>((resolve, reject) => {
      let settled = false;
      let total = 0;
      let buffer = "";
      let skippedLines = 0;
      let timer: ReturnType<typeof setTimeout>;
      const finish = (err?: HubError, status?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve({ status: status ?? 0, skippedLines });
        req.destroy();
      };
      const armIdle = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(new HubError("TRANSPORT_TIMEOUT")), idleTimeoutMs);
      };
      const onAbort = () => finish(new HubError("TRANSPORT_ABORTED"));
      const req = request(
        url,
        {
          method: "POST",
          agent: false,
          family: 4,
          lookup: (_host, _options, callback) => callback(null, addresses[0], 4),
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream, application/json",
            "User-Agent": "Orba-MCP-Hub/0.1.0",
            ...headers,
          },
        },
        (res) => {
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            finish(new HubError(status === 401 ? "AUTH_REQUIRED" : `HTTP_${status}`));
            return;
          }
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            total += Buffer.byteLength(chunk);
            if (total > maxBytes) {
              finish(new HubError("RESPONSE_TOO_LARGE"));
              return;
            }
            armIdle();
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, index).trim();
              buffer = buffer.slice(index + 1);
              if (!line.startsWith("data:")) continue;
              const data = line.slice(5).trim();
              if (!data || data === "[DONE]") continue;
              try {
                onChunk(JSON.parse(data));
              } catch {
                // One malformed line must not kill a long agent run
                // (a full portfolio build died this way on
                // 2026-12-08): skip the line, count it, and let the
                // caller see the count in the run's log line.
                skippedLines += 1;
              }
            }
          });
          res.on("end", () => finish(undefined, status));
          res.on("error", () => finish(new HubError("TRANSPORT_FAILED")));
        },
      );
      armIdle();
      if (signal) {
        if (signal.aborted) {
          finish(new HubError("TRANSPORT_ABORTED"));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      req.on("error", () => finish(new HubError("TRANSPORT_FAILED")));
      req.end(body);
    });
  };
}

export interface RemoteTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}
export interface RemoteResult {
  content: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}
export interface RemoteClient {
  connect(): Promise<void>;
  listTools(): Promise<RemoteTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<RemoteResult>;
  disconnect(): Promise<void>;
}
export class StreamableMcpClient implements RemoteClient {
  private session?: string;
  private nextId = 1;
  private initialized = false;
  private protocol = "2025-03-26";
  public capabilities: Record<string, unknown> = {};
  constructor(
    private endpoint: string,
    private post: HttpPost,
    private auth: () => Promise<Record<string, string>> = async () => ({}),
  ) {}
  private async rpc(
    method: string,
    params: Record<string, unknown>,
    notification = false,
  ): Promise<any> {
    const id = notification ? undefined : this.nextId++;
    const headers = {
      ...(await this.auth()),
      ...(this.session ? { "Mcp-Session-Id": this.session } : {}),
      ...(this.initialized ? { "MCP-Protocol-Version": this.protocol } : {}),
    };
    const reply = await this.post(
      this.endpoint,
      headers,
      JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params }),
      id,
    );
    const session = reply.headers["mcp-session-id"];
    if (session) {
      if (session.length > 1024 || /[^\x21-\x7e]/.test(session))
        throw new HubError("INVALID_SESSION");
      this.session = session;
    }
    if (notification) return;
    const body = reply.body as any;
    if (!body || body.jsonrpc !== "2.0" || body.id !== id)
      throw new HubError("INVALID_RPC_RESPONSE");
    if (body.error) throw new HubError("REMOTE_RPC_ERROR");
    if (!Object.hasOwn(body, "result")) throw new HubError("MISSING_RPC_RESULT");
    return body.result;
  }
  async connect(): Promise<void> {
    if (this.initialized) return;
    const result = await this.rpc("initialize", {
      protocolVersion: this.protocol,
      capabilities: {},
      clientInfo: { name: "orba-mcp-hub", version: "0.1.0" },
    });
    if (!["2024-11-05", "2025-03-26", "2025-06-18"].includes(result?.protocolVersion))
      throw new HubError("UNSUPPORTED_PROTOCOL");
    this.protocol = result.protocolVersion;
    this.capabilities = result.capabilities || {};
    this.initialized = true;
    try {
      await this.rpc("notifications/initialized", {}, true);
    } catch (e) {
      this.initialized = false;
      throw e;
    }
  }
  async listTools(): Promise<RemoteTool[]> {
    await this.connect();
    const tools: RemoteTool[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.rpc("tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(result?.tools)) throw new HubError("INVALID_TOOL_LIST");
      for (const tool of result.tools) {
        if (
          typeof tool.name !== "string" ||
          !/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name) ||
          !tool.inputSchema ||
          tool.inputSchema.type !== "object" ||
          tools.some((t) => t.name === tool.name)
        )
          throw new HubError("INVALID_TOOL_SCHEMA");
        tools.push(tool);
        if (tools.length > 500) throw new HubError("TOO_MANY_TOOLS");
      }
      if (!result.nextCursor) return tools;
      cursor = result.nextCursor;
      if (typeof cursor !== "string" || cursors.has(cursor))
        throw new HubError("INVALID_PAGINATION");
      cursors.add(cursor);
    }
    throw new HubError("TOO_MANY_PAGES");
  }
  async callTool(name: string, args: Record<string, unknown>): Promise<RemoteResult> {
    await this.connect();
    const result = await this.rpc("tools/call", { name, arguments: args });
    if (!result || !Array.isArray(result.content)) throw new HubError("INVALID_TOOL_RESULT");
    return result;
  }
  /** Local session disposal. Remote session expiry remains the server's responsibility. */
  async disconnect(): Promise<void> {
    this.initialized = false;
    this.session = undefined;
  }
}
