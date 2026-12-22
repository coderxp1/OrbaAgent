import { randomUUID } from "node:crypto";
import { ConnectorAuthorizationRequired, connectorOwner, managedApps } from "@/lib/managed-apps";
import { emailIsVerified, loadAccount } from "@/lib/supabase/identity";
import { connectorDataClient, supabaseAdminClient } from "@/lib/supabase/server";
import { HubError } from "@orbaagent/agent-runtime";
import type { CallerIdentity } from "@orbaagent/shared";

type JobOwner = Pick<CallerIdentity, "tenantId" | "userId" | "source" | "entitlements">;
type Job = {
  id: string;
  owner_key: string;
  user_id: string;
  app: string;
  operation: string;
  connection_id: string;
  arguments: Record<string, unknown>;
  claim_id: string;
};

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const allowedPlan = (plan?: string) => plan === "pro" || plan === "enterprise";

export function connectorJobsEnabled(identity: JobOwner) {
  return (
    process.env.ORBA_CONNECTOR_JOB_WORKER === "true" &&
    identity.source === "supabase" &&
    identity.tenantId === identity.userId &&
    uuid.test(identity.userId) &&
    allowedPlan(identity.entitlements?.plan)
  );
}

/**
 * The run/conversation a job is enqueued for, when the caller
 * knows it (core engine F3, design §3.4). Recorded as the job's
 * run-join key in the worker state journal
 * (`connector-run-links.ts`) so the audit read model can join
 * the job — and, through `job_id`, its executions — back to the
 * run that caused them. Callers that do not know pass nothing
 * and the join stays absent, never reconstructed.
 */
export interface ConnectorJobRunContext {
  conversationId?: string;
  runId?: string;
}

export async function enqueueConnectorJob(
  identity: JobOwner,
  app: string,
  args: Record<string, unknown>,
  context?: ConnectorJobRunContext,
) {
  const service = connectorJobsEnabled(identity) && managedApps();
  if (!service) throw new Error("Background connector reads are unavailable.");
  const grant = await service.authorizedRead(identity, app);
  return enqueue(identity, app, grant.operation, grant.connectionId, args, context);
}

export async function enqueueExternalMcpJob(
  identity: JobOwner,
  connectionId: string,
  tool: string,
  args: unknown,
  context?: ConnectorJobRunContext,
) {
  if (
    !connectorJobsEnabled(identity) ||
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    Buffer.byteLength(JSON.stringify(args)) > 12000
  )
    throw new ConnectorAuthorizationRequired("Background MCP read is unavailable.");
  const { backgroundMcpGrant, externalMcpJobApp } = await import("@/lib/mcp-hub/jobs");
  const grant = backgroundMcpGrant(identity, connectionId, tool);
  return enqueue(
    identity,
    externalMcpJobApp,
    JSON.stringify([grant.tool, grant.digest, grant.endpoint]),
    connectionId,
    args,
    context,
  );
}

async function enqueue(
  identity: JobOwner,
  app: string,
  operation: string,
  connectionId: string,
  args: object,
  context?: ConnectorJobRunContext,
) {
  const { data: id, error } = await connectorDataClient().rpc("orba_enqueue_connector_job", {
    p_owner: connectorOwner(identity),
    p_user: identity.userId,
    p_app: app,
    p_operation: operation,
    p_connection: connectionId,
    p_arguments: args,
  });
  if (error || !id)
    throw new Error("Could not queue the read. Check your connection and job limit.");
  if (context && typeof id === "string") {
    // Best-effort annotation: the job exists whether or not its
    // run-join key could be journaled.
    try {
      const { recordConnectorJobRunLink } = await import("@/lib/connector-run-links");
      recordConnectorJobRunLink({
        jobId: id,
        tenantId: identity.tenantId,
        userId: identity.userId,
        conversationId: context.conversationId,
        runId: context.runId,
      });
    } catch {
      /* the join key is annotation, never a reason to fail the job */
    }
  }
  return { id, status: "queued" };
}

export async function connectorJobStatus(identity: JobOwner, id: unknown) {
  if (!connectorJobsEnabled(identity) || typeof id !== "string" || !uuid.test(id))
    throw new Error("Background job is unavailable.");
  const { data, error } = await connectorDataClient()
    .from("orba_connector_jobs")
    .select("id, app, status, result, created_at, completed_at")
    .eq("owner_key", connectorOwner(identity))
    .eq("user_id", identity.userId)
    .eq("id", id)
    .maybeSingle();
  if (error || !data) throw new Error("Background job is unavailable.");
  return data;
}

async function dispatch(job: Job) {
  const identity = { tenantId: job.user_id, userId: job.user_id };
  if (connectorOwner(identity) !== job.owner_key)
    throw new ConnectorAuthorizationRequired("Invalid job owner.");
  const stageUser = process.env.ORBA_PRIVATE_STAGE_USER_ID;
  if (stageUser !== undefined) {
    // The operator verifies the single pilot account before granting this short
    // staging window. The stage does not hold a live Supabase service-role key.
    const expires = Date.parse(process.env.ORBA_STAGE_PRO_ACCESS_UNTIL ?? "");
    if (identity.userId !== stageUser || !(expires > Date.now()))
      throw new ConnectorAuthorizationRequired("The private pilot grant is unavailable.");
  } else {
    const admin = supabaseAdminClient();
    const { data, error } = await admin.auth.admin.getUserById(job.user_id);
    if (error && error.status !== 404) throw error;
    const user = data?.user;
    if (
      !user ||
      !emailIsVerified(user) ||
      (user.banned_until && Date.parse(user.banned_until) > Date.now())
    )
      throw new ConnectorAuthorizationRequired("The account is unavailable.");
    const account = await loadAccount(admin, user);
    if (
      !connectorJobsEnabled({ ...identity, source: "supabase", entitlements: account.entitlements })
    )
      throw new ConnectorAuthorizationRequired("The account can no longer run connector jobs.");
  }
  if (job.app === "__orba_external_mcp") {
    const { backgroundMcpAgent, backgroundMcpGrant } = await import("@/lib/mcp-hub/jobs");
    const { getWebHubRuntime } = await import("@/lib/mcp-hub/runtime");
    const [tool, digest, endpoint] = JSON.parse(job.operation);
    const grant = backgroundMcpGrant(identity, job.connection_id, tool);
    if (grant.digest !== digest || grant.endpoint !== endpoint)
      throw new ConnectorAuthorizationRequired("The external MCP grant changed.");
    try {
      const { executionId, result } = await getWebHubRuntime().hub.invoke(
        { ...identity, agentId: backgroundMcpAgent, agentRunId: job.id },
        grant.connectionId,
        grant.tool,
        job.arguments,
        grant.digest,
        job.id,
      );
      if (result.isError) throw new Error("The external MCP tool rejected the read.");
      return { executionId, result };
    } catch (error) {
      if (error instanceof HubError && /DENIED|DISABLED|NOT_APPROVED|CHANGED/.test(error.code))
        throw new ConnectorAuthorizationRequired("The external MCP grant changed.");
      throw error;
    }
  }
  const service = managedApps();
  if (!service) throw new Error("Connector provider is unavailable.");
  return service.read(identity, job.app, job.arguments, false, {
    id: job.id,
    connectionId: job.connection_id,
    operation: job.operation,
  });
}

export async function runNextConnectorJob() {
  const db = connectorDataClient();
  const { data, error } = await db.rpc("orba_claim_connector_job");
  if (error) throw new Error("Connector queue could not be claimed.");
  const job = (data as Job[] | null)?.[0];
  if (!job) return;
  let status = "completed";
  let result: string | null = null;
  try {
    result = JSON.stringify((await dispatch(job)) ?? null).slice(0, 32000);
  } catch (failure) {
    status =
      failure instanceof ConnectorAuthorizationRequired ? "authorization_required" : "failed";
  }
  const { error: saveError } = await db
    .from("orba_connector_jobs")
    .update({
      status,
      result,
      arguments: {},
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id)
    .eq("owner_key", job.owner_key)
    .eq("status", "running")
    .eq("claim_id", job.claim_id);
  if (saveError) throw new Error("Connector job result could not be saved.");
}

let workerId: string | undefined;
export function startConnectorJobWorker() {
  if (workerId) return;
  workerId = randomUUID();
  const tick = async () => {
    try {
      await runNextConnectorJob();
    } catch {
      console.warn("Connector job polling failed.");
    } finally {
      setTimeout(tick, 10_000).unref();
    }
  };
  setTimeout(tick, 5_000).unref();
}
