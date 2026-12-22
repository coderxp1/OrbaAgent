import { rateLimited } from "@/lib/auth/flows";
import { digest, validCode } from "@/lib/auth/desktop-handoff";
import { getDeviceStore } from "@/lib/auth/device-store";
import {
  POP_TIMESTAMP_WINDOW_MS,
  popCanonicalString,
  validDeviceId,
  verifyDevicePopSignature,
} from "@/lib/auth/device-pop";
import {
  DEVICE_SCOPES,
  deviceTokenSecret,
  mintDeviceToken,
} from "@/lib/auth/device-token";
import {
  burnExtensionGrant,
  peekExtensionGrantByChallenge,
  peekExtensionGrantByCode,
  takeExtensionGrantByChallenge,
  takeExtensionGrantByCode,
} from "@/lib/auth/extension-handoff";
import { allowsPrivateStageAccount, emailIsVerified } from "@/lib/supabase/identity";
import { supabaseForRequest } from "@/lib/supabase/server";

/**
 * Redeem a one-time extension pairing grant (EXTENSION-AUTH-DECISION
 * M1, R1.3–R1.5, R5.2).
 *
 * Two entry shapes converge on the same atomic take:
 *   { code, verifier, ... }      — the externally-connectable hand-off
 *   { challenge, verifier, ... } — the polling fallback (R1.5)
 *
 * Both must carry a device-key proof-of-possession (R1.4): a
 * signature over the canonical request string, verified against the
 * public key bound in the grant BEFORE the grant is taken — a failed
 * proof does not consume the grant, so a leaked code + verifier are
 * insufficient from a different machine. The validated Supabase
 * session is checked server-side exactly like desktop redeem and is
 * NEVER returned: success mints the M1 device token and returns only
 * that. There is deliberately no origin check here (the desktop
 * route's is for its loopback browser caller): the caller is an
 * extension service worker whose origin is chrome-extension://, and
 * the grant + verifier + device signature are the authentication.
 */

const REDEEM_PATH = "/api/auth/extension/redeem";
const CODE_ATTEMPT_LIMIT = 10;
const POLL_ATTEMPT_LIMIT = 30;

interface RedeemBody {
  code?: unknown;
  challenge?: unknown;
  verifier?: unknown;
  deviceId?: unknown;
  popTimestamp?: unknown;
  popNonce?: unknown;
  popSignature?: unknown;
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as RedeemBody | null;
    if (!body || typeof body !== "object") return new Response(null, { status: 400 });
    const verifier = body.verifier;
    if (!validCode(verifier)) return new Response(null, { status: 400 });
    const deviceId = body.deviceId;
    if (!validDeviceId(deviceId)) return new Response(null, { status: 400 });
    const codeMode = typeof body.code === "string";
    const challenge = codeMode ? digest(verifier) : body.challenge;
    if (!codeMode && !validCode(body.challenge)) return new Response(null, { status: 400 });
    if (codeMode && !validCode(body.code)) return new Response(null, { status: 400 });

    // R5.2 attempt caps, enforced before any grant lookup. Burning on
    // the code path costs the user one re-pair click; the polling cap
    // only rejects, inside the grant's own 90 s TTL.
    if (codeMode) {
      if (rateLimited(`ext-redeem-code:${challenge}`, CODE_ATTEMPT_LIMIT, 10 * 60_000)) {
        await burnExtensionGrant(challenge as string).catch(() => {});
        return new Response(null, { status: 429 });
      }
    } else if (rateLimited(`ext-redeem-poll:${challenge}`, POLL_ATTEMPT_LIMIT, 90_000)) {
      return new Response(null, { status: 429 });
    }

    let secret: string;
    try {
      secret = deviceTokenSecret();
    } catch {
      return new Response(null, { status: 503 });
    }
    if (!secret || secret.length < 32) return new Response(null, { status: 503 });

    const peeked = codeMode
      ? await peekExtensionGrantByCode(body.code as string, verifier)
      : await peekExtensionGrantByChallenge(challenge as string);
    // Polling callers must still prove verifier knowledge: the
    // challenge they present must be the digest of their verifier.
    if (!peeked || peeked.challenge !== digest(verifier)) return new Response(null, { status: 401 });
    if (peeked.deviceId !== deviceId) return new Response(null, { status: 401 });

    // R1.4: device proof-of-possession before the take.
    const store = getDeviceStore();
    const now = Date.now();
    const popFailure = verifyRedeemPop(request, body, peeked.devicePublicKey ?? "", now);
    if (popFailure) {
      const device = store.getDevice(deviceId);
      if (device) {
        store.recordAudit(
          {
            tenantId: device.tenantId,
            userId: device.userId,
            deviceId,
            clientType: "extension",
            route: REDEEM_PATH,
            action: "auth.extension.redeem",
            popOutcome: popFailure,
            outcome: "pop-rejected",
          },
          now,
        );
        store.recordSignal(deviceId, "pop-failure", now);
      }
      return new Response(null, { status: 403 });
    }
    if (!store.consumePopNonce(deviceId, String(body.popNonce), now))
      return new Response(null, { status: 403 });

    const taken = codeMode
      ? await takeExtensionGrantByCode(body.code as string, verifier)
      : await takeExtensionGrantByChallenge(challenge as string);
    if (!taken) return new Response(null, { status: 401 });

    // R1.3: the desktop redeem checks, unchanged — the session
    // decrypts, validates against the Auth server, belongs to a
    // verified, stage-admitted account, and is the grant's own user.
    const client = await supabaseForRequest();
    if (!client) return new Response(null, { status: 503 });
    const { data, error } = await client.auth.setSession(taken.session);
    if (
      error ||
      !data.user ||
      !emailIsVerified(data.user) ||
      !allowsPrivateStageAccount(data.user.id) ||
      (taken.record.userId && data.user.id !== taken.record.userId)
    ) {
      await client.auth.signOut({ scope: "local" });
      return new Response(null, { status: 401 });
    }

    // Activate the registry row finish created; the key and account
    // must be the grant's own binding (R1.6 — no silent rebind).
    let device = store.getDevice(deviceId);
    if (device) {
      if (device.publicKey !== taken.record.devicePublicKey || device.userId !== data.user.id)
        return new Response(null, { status: 401 });
      if (device.state === "revoked" || device.state === "expired")
        return new Response(null, { status: 401 });
      store.activateDevice(deviceId, now);
    } else {
      store.createPendingDevice({
        deviceId,
        tenantId: data.user.id,
        userId: data.user.id,
        publicKey: taken.record.devicePublicKey ?? "",
        scopes: [...DEVICE_SCOPES],
        now,
      });
      store.activateDevice(deviceId, now);
    }
    device = store.getDevice(deviceId);

    const minted = mintDeviceToken(secret, {
      tenantId: data.user.id,
      userId: data.user.id,
      deviceId,
      scopes: [...DEVICE_SCOPES],
    });
    if (!minted) return new Response(null, { status: 503 });
    store.recordAudit(
      {
        tenantId: data.user.id,
        userId: data.user.id,
        deviceId,
        clientType: "extension",
        tokenId: minted.claims.tokenId,
        route: REDEEM_PATH,
        action: "auth.extension.redeem",
        popOutcome: "verified",
        outcome: "ok",
      },
      now,
    );
    return Response.json(
      {
        deviceToken: minted.token,
        tokenType: "Bearer",
        expiresAt: new Date(minted.claims.expiresAt * 1000).toISOString(),
        deviceId,
        scopes: minted.claims.scopes,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return new Response(null, { status: 503 });
  }
}

function verifyRedeemPop(
  request: Request,
  body: RedeemBody,
  publicKey: string,
  now: number,
): string | null {
  const timestamp = body.popTimestamp;
  const nonce = body.popNonce;
  const signature = body.popSignature;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return "missing-timestamp";
  if (typeof nonce !== "string" || nonce.length < 8 || nonce.length > 128) return "missing-nonce";
  if (typeof signature !== "string" || !signature) return "missing-signature";
  if (Math.abs(now - timestamp) > POP_TIMESTAMP_WINDOW_MS) return "stale-timestamp";
  const canonical = popCanonicalString({
    method: request.method,
    path: REDEEM_PATH,
    body: body as Record<string, unknown>,
    timestamp,
    nonce,
  });
  return verifyDevicePopSignature(publicKey, canonical, signature) ? null : "bad-signature";
}
