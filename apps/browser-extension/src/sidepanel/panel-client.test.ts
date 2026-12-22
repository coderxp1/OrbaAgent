import { describe, expect, it } from "vitest";
import type { PairingStatusView } from "../background/pairing";
import { presentStatus } from "./panel-client";

/**
 * The panel's presentation model: every worker phase maps to
 * truthful copy and the correct next action. The fail-closed states
 * must never offer a "connected" affordance, and the expired /
 * burned / revoked states must say nothing was authorized or that
 * credentials were wiped — the panel renders exactly this model.
 */

function view(phase: PairingStatusView["phase"], notice: PairingStatusView["notice"] = null) {
  return {
    phase,
    deviceId: "dev-1",
    notice,
    tokenExpiresAt: phase === "paired" ? 1_767_003_600_000 : null,
    scopes: phase === "paired" ? ["device.self"] : [],
    pairedAt: phase === "paired" ? 1_767_000_000_000 : null,
  } satisfies PairingStatusView;
}

describe("presentStatus", () => {
  it("paired offers disconnect and no pairing action", () => {
    const presentation = presentStatus(view("paired"));
    expect(presentation.heading).toBe("Connected");
    expect(presentation.action).toBe("disconnect");
  });

  it("pairing offers no action while the user signs in", () => {
    const presentation = presentStatus(view("pairing"));
    expect(presentation.action).toBeNull();
    expect(presentation.body).toContain("90 seconds");
  });

  it("pairing-expired states that nothing was authorized and offers re-pairing", () => {
    const presentation = presentStatus(view("pairing-expired"));
    expect(presentation.action).toBe("pair");
    expect(presentation.body).toContain("Nothing was authorized");
  });

  it("grant-burned states the safety reason and offers re-pairing", () => {
    const presentation = presentStatus(view("grant-burned"));
    expect(presentation.action).toBe("pair");
    expect(presentation.body).toContain("burned");
    expect(presentation.body).toContain("Nothing was authorized");
  });

  it("revoked states that credentials were wiped and offers re-pairing as a new device", () => {
    const presentation = presentStatus(view("revoked"));
    expect(presentation.action).toBe("pair");
    expect(presentation.body).toContain("revoked");
    expect(presentation.body).toContain("wiped");
  });

  it("unpaired offers pairing; the session-ended notice explains the lost pairing", () => {
    expect(presentStatus(view("unpaired")).action).toBe("pair");
    const ended = presentStatus(view("unpaired", "session-ended"));
    expect(ended.action).toBe("pair");
    expect(ended.body).toContain("browser session closed");
  });
});
