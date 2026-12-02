import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { supabaseAdminClient } from "@/lib/supabase/server";

export const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
export const validCode = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

function key() {
  const secret = process.env.ORBA_SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error("Desktop handoff is not configured");
  return createHash("sha256").update("orba-desktop-handoff-v1:").update(secret).digest();
}

export async function grantDesktopSession(
  challenge: string,
  session: { access_token: string; refresh_token: string },
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(session)), cipher.final()]);
  const code = randomBytes(32).toString("base64url");
  const admin = supabaseAdminClient();
  const expired = await admin
    .from("orba_desktop_grants")
    .delete()
    .lt("expires_at", new Date().toISOString());
  if (expired.error) throw expired.error;
  const { error } = await admin.from("orba_desktop_grants").insert({
    code_hash: digest(code),
    challenge,
    session_ciphertext: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url"),
  });
  if (error) throw error;
  return code;
}

export async function redeemDesktopSession(code: string, verifier: string) {
  const { data, error } = await supabaseAdminClient()
    .from("orba_desktop_grants")
    .delete()
    .eq("code_hash", digest(code))
    .eq("challenge", digest(verifier))
    .gt("expires_at", new Date().toISOString())
    .select("session_ciphertext")
    .maybeSingle();
  if (error || !data) return null;
  const packed = Buffer.from(data.session_ciphertext, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key(), packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString("utf8"),
  ) as {
    access_token: string;
    refresh_token: string;
  };
}
