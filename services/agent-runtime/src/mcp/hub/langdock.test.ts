import { expect, it, vi } from "vitest";
import { createLangdockSpecialist } from "./langdock.js";
import { httpAgentDiscovery } from "./langdock-discovery.js";
import type { HubStore } from "./store.js";

it("isolates discovery and reserves budget before dispatching only the fixed agent", async () => {
  const rows = new Map<string,unknown>();
  const store: Pick<HubStore, "get" | "put" | "transaction"> = {
    get<T>(namespace: string, id: string) { return rows.get(namespace + "/" + id) as T | undefined; },
    put(namespace, id, value) { rows.set(namespace + "/" + id,value); },
    transaction(operation) { return operation(); },
  };
  const owner = {tenantId:"tenant",userId:"owner"};
  const settings = {owner,agentId:"fixed-agent",agentName:"Orba Creative Director",dailyTaskLimit:5,monthlyBudgetEuroCents:25,reservationEuroCents:25};
  const client = {
    connect:vi.fn(async () => {}),
    listTools:vi.fn(async () => [
      {name:"ask_agent",inputSchema:{type:"object"}},
      {name:"find_agent",inputSchema:{type:"object",properties:{name:{type:"string"}}}},
    ]),
    callTool:vi.fn(async (tool: string) => ({content:[{type:"text",text:tool==="find_agent"
      ? JSON.stringify({agentId:settings.agentId}) : "A bounded design brief"}]})),
    disconnect:vi.fn(async () => {}),
  };
  const discovery = createLangdockSpecialist({...settings,mode:"discovery"},store,() => client);
  await expect(discovery.discover({...owner,userId:"other"})).rejects.toThrow("ACCESS_DENIED");
  await expect(discovery.invoke(owner,{traceId:"one",brief:"A webpage"})).rejects.toThrow("INVOCATION_DISABLED");
  expect(client.callTool).not.toHaveBeenCalled();
  await expect(discovery.discover(owner)).resolves.toMatchObject({transportAvailable:true});
  expect(client.callTool).toHaveBeenCalledExactlyOnceWith("find_agent",{name:"Orba Creative Director"});
  client.callTool.mockResolvedValueOnce({content:[{type:"text",text:'{"id":"another-agent"}'}]});
  await expect(discovery.discover(owner)).rejects.toThrow("CONFIGURED_AGENT_UNVERIFIED");
  client.callTool.mockClear();

  const active = createLangdockSpecialist({...settings,mode:"invoke"},store,() => client);
  await expect(active.invoke({...owner,tenantId:"other"},{traceId:"one",brief:"A webpage"})).rejects.toThrow("ACCESS_DENIED");
  const result = await active.invoke(owner,{traceId:"one",brief:"A webpage"});
  expect(client.callTool).toHaveBeenCalledExactlyOnceWith("ask_agent",{agentId:"fixed-agent",prompt:"A webpage"});
  expect(store.get("langdock-specialist-audit",result.runId)).toMatchObject({traceId:"one",status:"completed",reservedEuroCents:25});
  const reopened = createLangdockSpecialist({...settings,mode:"invoke"},store,() => client);
  await expect(reopened.invoke(owner,{traceId:"one",brief:"A webpage"})).rejects.toThrow("ALREADY_DISPATCHED");
  await expect(reopened.invoke(owner,{traceId:"two",brief:"A webpage"})).rejects.toThrow("BUDGET_LIMIT");
  expect(client.callTool).toHaveBeenCalledTimes(1);
  expect(active.usage(owner)).toMatchObject({dailyAttempts:1,monthlyReservedEuroCents:25});
  expect(() => active.usage({...owner,tenantId:"other"})).toThrow("ACCESS_DENIED");
});

it("checks metadata for the requested ID without sending a task to the Agent API", async () => {
  const read = vi.fn(async () => ({agent:{agentId:"fixed-agent",disabled:true}}));
  const provider = httpAgentDiscovery(read);
  await expect(provider.verify({agentId:"fixed-agent",agentName:"Orba Creative Director"})).resolves.toEqual({enabled:false});
  await expect(provider.verify({agentId:"different",agentName:"Orba Creative Director"})).rejects.toThrow("CONFIGURED_AGENT_UNVERIFIED");
  expect(read).toHaveBeenNthCalledWith(1,"fixed-agent");
});

it("discovers multiple agents with no pinned name and keeps pilot choices private", async () => {
  const rows = new Map<string,unknown>();
  const store: Pick<HubStore, "get" | "put" | "transaction"> = {
    get<T>(namespace: string, id: string) { return rows.get(namespace + "/" + id) as T | undefined; },
    put(namespace, id, value) { rows.set(namespace + "/" + id,value); },
    transaction(operation) { return operation(); },
  };
  const owner = {tenantId:"tenant",userId:"owner"};
  const client = {
    connect:vi.fn(async () => {}),
    listTools:vi.fn(async () => ["find_agent","ask_agent"].map(name => ({name,inputSchema:{}}))),
    callTool:vi.fn(),
    disconnect:vi.fn(async () => {}),
  };
  const first = {id:"alpha",name:"First specialist",description:"One",model:null,upstreamEnabled:true};
  const second = {id:"beta",name:"Second specialist",description:"Two",model:null,upstreamEnabled:false};
  const inventory = vi.fn(async () => [first,second]);
  const config = {owner,mode:"discovery" as const,dailyTaskLimit:1,monthlyBudgetEuroCents:0,reservationEuroCents:1};
  const provider = createLangdockSpecialist(config,store,() => client,undefined,inventory);

  await expect(provider.refreshCatalog({...owner,tenantId:"other"})).rejects.toThrow("ACCESS_DENIED");
  expect(inventory).not.toHaveBeenCalled();
  expect((await provider.refreshCatalog(owner)).agents).toEqual([
    {...first,selected:false,enabled:false}, {...second,selected:false,enabled:false},
  ]);
  expect(() => provider.updateCatalog(owner,{id:"unknown",selected:true,enabled:true})).toThrow("SELECTION_DENIED");
  expect(() => provider.updateCatalog(owner,{id:"beta",selected:true,enabled:true})).toThrow("SELECTION_DENIED");
  expect(() => provider.updateCatalog({...owner,userId:"other"},{id:"alpha",selected:true,enabled:true})).toThrow("ACCESS_DENIED");
  provider.updateCatalog(owner,{id:"alpha",selected:true,enabled:true});

  const restarted = createLangdockSpecialist(config,store,() => client,undefined,inventory);
  expect(restarted.catalog(owner).agents[0]).toMatchObject({selected:true,enabled:true});
  expect(restarted.updateCatalog(owner,{id:"alpha",selected:true,enabled:false}).agents[0]).toMatchObject({selected:true,enabled:false});
  await expect(restarted.invoke(owner,{traceId:"one",brief:"Example"})).rejects.toThrow("INVOCATION_DISABLED");
  expect(client.callTool).not.toHaveBeenCalled();
});
