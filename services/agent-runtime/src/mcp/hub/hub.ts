import { createHash, randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ITool, ToolExecutionContext } from "../../tools/base.js";
import {
  HubError,
  type RemoteClient,
  type RemoteResult,
  type RemoteTool,
  StreamableMcpClient,
  createPublicHttpsPost,
  validateEndpoint,
} from "./http.js";
import type { HubCredential, HubStore, HubVault } from "./store.js";

/** Supplied only by authenticated server code, never model arguments or request JSON. */
export interface HubPrincipal {
  tenantId: string;
  userId: string;
  administrator?: boolean;
}
export interface HubAgentBinding extends HubPrincipal {
  agentId: string;
  agentRunId: string;
}
export interface HubConnection {
  id: string;
  tenantId: string;
  ownerId: string;
  scope: "personal" | "organization";
  endpoint: string;
  credentialRef?: string;
  ownedCredential?: boolean;
  disabledTools?: string[];
  users: string[];
  agents: string[];
  enabled: boolean;
  disconnected: boolean;
  tools: RemoteTool[];
  approvals: Record<string, { digest: string; cost: "non-billable" | "requires-approval" }>;
}
export interface HubExecution {
  id: string;
  connectionId: string;
  tenantId: string;
  userId: string;
  agentId: string;
  tool: string;
  argumentDigest: string;
  status: "dispatching" | "succeeded" | "failed" | "unknown";
  startedAt: number;
  finishedAt?: number;
  error?: string;
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(",")}}`;
  return JSON.stringify(v);
}
export function toolDigest(tool: RemoteTool): string {
  return createHash("sha256").update(canonical(tool)).digest("hex");
}
/** Single runtime instance; storage transactions serialize metadata. No automatic side-effect replay. */
const heygenReadTools = new Set([
  "list_avatars",
  "list_voices",
  "list_voice_languages",
  "get_video_voice_capabilities",
  "list_avatar_groups",
  "list_avatar_looks",
  "list_videos",
  "get_model_video",
  "get_video_agent_session",
  "list_video_agent_session_videos",
  "get_video",
  "internal_get_video_status",
  "internal_list_videos",
]);

function permitsProviderTool(endpoint: string, name: string) {
  const resource = "https://mcp.heygen.com/mcp/v1";
  return (endpoint !== resource && endpoint !== resource + "/") || heygenReadTools.has(name);
}

export class McpHub {
  private readonly clients = new Map<string, RemoteClient>();
  private readonly busy = new Set<string>();
  private readonly schemaOptions = {
    strict: false,
    allErrors: false,
    validateFormats: false,
    ownProperties: true,
  };
  private readonly ajv = new Ajv(this.schemaOptions);
  private readonly ajv2020 = new Ajv2020(this.schemaOptions);

  private validator(schema: RemoteTool["inputSchema"]) {
    return schema.$schema === "https://json-schema.org/draft/2020-12/schema"
      ? this.ajv2020
      : this.ajv;
  }
  constructor(
    private store: HubStore,
    private vault: HubVault,
    private approvedEndpoints: readonly string[],
    private factory: (c: HubConnection) => RemoteClient = (c) =>
      new StreamableMcpClient(c.endpoint, createPublicHttpsPost(approvedEndpoints), async () =>
        c.credentialRef ? vault.headers(c.tenantId, c.credentialRef, c.endpoint) : {},
      ),
    private maxCallsPerDay?: number,
    private allowCustomEndpoint?: (endpoint: string) => boolean,
  ) {}
  private connection(id: string): HubConnection {
    const c = this.store.get<HubConnection>("connections", id);
    if (!c) throw new HubError("CONNECTION_ACCESS_DENIED");
    return c;
  }
  private manage(p: HubPrincipal, c: HubConnection): void {
    if (
      p.tenantId !== c.tenantId ||
      (c.scope === "organization" ? !p.administrator : p.userId !== c.ownerId)
    )
      throw new HubError("CONNECTION_ACCESS_DENIED");
  }
  private access(p: HubAgentBinding, c: HubConnection): void {
    if (
      p.tenantId !== c.tenantId ||
      !c.enabled ||
      c.disconnected ||
      !c.agents.includes(p.agentId) ||
      (c.scope === "personal" ? p.userId !== c.ownerId : !c.users.includes(p.userId))
    )
      throw new HubError("CONNECTION_ACCESS_DENIED");
  }
  private audit(
    p: HubPrincipal,
    id: string,
    event: string,
    details: Record<string, unknown> = {},
  ): void {
    const auditId = randomUUID();
    this.store.put("audit", auditId, {
      id: auditId,
      tenantId: p.tenantId,
      userId: p.userId,
      connectionId: id,
      event,
      details: this.vault.redact(details),
      at: Date.now(),
    });
  }
  create(
    p: HubPrincipal,
    input: Pick<HubConnection, "endpoint" | "credentialRef" | "scope" | "users" | "agents">,
    credential?: Pick<HubCredential, "header" | "secret">,
    connectionOwnsReference = false,
  ): string {
    if (this.approvedEndpoints.includes(input.endpoint)) {
      validateEndpoint(input.endpoint, this.approvedEndpoints);
    } else {
      const url = validateEndpoint(input.endpoint, [input.endpoint]);
      if (input.scope !== "personal" || !this.allowCustomEndpoint?.(url.href))
        throw new HubError("ENDPOINT_NOT_APPROVED");
    }
    if (input.scope === "organization" && !p.administrator)
      throw new HubError("ORGANIZATION_ADMIN_REQUIRED");
    if (
      (credential && (input.credentialRef || connectionOwnsReference)) ||
      ((credential || connectionOwnsReference) && input.scope !== "personal")
    )
      throw new HubError("PERSONAL_CREDENTIAL_REQUIRED");
    if (input.credentialRef) {
      const credential = this.vault.get(p.tenantId, input.credentialRef, input.endpoint);
      if (
        credential.ownerId !== p.userId &&
        (connectionOwnsReference || !credential.users?.includes(p.userId))
      )
        throw new HubError("CREDENTIAL_OWNER_DENIED");
    }
    const id = randomUUID();
    this.store.transaction(() => {
      const reference = credential ? `connection:${id}` : input.credentialRef;
      if (credential && reference)
        this.vault.put(p.tenantId, reference, {
          ...credential,
          kind: "api-key",
          ownerId: p.userId,
          audiences: [input.endpoint],
        });
      this.store.put("connections", id, {
        ...structuredClone(input),
        credentialRef: reference,
        ownedCredential: Boolean(credential) || connectionOwnsReference,
        id,
        tenantId: p.tenantId,
        ownerId: p.userId,
        enabled: true,
        disconnected: false,
        tools: [],
        approvals: {},
      } satisfies HubConnection);
      this.audit(p, id, "created");
    });
    return id;
  }
  list(p: HubPrincipal): Array<Omit<HubConnection, "credentialRef">> {
    return this.store
      .list<HubConnection>("connections")
      .filter(
        (c) =>
          c.tenantId === p.tenantId &&
          (c.scope === "personal"
            ? c.ownerId === p.userId
            : p.administrator || c.users.includes(p.userId)),
      )
      .map((c) => {
        const { credentialRef, ...safe } = c;
        return safe;
      });
  }
  toolsForAgent(binding: HubAgentBinding): ITool[] {
    return this.list(binding).flatMap((c) => {
      if (
        !c.enabled ||
        c.disconnected ||
        !c.agents.includes(binding.agentId) ||
        (c.scope === "organization" && !c.users.includes(binding.userId))
      )
        return [];
      return this.toolsFor(binding, c.id);
    });
  }
  private client(c: HubConnection): RemoteClient {
    let client = this.clients.get(c.id);
    if (!client) {
      client = this.factory(c);
      this.clients.set(c.id, client);
    }
    return client;
  }
  private async locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw new HubError("CONNECTION_BUSY");
    this.busy.add(id);
    try {
      return await fn();
    } finally {
      this.busy.delete(id);
    }
  }
  private async discoverCurrent(c: HubConnection): Promise<RemoteTool[]> {
    let tools: RemoteTool[];
    try {
      tools = this.vault.redact(await this.client(c).listTools());
    } catch (error) {
      // Drop a stale/expired session. A later explicit request may reconnect;
      // never retry discovery or a side-effecting invocation in this request.
      const client = this.clients.get(c.id);
      this.clients.delete(c.id);
      if (client) await client.disconnect().catch(() => undefined);
      throw error;
    }
    // Discovery creates fresh schema objects: do not retain them indefinitely in AJV.
    this.ajv.removeSchema();
    this.ajv2020.removeSchema();
    for (const tool of tools) {
      try {
        if (tool.inputSchema.$async || Buffer.byteLength(JSON.stringify(tool.inputSchema)) > 65536)
          throw new HubError("INVALID_TOOL_SCHEMA");
        const validate = this.validator(tool.inputSchema).compile(tool.inputSchema);
        if ("$async" in validate && validate.$async) throw new HubError("INVALID_TOOL_SCHEMA");
      } catch {
        throw new HubError("INVALID_TOOL_SCHEMA");
      }
    }
    const fresh = this.connection(c.id);
    fresh.tools = tools;
    for (const [name, approval] of Object.entries(fresh.approvals))
      if (!tools.some((t) => t.name === name && toolDigest(t) === approval.digest))
        delete fresh.approvals[name];
    this.store.put("connections", c.id, fresh);
    return tools;
  }
  async discover(p: HubPrincipal, id: string): Promise<RemoteTool[]> {
    return this.locked(id, async () => {
      const c = this.connection(id);
      this.manage(p, c);
      if (!c.enabled || c.disconnected) throw new HubError("CONNECTION_DISABLED");
      const tools = await this.discoverCurrent(c);
      this.audit(p, id, "discovered");
      return tools;
    });
  }
  approve(
    p: HubPrincipal,
    id: string,
    name: string,
    expectedDigest: string,
    cost: "non-billable" | "requires-approval",
  ): void {
    this.store.transaction(() => {
      const c = this.connection(id);
      this.manage(p, c);
      // Cost classification is operator-only, never taken from untrusted MCP annotations.
      if (!p.administrator) throw new HubError("TOOL_APPROVAL_ADMIN_REQUIRED");
      if (!permitsProviderTool(c.endpoint, name)) throw new HubError("PROVIDER_TOOL_BLOCKED");
      const tool = c.tools.find((t) => t.name === name);
      if (!tool || toolDigest(tool) !== expectedDigest) throw new HubError("TOOL_CHANGED");
      c.approvals[name] = { digest: expectedDigest, cost };
      this.store.put("connections", id, c);
      this.audit(p, id, "tool_approved", { tool: name, digest: expectedDigest, cost });
    });
  }
  setToolEnabled(p: HubPrincipal, id: string, name: string, enabled: boolean): void {
    this.store.transaction(() => {
      const c = this.connection(id);
      this.manage(p, c);
      if (c.disconnected) throw new HubError("CONNECTION_DISABLED");
      if (!c.tools.some((tool) => tool.name === name)) throw new HubError("UNKNOWN_MCP_TOOL");
      const disabled = new Set(c.disabledTools);
      if (enabled) disabled.delete(name);
      else disabled.add(name);
      c.disabledTools = [...disabled];
      this.store.put("connections", id, c);
      this.audit(p, id, enabled ? "tool_enabled" : "tool_disabled", { tool: name });
    });
  }
  async setState(
    p: HubPrincipal,
    id: string,
    state: "enabled" | "disabled" | "disconnected",
  ): Promise<void> {
    const c = this.connection(id);
    this.manage(p, c);
    if (c.disconnected && state !== "disconnected")
      throw new HubError("CREATE_NEW_CONNECTION_REQUIRED");
    c.enabled = state === "enabled";
    c.disconnected = state === "disconnected";
    this.store.transaction(() => {
      if (c.disconnected) {
        if (c.ownedCredential && c.credentialRef) this.vault.remove(c.tenantId, c.credentialRef);
        c.approvals = {};
        c.credentialRef = undefined;
      }
      this.store.put("connections", id, c);
      this.audit(p, id, state);
    });
    const client = this.clients.get(id);
    this.clients.delete(id);
    if (client) await client.disconnect();
  }
  setGrants(p: HubPrincipal, id: string, users: string[], agents: string[]): void {
    this.store.transaction(() => {
      const c = this.connection(id);
      this.manage(p, c);
      c.users = [...users];
      c.agents = [...agents];
      this.store.put("connections", id, c);
      this.audit(p, id, "grants_updated");
    });
    // A provider transport may be bound to an exact agent identity. Recreate it
    // after grant changes, rather than retaining a now-incompatible scoped session.
    const client = this.clients.get(id);
    this.clients.delete(id);
    if (client) void client.disconnect().catch(() => undefined);
  }
  async invoke(
    p: HubAgentBinding,
    id: string,
    name: string,
    args: Record<string, unknown>,
    expectedDigest?: string,
    requestId?: string,
  ): Promise<{ executionId: string; result: RemoteResult }> {
    return this.locked(id, async () => {
      let c = this.connection(id);
      this.access(p, c);
      let validatedArgs: Record<string, unknown>;
      // Snapshot before the first await: caller mutations must not change the
      // arguments validated, digested, and ultimately dispatched.
      try {
        if (
          !args ||
          typeof args !== "object" ||
          Array.isArray(args) ||
          Object.keys(args).some((key) => key.startsWith("_"))
        )
          throw new HubError("INVALID_TOOL_ARGUMENTS");
        const encoded = JSON.stringify(args);
        if (Buffer.byteLength(encoded) > 1048576) throw new HubError("INVALID_TOOL_ARGUMENTS");
        validatedArgs = JSON.parse(encoded);
        if (
          !validatedArgs ||
          typeof validatedArgs !== "object" ||
          Array.isArray(validatedArgs) ||
          Object.keys(validatedArgs).some((key) => key.startsWith("_"))
        )
          throw new HubError("INVALID_TOOL_ARGUMENTS");
      } catch {
        throw new HubError("INVALID_TOOL_ARGUMENTS");
      }
      // Rediscovery invalidates stale approvals before every invocation.
      await this.discoverCurrent(c);
      c = this.connection(id);
      this.access(p, c);
      const tool = c.tools.find((t) => t.name === name);
      if (!permitsProviderTool(c.endpoint, name)) throw new HubError("PROVIDER_TOOL_BLOCKED");
      const approval = c.approvals[name];
      if (c.disabledTools?.includes(name)) throw new HubError("TOOL_DISABLED");
      if (!tool || !approval || approval.digest !== toolDigest(tool))
        throw new HubError("TOOL_NOT_APPROVED");
      if (expectedDigest && expectedDigest !== toolDigest(tool))
        throw new HubError("REGISTERED_TOOL_CHANGED");
      // Paid and unknown-cost tools remain denied until Projects' exact approval binding is integrated.
      if (approval.cost !== "non-billable") throw new HubError("PAID_EXECUTION_NOT_AUTHORIZED");
      if (this.validator(tool.inputSchema).validate(tool.inputSchema, validatedArgs) !== true)
        throw new HubError("INVALID_TOOL_ARGUMENTS");
      const executionId = requestId
        ? createHash("sha256")
            .update(JSON.stringify([p.tenantId, p.userId, p.agentRunId, id, name, requestId]))
            .digest("hex")
        : randomUUID();
      const execution: HubExecution = {
        id: executionId,
        connectionId: id,
        tenantId: p.tenantId,
        userId: p.userId,
        agentId: p.agentId,
        tool: name,
        argumentDigest: toolDigest(validatedArgs as unknown as RemoteTool),
        status: "dispatching",
        startedAt: Date.now(),
      };
      this.store.transaction(() => {
        if (this.store.get("executions", execution.id))
          throw new HubError("DUPLICATE_EXECUTION_DO_NOT_REPLAY");
        if (this.maxCallsPerDay !== undefined) {
          const owner = JSON.stringify([p.tenantId, p.userId]);
          const day = new Date(execution.startedAt).toISOString().slice(0, 10);
          const previous = this.store.get<{ day: string; calls: number }>("usage", owner);
          const calls = previous?.day === day ? previous.calls : 0;
          if (calls >= this.maxCallsPerDay) throw new HubError("DAILY_MCP_LIMIT_REACHED");
          this.store.put("usage", owner, { day, calls: calls + 1 });
        }
        this.store.put("executions", execution.id, execution);
        this.audit(p, id, "dispatching", { executionId: execution.id, tool: name });
      });
      try {
        const result = this.vault.redact(await this.client(c).callTool(name, validatedArgs));
        execution.status = result.isError ? "failed" : "succeeded";
        execution.finishedAt = Date.now();
        this.store.transaction(() => {
          this.store.put("executions", execution.id, execution);
          this.audit(p, id, execution.status, { executionId: execution.id, tool: name });
        });
        return { executionId: execution.id, result };
      } catch {
        execution.status = "unknown";
        execution.error = "REMOTE_OUTCOME_UNKNOWN";
        execution.finishedAt = Date.now();
        this.store.transaction(() => {
          this.store.put("executions", execution.id, execution);
          this.audit(p, id, "unknown", { executionId: execution.id, tool: name });
        });
        this.clients.delete(id);
        throw new HubError("REMOTE_OUTCOME_UNKNOWN");
      }
    });
  }
  history(p: HubPrincipal, id: string): HubExecution[] {
    const c = this.connection(id);
    this.manage(p, c);
    return this.store
      .list<HubExecution>("executions")
      .filter((e) => e.connectionId === id && e.tenantId === p.tenantId);
  }
  auditLog(p: HubPrincipal, id: string): unknown[] {
    this.manage(p, this.connection(id));
    return this.store.list<{ connectionId: string }>("audit").filter((e) => e.connectionId === id);
  }
  /** Call only during exclusive startup, not while another runtime owns this store. */
  recoverInterrupted(): number {
    return this.store.transaction(() => {
      let count = 0;
      for (const e of this.store.list<HubExecution>("executions"))
        if (e.status === "dispatching") {
          e.status = "unknown";
          e.error = "PROCESS_INTERRUPTED";
          this.store.put("executions", e.id, e);
          count++;
        }
      return count;
    });
  }
  toolsFor(binding: HubAgentBinding, id: string): ITool[] {
    const p = Object.freeze({ ...binding });
    const c = this.connection(id);
    this.access(p, c);
    return c.tools
      .filter(
        (t) => permitsProviderTool(c.endpoint, t.name) && !c.disabledTools?.includes(t.name) && c.approvals[t.name]?.digest === toolDigest(t),
      )
      .map((t) => {
        const name = `mcp_hub_${id.replace(/-/g, "")}_${createHash("sha256").update(t.name).digest("hex").slice(0, 16)}`;
        const definition = {
          name,
          description: `[External MCP] ${t.description || t.name}`,
          parameters: t.inputSchema,
        };
        return {
          definition,
          metadata: {
            ...definition,
            category: "mcp",
            provider: "mcp",
            riskTier: "TIER_2_EXEC" as const,
            keywords: ["mcp", t.name],
            version: "0.1.0",
            isCore: false,
          },
          execute: async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
            const started = Date.now();
            const toolCallId =
              typeof args._toolCallId === "string" ? args._toolCallId : randomUUID();
            try {
              if (
                ctx.tenantId !== p.tenantId ||
                ctx.userId !== p.userId ||
                ctx.agentRunId !== p.agentRunId
              )
                throw new HubError("BOUND_PRINCIPAL_MISMATCH");
              const clean = Object.fromEntries(
                Object.entries(args).filter(
                  ([key]) => key !== "_toolCallId" && key !== "_managedPids",
                ),
              );
              const { executionId, result } = await this.invoke(
                p,
                id,
                t.name,
                clean,
                toolDigest(t),
                toolCallId,
              );
              return {
                toolCallId,
                name,
                success: !result.isError,
                output: JSON.stringify(result),
                executionTimeMs: Date.now() - started,
                metadata: { executionId, mcpResult: result },
              };
            } catch (e) {
              return {
                toolCallId,
                name,
                success: false,
                output: "",
                error: e instanceof HubError ? e.code : "HUB_EXECUTION_FAILED",
                executionTimeMs: Date.now() - started,
              };
            }
          },
        };
      });
  }
}
