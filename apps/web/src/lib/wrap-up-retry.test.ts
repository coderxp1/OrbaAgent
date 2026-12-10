import { describe, expect, it, vi } from "vitest";
import { isTransientLangdockError, retryWrapUpCall } from "./wrap-up-retry";

// Cycle 117: battery attempt 5 build 3 (Kissa Sora) lost its
// closing summary when the single wrap-up call failed with
// LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503. The wrap-up is
// summary-only, so a transient provider failure is retried with
// bounded backoff; anything else fails exactly as before.

class HubErrorLike extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "HubError";
  }
}

const noSleep = async () => {};

describe("isTransientLangdockError", () => {
  it.each([
    "LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503",
    "LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_502",
    "LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_504",
    "LANGDOCK_AGENT_API_UNAVAILABLE",
    "HTTP_503",
    "TRANSPORT_TIMEOUT",
    "TRANSPORT_FAILED",
  ])("treats %s as transient", (code) => {
    expect(isTransientLangdockError(new HubErrorLike(code))).toBe(true);
  });

  it.each([
    "LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_500",
    "LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_400",
    "LANGDOCK_AGENT_API_UNAUTHORIZED",
    "LANGDOCK_AGENT_EMPTY_RESULT",
    "LANGDOCK_PROFILE_UNMAPPED",
    "INVALID_SPECIALIST_REQUEST",
  ])("treats %s as final", (code) => {
    expect(isTransientLangdockError(new HubErrorLike(code))).toBe(false);
  });

  it("reads the code off a plain error's message and rejects non-errors", () => {
    expect(isTransientLangdockError(new Error("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503"))).toBe(
      true,
    );
    expect(isTransientLangdockError(new Error("some other failure"))).toBe(false);
    expect(isTransientLangdockError("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503")).toBe(false);
    expect(isTransientLangdockError(null)).toBe(false);
    expect(isTransientLangdockError(undefined)).toBe(false);
  });

  it("never treats an abort as transient, even with a transient-looking code", () => {
    const abort = new Error("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503");
    abort.name = "AbortError";
    expect(isTransientLangdockError(abort)).toBe(false);
  });
});

describe("retryWrapUpCall", () => {
  it("returns the first attempt's result without retrying", async () => {
    const attempt = vi.fn(async () => "summary");
    await expect(retryWrapUpCall(attempt, { sleep: noSleep })).resolves.toBe("summary");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("recovers from a 503 on the first attempt (the Kissa Sora shape)", async () => {
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(new HubErrorLike("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503"))
      .mockResolvedValueOnce("the agent's closing summary");
    const onRetry = vi.fn();
    await expect(retryWrapUpCall(attempt, { sleep: noSleep, onRetry })).resolves.toBe(
      "the agent's closing summary",
    );
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[1]).toBe(1);
  });

  it("survives two transient failures inside the default budget", async () => {
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(new HubErrorLike("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503"))
      .mockRejectedValueOnce(new HubErrorLike("TRANSPORT_TIMEOUT"))
      .mockResolvedValueOnce("summary");
    await expect(retryWrapUpCall(attempt, { sleep: noSleep })).resolves.toBe("summary");
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("gives up after the budget on a persistent 503 and propagates the last error", async () => {
    const failure = new HubErrorLike("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503");
    const attempt = vi.fn(async () => {
      throw failure;
    });
    await expect(retryWrapUpCall(attempt, { sleep: noSleep })).rejects.toBe(failure);
    // Initial attempt + two retries, then the caller closes the
    // run exactly as it did before the retry existed.
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("does not retry a non-transient failure", async () => {
    const failure = new HubErrorLike("LANGDOCK_AGENT_API_UNAUTHORIZED");
    const attempt = vi.fn(async () => {
      throw failure;
    });
    await expect(retryWrapUpCall(attempt, { sleep: noSleep })).rejects.toBe(failure);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("does not retry once the run has been aborted", async () => {
    const controller = new AbortController();
    const failure = new HubErrorLike("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503");
    const attempt = vi.fn(async () => {
      controller.abort();
      throw failure;
    });
    await expect(
      retryWrapUpCall(attempt, { sleep: noSleep, signal: controller.signal }),
    ).rejects.toBe(failure);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("sleeps the configured backoff between attempts", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(new HubErrorLike("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503"))
      .mockRejectedValueOnce(new HubErrorLike("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503"))
      .mockResolvedValueOnce("summary");
    await expect(retryWrapUpCall(attempt, { sleep, delaysMs: [10, 20] })).resolves.toBe("summary");
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([10, 20]);
  });
});
