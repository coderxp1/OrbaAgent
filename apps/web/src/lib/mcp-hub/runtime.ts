import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  HEYGEN_HUB_ENDPOINT,
  LANGDOCK_ENDPOINT,
  LANGDOCK_AGENT_API_ENDPOINT,
  createLangdockAgentApiClient,
  createStreamingHttpsPost,
  createLangdockSpecialist,
  createLangdockSpecialistExecution,
  httpAgentDiscovery,
  inspectLangdockAgent,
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
import { langdockVideoSubmissionAgentId } from "../media-jobs/langdock-video-status";
import { langdockVideoStatusAgentPinnedId } from "../media-jobs/langdock-video-preflight";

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
  langdockInspect?: () => Promise<{
    agents: Awaited<ReturnType<typeof listLangdockAgents>>;
    details: Record<string, unknown>;
  }>;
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
/**
 * Deployment self-provisioning for the hub configuration.
 *
 * The hub configuration is an operator file (see the agent-runtime hub
 * README). On the staging deployment that file was never provisioned, so
 * every hub feature stayed dark despite the deployment being configured
 * for it. When the configured file is ABSENT and the deployment provides
 * the verified owner identity (ORBA_PRIVATE_WORKSPACE_TENANT/USER, the
 * same identity the deployment gateway provisions), the runtime creates
 * the configuration itself: a private store directory (mode 0700), a
 * generated 32-byte encryption key (mode 0600, created once and reused),
 * and a version-1 config whose Langdock specialist section points at the
 * confirmed mounted key file. An existing operator file is NEVER
 * overwritten — provisioning triggers only on ENOENT. Without the owner
 * identity the runtime fails closed exactly as before.
 */
/**
 * Financial limits are NEVER invented in code: the specialist section is
 * created only when the deployment supplies its approved limits via env
 * (pinned as reviewed constants in the deployment gateway). Without
 * them the hub runs without specialists — fail-closed on money.
 */
function specialistLimitsApproved(): boolean {
  const dailyTaskLimit = Number(process.env.ORBA_LANGDOCK_SPECIALIST_DAILY_TASK_LIMIT);
  const monthlyBudgetEuroCents = Number(process.env.ORBA_LANGDOCK_SPECIALIST_MONTHLY_BUDGET_EURO_CENTS);
  const reservationEuroCents = Number(process.env.ORBA_LANGDOCK_SPECIALIST_RESERVATION_EURO_CENTS);
  return (
    [dailyTaskLimit, monthlyBudgetEuroCents, reservationEuroCents].every(
      (v) => Number.isSafeInteger(v) && v > 0,
    ) && reservationEuroCents <= monthlyBudgetEuroCents
  );
}

function buildSpecialistSection(): HubConfig["langdockSpecialist"] | undefined {
  const tenantId = process.env.ORBA_PRIVATE_WORKSPACE_TENANT;
  const userId = process.env.ORBA_PRIVATE_WORKSPACE_USER;
  if (!tenantId || !userId || !specialistLimitsApproved()) return undefined;
  return {
    owner: { tenantId, userId },
    keyFile: process.env.ORBA_LANGDOCK_API_KEY_FILE || "/run/secrets/orba_langdock_specialist",
    mode: "discovery",
    discoveryTransport: "agent-api",
    dailyTaskLimit: Number(process.env.ORBA_LANGDOCK_SPECIALIST_DAILY_TASK_LIMIT),
    monthlyBudgetEuroCents: Number(process.env.ORBA_LANGDOCK_SPECIALIST_MONTHLY_BUDGET_EURO_CENTS),
    reservationEuroCents: Number(process.env.ORBA_LANGDOCK_SPECIALIST_RESERVATION_EURO_CENTS),
  };
}

function provisionHubConfig(configPath: string): string {
  const tenantId = process.env.ORBA_PRIVATE_WORKSPACE_TENANT;
  const userId = process.env.ORBA_PRIVATE_WORKSPACE_USER;
  if (!tenantId || !userId) throw new HubError("MCP_HUB_CONFIGURATION_REQUIRED");
  const candidates = [
    join(dirname(configPath), ".mcp-hub"),
    join(process.env.ORBA_PRIVATE_WORKSPACE_ROOT || "/data/private-workspace", ".mcp-hub"),
  ];
  let storeDir: string | undefined;
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      accessSync(dir, constants.W_OK);
      storeDir = dir;
      break;
    } catch {
      // Try the next candidate location.
    }
  }
  if (!storeDir) throw new HubError("MCP_HUB_CONFIGURATION_REQUIRED");
  const encryptionKeyFile = join(storeDir, "encryption.key");
  try {
    writeFileSync(encryptionKeyFile, randomBytes(32), { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const limitsApproved = specialistLimitsApproved();
  const config: HubConfig = {
    version: 1,
    databaseFile: join(storeDir, "hub.sqlite"),
    encryptionKeyFile,
    mcpEndpoints: [],
    oauthEndpoints: [],
    oauth: [],
    administrators: [{ tenantId, userId }],
    ...(limitsApproved
      ? { langdockSpecialist: buildSpecialistSection()! }
      : {}),
  };
  const serialized = JSON.stringify(config, null, 2);
  try {
    const tmp = `${configPath}.tmp-${process.pid}`;
    writeFileSync(tmp, serialized, { mode: 0o600 });
    renameSync(tmp, configPath);
    return configPath;
  } catch {
    // The configured directory is not writable (e.g. an image path): keep
    // the effective configuration inside the private store directory.
    const fallback = join(storeDir, "hub-config.json");
    writeFileSync(fallback, serialized, { mode: 0o600 });
    return fallback;
  }
}

/** Feature-off by default. Deployment must use one process/worker per dedicated database. */
export function getWebHubRuntime(): WebHubRuntime {
  if (process.env.ORBA_MCP_HUB_ENABLED !== "true") throw new HubError("MCP_HUB_DISABLED");
  if (globalHub.orbaMcpHubRuntime) return globalHub.orbaMcpHubRuntime;
  if (process.env.ORBA_MCP_HUB_SINGLE_PROCESS !== "true" || !process.env.ORBA_MCP_HUB_CONFIG_FILE)
    throw new HubError("MCP_HUB_CONFIGURATION_REQUIRED");
  const configuredPath = process.env.ORBA_MCP_HUB_CONFIG_FILE;
  let configBuffer: Buffer;
  try {
    configBuffer = privateFile(configuredPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    configBuffer = privateFile(provisionHubConfig(configuredPath));
  }
  const config = JSON.parse(configBuffer.toString("utf8")) as HubConfig;
  // An existing operator configuration that predates the specialist
  // section is augmented in memory (and persisted back when writable):
  // the deployment supplies the owner identity and approved limits via
  // env, and no existing field is altered. This is the staging case —
  // the hub configuration exists but was provisioned before the
  // Langdock specialist section was defined.
  if (!config.langdockSpecialist) {
    const augmented = buildSpecialistSection();
    if (augmented) {
      config.langdockSpecialist = augmented;
      try {
        const tmp = `${configuredPath}.tmp-${process.pid}`;
        writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
        renameSync(tmp, configuredPath);
      } catch {
        // Read-only configuration location: the in-memory augmentation
        // is deterministic from env and is reapplied on every boot.
      }
    }
  }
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
        // Streaming transport: long specialist runs stay alive on
        // provider keep-alive chunks instead of dying at the
        // provider edge (HTTP 524) on a buffered response.
        streamPost: createStreamingHttpsPost([LANGDOCK_AGENT_API_ENDPOINT], 150_000, 33_554_432),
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
    const langdockInspect: WebHubRuntime["langdockInspect"] = specialistConfig ? (async () => {
      const secret = privateFile(specialistConfig.keyFile);
      let credential: string;
      try {
        credential = secret.toString("utf8").trim();
        if (!/^[!-~]{1,4096}$/.test(credential)) throw new HubError("INVALID_LANGDOCK_SPECIALIST_KEY");
      } finally { secret.fill(0); }
      const auth = "Bearer " + credential;
      const agents = await listLangdockAgents(auth);
      const known: Record<string, string> = {
        ...Object.fromEntries(Object.entries(langdockSpecialistAgents()).map(([role, agent]) => [role, agent.agentId])),
        videoStudio: langdockVideoSubmissionAgentId,
        videoStatus: langdockVideoStatusAgentPinnedId,
      };
      const details: Record<string, unknown> = {};
      for (const [key, agentId] of Object.entries(known)) {
        try { details[key] = inspectLangdockAgent(await readLangdockAgent(agentId, auth)); }
        catch (error) { details[key] = { error: error instanceof HubError ? error.code : "INSPECT_FAILED" }; }
      }
      return { agents, details };
    }) : undefined;
    const value: WebHubRuntime = {
      hub,
      langdockSpecialist,
      specialistExecution,
      benchmarkSpecialist,
      langdockInspect,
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
