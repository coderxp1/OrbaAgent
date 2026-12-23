import { describe, expect, it } from "vitest";
import { githubConnectedFromConnectionsResponse } from "./connectionState";

describe("githubConnectedFromConnectionsResponse", () => {
  it("is true when GitHub is listed as connected", () => {
    expect(
      githubConnectedFromConnectionsResponse({
        integrations: [
          { name: "slack", connected: false },
          { name: "github", connected: true },
        ],
      }),
    ).toBe(true);
  });

  it("is false after a disconnect (GitHub listed, connected false)", () => {
    expect(
      githubConnectedFromConnectionsResponse({
        integrations: [{ name: "github", connected: false }],
      }),
    ).toBe(false);
  });

  it("is false when GitHub is absent from the list (disconnected and removed)", () => {
    expect(
      githubConnectedFromConnectionsResponse({
        integrations: [{ name: "slack", connected: true }],
      }),
    ).toBe(false);
  });

  it("is false for malformed responses instead of throwing", () => {
    expect(githubConnectedFromConnectionsResponse(null)).toBe(false);
    expect(githubConnectedFromConnectionsResponse(undefined)).toBe(false);
    expect(githubConnectedFromConnectionsResponse("github")).toBe(false);
    expect(githubConnectedFromConnectionsResponse({})).toBe(false);
    expect(githubConnectedFromConnectionsResponse({ integrations: "github" })).toBe(false);
    expect(
      githubConnectedFromConnectionsResponse({ integrations: [null, { name: "github" }] }),
    ).toBe(false);
  });

  it("requires the literal boolean true, not a truthy stand-in", () => {
    expect(
      githubConnectedFromConnectionsResponse({
        integrations: [{ name: "github", connected: "yes" }],
      }),
    ).toBe(false);
  });
});
