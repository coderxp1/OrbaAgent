import { clientKey, rateLimited } from "@/lib/auth/flows";
import { digest, validCode } from "@/lib/auth/desktop-handoff";
import { getDeviceStore, DeviceRegistrationConflict } from "@/lib/auth/device-store";
import { DEVICE_SCOPES } from "@/lib/auth/device-token";
import { validDeviceId, validDevicePublicKey, validExtensionId } from "@/lib/auth/device-pop";
import { grantExtensionSession } from "@/lib/auth/extension-handoff";
import { publicOrigin } from "@/lib/supabase/env";
import { allowsPrivateStageAccount, emailIsVerified } from "@/lib/supabase/identity";
import { nextCookieJar, supabaseServerClient } from "@/lib/supabase/server";

/**
 * Extension pairing completion (EXTENSION-AUTH-DECISION M3/M4, R1).
 *
 * The extension counterpart of /api/auth/desktop/finish, reached only
 * via `/auth/callback?next=/api/auth/extension/finish?...` after
 * Supabase OAuth: the callback binds this exact finish URL — client
 * type, deviceId, device public key and extension ID included — into
 * the HttpOnly `orba_extension_oauth` cookie (a cookie name and path
 * distinct from desktop's, so neither client's binding can satisfy
 * the other's finish, T9). On success the browser session is
 * encrypted into a one-time EXTENSION grant, a pending device
 * registry row is created (R1.6), and the browser is redirected to
 * the dedicated callback page with the one-time code in the URL
 * FRAGMENT only (M4) — never the query string, so the code reaches
 * no server log, proxy or Referer header.
 */

const BINDING_COOKIE = "orba_extension_oauth";
const FINISH_PATH = "/api/auth/extension/finish";

function shortParam(value: string | null, max: number): string | null {
  if (!value) return null;
  const trimmed = value.trim().slice(0, max);
  return trimmed || null;
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const challenge = params.get("challenge");
  const deviceId = params.get("device_id");
  const deviceKey = params.get("device_key");
  const extensionId = params.get("extension_id");
  if (
    params.get("client_type") !== "extension" ||
    !validCode(challenge) ||
    !validDeviceId(deviceId) ||
    !validDevicePublicKey(deviceKey) ||
    !validExtensionId(extensionId)
  )
    return new Response("Invalid extension request", { status: 400 });
  if (rateLimited(`ext-finish:ip:${clientKey(request)}`, 60, 10 * 60_000))
    return new Response("Too many attempts", { status: 429 });
  try {
    const jar = await nextCookieJar();
    const binding = jar.getAll().find((cookie) => cookie.name === BINDING_COOKIE);
    if (binding?.value !== digest(`${FINISH_PATH}?${params.toString()}`))
      return new Response("Start pairing from the Orba extension.", { status: 401 });
    jar.setAll?.([
      { name: BINDING_COOKIE, value: "", options: { path: FINISH_PATH, maxAge: 0 } },
    ]);
    const client = supabaseServerClient(jar);
    const user = await client?.auth.getUser();
    if (!user?.data.user || !emailIsVerified(user.data.user))
      return new Response("Sign in again from the Orba extension.", { status: 401 });
    if (!allowsPrivateStageAccount(user.data.user.id))
      return new Response("Sign in again from the Orba extension.", { status: 401 });
    const session = (await client?.auth.getSession())?.data.session;
    if (!session || session.user.id !== user.data.user.id)
      return new Response("Missing session", { status: 401 });

    const store = getDeviceStore();
    const now = Date.now();
    try {
      store.createPendingDevice({
        deviceId,
        tenantId: user.data.user.id,
        userId: user.data.user.id,
        publicKey: deviceKey,
        label: shortParam(params.get("label"), 80),
        browser: shortParam(params.get("browser"), 40),
        extensionVersion: shortParam(params.get("version"), 20),
        scopes: [...DEVICE_SCOPES],
        now,
      });
    } catch (error) {
      if (error instanceof DeviceRegistrationConflict)
        return new Response("This device cannot be paired to this account.", { status: 409 });
      throw error;
    }

    const code = await grantExtensionSession(
      challenge,
      { access_token: session.access_token, refresh_token: session.refresh_token },
      { deviceId, devicePublicKey: deviceKey, extensionId, userId: user.data.user.id },
    );
    store.recordAudit(
      {
        tenantId: user.data.user.id,
        userId: user.data.user.id,
        deviceId,
        clientType: "extension",
        route: FINISH_PATH,
        action: "auth.extension.finish",
        outcome: "grant-created",
      },
      now,
    );
    // Same refresh-token hygiene as desktop finish (R1.3): the fresh
    // OAuth session now lives only inside the encrypted grant, so the
    // browser's sb-* cookies are cleared rather than leaving a second
    // refresh-token holder behind.
    jar.setAll?.(
      jar
        .getAll()
        .filter(({ name }) => /^sb-.*-auth-token(?:\.\d+)?$/.test(name))
        .map(({ name }) => ({
          name,
          value: "",
          options: { path: "/", maxAge: 0, httpOnly: true, sameSite: "lax" as const },
        })),
    );
    const fragment = new URLSearchParams({ code, target: extensionId }).toString();
    return new Response(null, {
      status: 303,
      headers: {
        Location: `${publicOrigin()}/auth/extension-callback#${fragment}`,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch {
    return new Response("Extension handoff is unavailable.", { status: 503 });
  }
}
