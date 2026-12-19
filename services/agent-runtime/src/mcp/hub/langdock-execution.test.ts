import { expect, it, vi } from "vitest";
import { HubError } from "./http.js";
import type { HubStore } from "./store.js";
import { createLangdockSpecialist } from "./langdock.js";
import { createLangdockSpecialistExecution } from "./langdock-execution.js";
import type { LangdockAgentApiClient } from "./langdock-agent-api.js";

function fakeStore() {
  const rows = new Map<string, unknown>();
  const store: Pick<HubStore, "get" | "put" | "transaction"> = {
    get<T>(namespace: string, id: string) { return rows.get(namespace + "/" + id) as T | undefined; },
    put(namespace, id, value) { rows.set(namespace + "/" + id, value); },
    transaction(operation) { return operation(); },
  };
  return { rows, store };
}

const owner = { tenantId: "tenant", userId: "owner" };
const limits = { dailyTaskLimit: 5, monthlyBudgetEuroCents: 100, reservationEuroCents: 25 };
const delivery = {
  summary: "Built it",
  files: [{ path: "index.html", content: "<!doctype html>\n<html></html>" }],
  assets: [],
  notes: "",
};

function execution(
  store: Pick<HubStore, "get" | "put" | "transaction">,
  client: LangdockAgentApiClient,
  budget = limits,
) {
  return createLangdockSpecialistExecution(
    { owner, agents: { elite: "agent-elite", visual: "agent-visual" }, ...budget }, store, client);
}

it("delivers a validated structured result and settles the shared audit as completed", async () => {
  const { rows, store } = fakeStore();
  const client: LangdockAgentApiClient = {
    run: vi.fn(async () => delivery),
    runText: vi.fn(async () => { throw new Error("runText is not exercised by this test"); }),
  };
  const service = execution(store, client);
  await expect(service.deliver({ ...owner, tenantId: "other" }, { role: "elite", traceId: "t1", task: "Build" }))
    .rejects.toThrow("ACCESS_DENIED");
  await expect(service.deliver(owner, { role: "unknown", traceId: "t1", task: "Build" }))
    .rejects.toThrow("ROLE_UNCONFIGURED");
  const result = await service.deliver(owner, { role: "elite", traceId: "t1", task: "Build the site" });
  expect(result.agentId).toBe("agent-elite");
  expect(result.delivery.summary).toBe("Built it");
  const call = (client.run as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { brief: string; maxSteps: number };
  expect(call.brief).toContain("Build the site");
  expect(call.brief).toContain("exactly one JSON object");
  expect(call.maxSteps).toBe(12);
  const audit = [...rows.entries()].find(([key]) => key.startsWith("langdock-specialist-audit/"))?.[1];
  expect(audit).toMatchObject({ traceId: "t1", status: "completed", transport: "agent-api", agentId: "agent-elite" });
  expect(service.usage(owner)).toMatchObject({ dailyAttempts: 1, monthlyReservedEuroCents: 25 });
});

it("transmits exactly once per traceId and records an ambiguous failure as unverified", async () => {
  const { rows, store } = fakeStore();
  const client: LangdockAgentApiClient = {
    run: vi.fn(async () => { throw new HubError("LANGDOCK_AGENT_API_UNAVAILABLE"); }),
    runText: vi.fn(async () => { throw new Error("runText is not exercised by this test"); }),
  };
  const service = execution(store, client);
  await expect(service.deliver(owner, { role: "elite", traceId: "boom", task: "Build" }))
    .rejects.toThrow("LANGDOCK_AGENT_API_UNAVAILABLE");
  expect(client.run).toHaveBeenCalledTimes(1);
  const audit = [...rows.entries()].find(([key]) => key.startsWith("langdock-specialist-audit/"))?.[1];
  expect(audit).toMatchObject({ traceId: "boom", status: "unverified", code: "LANGDOCK_AGENT_API_UNAVAILABLE" });
  // The durable submission marker blocks any resubmission of the same trace.
  await expect(service.deliver(owner, { role: "elite", traceId: "boom", task: "Build" }))
    .rejects.toThrow("ALREADY_DISPATCHED");
  expect(client.run).toHaveBeenCalledTimes(1);
});

it("settles a contract-violating result as unverified instead of returning it", async () => {
  const { rows, store } = fakeStore();
  const client: LangdockAgentApiClient = {
    run: vi.fn(async () => ({ ...delivery, files: [{ path: "../escape.txt", content: "x" }] })),
    runText: vi.fn(async () => { throw new Error("runText is not exercised by this test"); }),
  };
  const service = execution(store, client);
  await expect(service.deliver(owner, { role: "elite", traceId: "bad", task: "Build" }))
    .rejects.toThrow("LANGDOCK_DELIVERY_INVALID_PATH");
  const audit = [...rows.entries()].find(([key]) => key.startsWith("langdock-specialist-audit/"))?.[1];
  expect(audit).toMatchObject({ status: "unverified", code: "LANGDOCK_DELIVERY_INVALID_PATH" });
});

it("shares one budget ledger with the MCP ask_agent specialist", async () => {
  const { store } = fakeStore();
  const mcpClient = {
    connect: vi.fn(async () => {}),
    listTools: vi.fn(async () => []),
    callTool: vi.fn(async () => ({ content: [{ type: "text", text: "A bounded design brief" }] })),
    disconnect: vi.fn(async () => {}),
  };
  const mcp = createLangdockSpecialist(
    { owner, agentId: "fixed-agent", mode: "invoke", dailyTaskLimit: 5, monthlyBudgetEuroCents: 25, reservationEuroCents: 25 },
    store, () => mcpClient);
  await mcp.invoke(owner, { traceId: "mcp-one", brief: "A webpage" });
  // The monthly budget is now fully reserved by the MCP dispatch; the
  // agent-API path (configured from the same limits, as in production) must
  // refuse before transmitting anything.
  const apiClient: LangdockAgentApiClient = {
    run: vi.fn(async () => delivery),
    runText: vi.fn(async () => { throw new Error("runText is not exercised by this test"); }),
  };
  const service = execution(store, apiClient, { dailyTaskLimit: 5, monthlyBudgetEuroCents: 25, reservationEuroCents: 25 });
  await expect(service.deliver(owner, { role: "elite", traceId: "api-one", task: "Build" }))
    .rejects.toThrow("BUDGET_LIMIT");
  expect(apiClient.run).not.toHaveBeenCalled();
});
