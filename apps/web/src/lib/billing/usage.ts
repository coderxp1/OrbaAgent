import { supabaseAdminClient } from "@/lib/supabase/server";

type Usage = {
  runs: number;
  images: number;
  runLimit: number;
  imageLimit: number;
  resetsAt: string;
};

type UsageResult = { allowed: boolean } & Partial<Usage>;

export async function accountUsage(userId: string, operation?: "run" | "image") {
  const { data, error } = await supabaseAdminClient().rpc("orba_meter_usage", {
    p_user_id: userId,
    p_operation: operation ?? null,
  });
  if (error || !data || typeof data.allowed !== "boolean") {
    throw error ?? new Error("Usage is unavailable");
  }
  return data as UsageResult;
}
