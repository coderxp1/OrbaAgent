import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  HEYGEN_HUB_ENDPOINT,
  LANGDOCK_ENDPOINT,
  createLangdockAgentApiClient,
  createLangdockSpecialist,
  createLangdockSpecialistExecution,
  httpAgentDiscovery,
  readLangdockAgent,
  readLangdockApiKeyFile,
  listLangdockAgents,
  type LangdockSpecialistConfig,
  type HeyGenHubConfig,
  type HubCredential,
  HubError,
  HubOAuth,
  type HubOAuthConfig,
  type HubPrincipal,
  HubStore,
  HubVault,
  McpHub,
  StreamableMcpClient,
  createHeyGenHubClient,
  createPublicHttpsPost,
} from "@orbaagent/agent-runtime";
import { langdockSpecialistAgents } from "./specialist-config";

interface ProvisionedKey {
  tenantId: string;
  reference: string;
  ownerId: string;
  users?: string[];
  keyFile: string;
  header: HubCredential["header"];
  audiences: string[];
}
interface HubConfig {
  version: 1;
  databaseFile: string;
  encryptionKeyFile: string;
  mcpEndpoints: string[];
  oauthEndpoints: string[];
  oauth: HubOAuthConfig[];
  administrators: Array<{ tenantId: string; userId: string }>;
  apiKeys?: ProvisionedKey[];
  heygen?: HeyGenHubConfig;
  langdockSpecialist?: LangdockSpecialistConfig & { keyFile: string; discoveryTransport?: "mcp" | "agent-api" };
}
export interface WebHubRuntime {
  hub: McpHub;
  langdockSpecialist?: ReturnType<typeof createLangdockSpecialist>;
  specialistExecution?: ReturnType<typeof createLangdockSpecialistExecution>;
  benchmarkSpecialist?: {
    owner: LangdockSpecialistConfig["owner"];
    agentId: string;
    plan(runId: string, objective: string, signal: AbortSignal): Promise<{ runId: string; text: string }>;
  };
  oauth: HubOAuth;
  oauthConfigIds: string[];
  principal: (tenantId: string, userId: string) => HubPrincipal;
}
const globalHub = globalThis as typeof globalThis & { orbaMcpHubRuntime?: WebHubRuntime };
/** Secrets are read only from private operator-provisioned regular files, never HTTP bodies. */
function privateFile(path: string): Buffer {
  if (!isAbsolute(path)) throw new HubError("PRIVATE_ABSOLUTE_FILE_REQUIRED");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      stat.uid !== process.getuid?.() ||
      stat.size > 1048576
    )
      throw new HubError("UNSAFE_CONFIGURATION_FILE");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
/** Feature-off by default. Deployment must use one process/worker per dedicated database. */
export function getWebHubRuntime(): WebHubRuntime {
  if (process.env.ORBA_MCP_HUB_ENABLED !== "true") throw new HubError("MCP_HUB_DISABLED");
  if (globalHub.orbaMcpHubRuntime) return globalHub.orbaMcpHubRuntime;
  if (process.env.ORBA_MCP_HUB_SINGLE_PROCESS !== "true" || !process.env.ORBA_MCP_HUB_CONFIG_FILE)
    throw new HubError("MCP_HUB_CONFIGURATION_REQUIRED");
  const config = JSON.parse(
    privateFile(process.env.ORBA_MCP_HUB_CONFIG_FILE).toString("utf8"),
  ) as HubConfig;
  if (
    config.version !== 1 ||
    !Array.isArray(config.mcpEndpoints) ||
    !config.mcpEndpoints.every((v) => typeof v === "string") ||
    !Array.isArray(config.oauthEndpoints) ||
    !Array.isArray(config.oauth) ||
    !Array.isArray(config.administrators)
  )
    throw new HubError("INVALID_HUB_CONFIGURATION");
  const key = privateFile(config.encryptionKeyFile);
  if (key.length !== 32) {
    key.fill(0);
    throw new HubError("INVALID_ENCRYPTION_KEY");
  }
  let store: HubStore;
  try {
    store = new HubStore(config.databaseFile, key);
  } finally {
    key.fill(0);
  }
  try {
    const vault = new HubVault(store);
    for (const item of config.apiKeys || []) {
      if (!item.audiences.length || item.audiences.some((v) => !config.mcpEndpoints.includes(v)))
        throw new HubError("CREDENTIAL_AUDIENCE_NOT_APPROVED");
      const bytes = privateFile(item.keyFile);
      try {
        vault.put(item.tenantId, item.reference, {
          ownerId: item.ownerId,
          users: item.users,
          kind: "api-key",
          header: item.header,
          audiences: item.audiences,
          secret: bytes.toString("utf8").trim(),
        });
      } finally {
        bytes.fill(0);
      }
    }
    const oauth = new HubOAuth(store, vault, config.oauth, [
      ...config.mcpEndpoints,
      ...config.oauthEndpoints,
    ]);
    const customEndpoint = (endpoint: string) => {
      if (
        process.env.ORBA_MCP_HUB_CUSTOM_ENDPOINTS !== "true" ||
        !process.env.ORBA_PRIVATE_STAGE_USER_ID
      )
        return false;
      const host = new URL(endpoint).hostname.toLowerCase().replace(/\.$/, "");
      return host !== "orbaagent.dev" && !host.endsWith(".orbaagent.dev");
    };
    const deniedAddresses = (process.env.ORBA_MCP_HUB_DENIED_IPS ?? "")
      .split(",")
      .map((ip) => ip.trim());
    const post = createPublicHttpsPost(config.mcpEndpoints, 30000, 2000000, deniedAddresses);
    const limit = Number(process.env.ORBA_MCP_HUB_MAX_CALLS_PER_UTC_DAY ?? "20");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
      throw new HubError("INVALID_HUB_USAGE_LIMIT");
    const hub = new McpHub(
      store,
      vault,
      config.mcpEndpoints,
      (c) =>
        c.endpoint === HEYGEN_HUB_ENDPOINT
          ? createHeyGenHubClient(c, config.heygen, process.env.ORBA_HEYGEN_MCP_ENABLED === "true")
          : new StreamableMcpClient(
              c.endpoint,
              config.mcpEndpoints.includes(c.endpoint)
                ? post
                : customEndpoint(c.endpoint)
                  ? createPublicHttpsPost([c.endpoint], 30000, 2000000, deniedAddresses)
                  : async () => {
                      throw new HubError("ENDPOINT_NOT_APPROVED");
                    },
              async () =>
                c.credentialRef ? oauth.headers(c.tenantId, c.credentialRef, c.endpoint) : {},
            ),
      limit,
      customEndpoint,
    );
    const specialistConfig = config.langdockSpecialist;
    let benchmarkSpecialist: WebHubRuntime["benchmarkSpecialist"];
    const langdockSpecialist = (() => {
      if (!specialistConfig || process.env.ORBA_LANGDOCK_SPECIALIST_ENABLED !== "true") return undefined;
      const transport = specialistConfig.discoveryTransport ?? "mcp";
      if (transport !== "mcp" && (transport !== "agent-api" || specialistConfig.mode !== "discovery"))
        throw new HubError("INVALID_LANGDOCK_DISCOVERY_TRANSPORT");
      function authorization(keyFile: string) {
        const secret = privateFile(keyFile);
        try {
          const credential = secret.toString("utf8").trim();
          if (!/^[!-~]{1,4096}$/.test(credential)) throw new HubError("INVALID_LANGDOCK_SPECIALIST_KEY");
          return "Bearer " + credential;
        } finally { secret.fill(0); }
      }
      const specialist = createLangdockSpecialist(specialistConfig,store,() => {
        const credential = authorization(specialistConfig.keyFile);
        return new StreamableMcpClient(
          LANGDOCK_ENDPOINT,
          createPublicHttpsPost([LANGDOCK_ENDPOINT],30000,256000,deniedAddresses),
          async () => ({ Authorization:credential }),
        );
      },transport === "agent-api" ? httpAgentDiscovery(agentId =>
        readLangdockAgent(agentId,authorization(specialistConfig.keyFile))) : undefined,
        () => listLangdockAgents(authorization(specialistConfig.keyFile)));
      const agentId = specialistConfig.agentId;
      const owner = Object.freeze({ ...specialistConfig.owner });
      if (process.env.ORBA_SPECIALIST_BENCHMARK_ENABLED === "true" &&
          specialistConfig.mode === "invoke" && agentId) {
        benchmarkSpecialist = {
          owner, agentId,
          async plan(runId, objective, signal) {
            signal.throwIfAborted();
            const record = await readLangdockAgent(
              agentId, authorization(specialistConfig.keyFile),
            ) as { agent?: Record<string, unknown> };
            const agent = record.agent;
            // Initial qualification is advisory. Require positive evidence of
            // empty direct and indirect grants before an unattended call.
            const grantFields = ["actions", "skillIds", "subAgents", "workflowIds", "knowledgeFolderIds", "attachments"];
            if (!agent || agent.id !== agentId || agent.disabled !== false ||
                !grantFields.every((field) => Array.isArray(agent[field]) && agent[field].length === 0) ||
                agent.webSearchEnabled !== false || agent.imageGenerationEnabled !== false ||
                agent.canvasEnabled !== false)
              throw new HubError("LANGDOCK_BENCHMARK_PROFILE_UNQUALIFIED");
            signal.throwIfAborted();
            const result = await specialist.invoke({ ...owner, administrator: false }, {
              traceId: runId,
              brief: "Provide a creative and engineering proposal only. Orba owns all file writes, builds, tests, imagery and publication.\n\n" + objective,
            });
            signal.throwIfAborted();
            return result;
          },
        };
      }
      return specialist;
    })();
    // Specialist execution (agent API, structured deliveries) is a separate
    // opt-in beside the MCP specialist above. It is built from the same
    // specialist configuration (same owner pin, same budget fields) and the
    // same hub store, so both transports share one spending ledger. The
    // agent-API key comes only from the ORBA_LANGDOCK_API_KEY_FILE file,
    // read per call by the client authorization callback.
    const specialistExecution = (() => {
      if (!specialistConfig || process.env.ORBA_LANGDOCK_SPECIALIST_EXECUTION !== "on") return undefined;
      const client = createLangdockAgentApiClient({
        authorization: async () => "Bearer " + (await readLangdockApiKeyFile()),
      });
      return createLangdockSpecialistExecution({
        owner: specialistConfig.owner,
        agents: Object.fromEntries(
          Object.entries(langdockSpecialistAgents()).map(([role, agent]) => [role, agent.agentId])),
        dailyTaskLimit: specialistConfig.dailyTaskLimit,
        monthlyBudgetEuroCents: specialistConfig.monthlyBudgetEuroCents,
        reservationEuroCents: specialistConfig.reservationEuroCents,
      }, store, client);
    })();
    hub.recoverInterrupted();
    const value: WebHubRuntime = {
      hub,
      langdockSpecialist,
      specialistExecution,
      benchmarkSpecialist,
      oauth,
      oauthConfigIds: config.oauth.map((c) => c.id),
      principal: (tenantId, userId) => ({
        tenantId,
        userId,
        administrator: config.administrators.some(
          (a) => a.tenantId === tenantId && a.userId === userId,
        ),
      }),
    };
    globalHub.orbaMcpHubRuntime = value;
    return value;
  } catch (error) {
    store.close();
    throw error;
  }
}
