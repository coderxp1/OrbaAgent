import { connectorDataClient } from "@/lib/supabase/server";

function dailyLimit() {
  const configured = Number(process.env.ORBA_COMPOSIO_MAX_CALLS_PER_UTC_DAY);
  return Number.isSafeInteger(configured) && configured >= 1 && configured <= 10_000
    ? configured
    : null;
}

export async function reserveConnectorCall(
  owner: string,
  toolkit: string,
  operation: string,
  jobId?: string,
) {
  const limit = dailyLimit();
  if (!limit) throw new Error("Connector execution budget is unavailable.");
  const db = connectorDataClient();
  const { data: id, error } = await db.rpc(
    jobId ? "orba_reserve_connector_job_call" : "orba_reserve_connector_call",
    {
      p_owner: owner,
      p_toolkit: toolkit,
      p_operation: operation,
      p_daily_limit: limit,
      ...(jobId ? { p_job: jobId } : {}),
    },
  );
  if (error) throw new Error("Could not reserve connector usage.");
  if (!id) throw new Error("Daily connector allowance reached.");
  return async (outcome: "succeeded" | "failed") => {
    const { error: saveError } = await db
      .from("orba_connector_execution")
      .update({ outcome })
      .eq("id", id)
      .eq("owner_key", owner);
    if (saveError) console.warn("Could not save connector execution outcome");
  };
}

export async function connectorUsage(owner: string) {
  const limit = dailyLimit();
  if (!limit) return null;
  const { data, error } = await connectorDataClient()
    .from("orba_connector_daily_usage")
    .select("attempts")
    .eq("owner_key", owner)
    .eq("usage_day", new Date().toISOString().slice(0, 10))
    .maybeSingle();
  if (error) throw error;
  return { attempts: data?.attempts ?? 0, limit };
}
