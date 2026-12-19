import { createHash } from "node:crypto";
import { readLangdockApiKeyFile } from "@orbaagent/agent-runtime";
import { langdockProfileAgent } from "./langdock-primary";
import { langdockSpecialistAgents } from "./mcp-hub/specialist-config";

/**
 * Visual Image Creator duplication (paul, 2026-12-09): the agent
 * behind Orba Image is shared with paul's Langdock account at
 * user level — no Edit, no Duplicate in its menu — because it was
 * created under another workspace identity. Langdock's Agents API
 * supports faithful replication instead: GET the published
 * configuration, POST a create with the documented field mapping.
 * Same workspace, so skill IDs stay valid. The original agent is
 * never modified; the copy is a new agent owned by the API key's
 * owner, with paul granted editor access so this cannot recur.
 *
 * The comparison returned here never includes instruction text —
 * instructions are compared by length and SHA-256 only.
 */

const API_BASE = "https://api.langdock.com/agent/v1";
const MAX_BODY = 4_000_000;

interface LangdockAgentConfig {
  id?: string;
  name?: string;
  description?: string | null;
  instruction?: string | null;
  emojiIcon?: string | null;
  icon?: { fileName?: string; base64?: string } | null;
  model?: string | null;
  temperature?: number;
  conversationStarters?: string[];
  inputType?: string;
  inputFields?: Array<Record<string, unknown>>;
  webSearchEnabled?: boolean;
  imageGenerationEnabled?: boolean;
  extendedThinking?: boolean;
  actions?: Array<{ actionId?: string; requiresConfirmation?: boolean }>;
  attachments?: string[];
  knowledgeFolderIds?: string[];
  skillIds?: string[];
  subAgents?: Array<{ agentId?: string; requiresConfirmation?: boolean }>;
  workflowIds?: string[];
  owner?: { id?: string; name?: string | null; email?: string } | null;
}

async function langdockFetch(path: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  const authorization = "Bearer " + (await readLangdockApiKeyFile());
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: authorization,
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (text.length > MAX_BODY) throw new Error("LANGDOCK_RESPONSE_TOO_LARGE");
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* non-JSON error bodies stay null */ }
  return { status: response.status, body };
}

async function getAgent(agentId: string): Promise<LangdockAgentConfig> {
  const { status, body } = await langdockFetch(`/get?agentId=${encodeURIComponent(agentId)}&includeIcon=true`);
  if (status !== 200) throw new Error(`LANGDOCK_GET_HTTP_${status}`);
  const agent = (body as { agent?: LangdockAgentConfig })?.agent;
  if (!agent) throw new Error("LANGDOCK_GET_MALFORMED");
  return agent;
}

async function listAgentNames(): Promise<Array<{ id: string; name: string }>> {
  const { status, body } = await langdockFetch(`/list`);
  if (status !== 200) throw new Error(`LANGDOCK_LIST_HTTP_${status}`);
  const agents = (body as { agents?: Array<{ id?: string; name?: string }> })?.agents ?? [];
  return agents
    .filter((a): a is { id: string; name: string } => typeof a.id === "string" && typeof a.name === "string")
    .map((a) => ({ id: a.id, name: a.name }));
}

/**
 * The documented Get → Create field mapping (Langdock migration
 * guide): temperature becomes creativity, the *Enabled flags lose
 * their suffix, emojiIcon becomes emoji. Input-field descriptions
 * are omitted when null (the Create API rejects null there).
 * Actions are carried with their confirmation flags; the caller
 * decides the fallback when the API rejects an action the key
 * cannot use.
 */
export function buildCreateBody(source: LangdockAgentConfig, newName: string, editorUserId?: string) {
  const inputFields = (source.inputFields ?? []).map((field) => {
    const copy: Record<string, unknown> = { ...field };
    if (copy.description === null) delete copy.description;
    return copy;
  });
  return {
    name: newName,
    ...(source.description ? { description: source.description } : {}),
    ...(source.emojiIcon ? { emoji: source.emojiIcon } : {}),
    ...(source.icon?.base64 ? { icon: { ...(source.icon.fileName ? { fileName: source.icon.fileName } : {}), base64: source.icon.base64 } } : {}),
    ...(source.instruction ? { instruction: source.instruction } : {}),
    ...(source.model ? { model: source.model } : {}),
    ...(typeof source.temperature === "number" ? { creativity: source.temperature } : {}),
    ...(source.conversationStarters?.length ? { conversationStarters: source.conversationStarters } : {}),
    ...(source.inputType ? { inputType: source.inputType } : {}),
    ...(inputFields.length ? { inputFields } : {}),
    webSearch: source.webSearchEnabled === true,
    imageGeneration: source.imageGenerationEnabled === true,
    extendedThinking: source.extendedThinking === true,
    ...(source.knowledgeFolderIds?.length ? { knowledgeFolderIds: source.knowledgeFolderIds } : {}),
    ...(source.skillIds?.length ? { skillIds: source.skillIds } : {}),
    ...(source.subAgents?.length
      ? {
          subAgents: source.subAgents
            .filter((s) => typeof s.agentId === "string")
            .map((s) => ({ agentId: s.agentId, requiresConfirmation: s.requiresConfirmation === true })),
        }
      : {}),
    ...(source.workflowIds?.length ? { workflowIds: source.workflowIds } : {}),
    ...(source.attachments?.length ? { attachments: source.attachments } : {}),
    ...(source.actions?.length
      ? {
          actions: source.actions
            .filter((a) => typeof a.actionId === "string")
            .map((a) => ({ actionId: a.actionId, requiresConfirmation: a.requiresConfirmation !== false })),
        }
      : {}),
    ...(editorUserId
      ? { access: { users: [{ id: editorUserId, role: "editor" }] } }
      : {}),
  };
}

function instructionFingerprint(instruction: string | null | undefined): { length: number; sha256: string } | null {
  if (!instruction) return null;
  return { length: instruction.length, sha256: createHash("sha256").update(instruction).digest("hex") };
}

function sameSet(a: string[] | undefined, b: string[] | undefined): boolean {
  const left = [...(a ?? [])].sort();
  const right = [...(b ?? [])].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function compareAgentConfigs(source: LangdockAgentConfig, copy: LangdockAgentConfig) {
  return {
    name: { source: source.name ?? null, copy: copy.name ?? null },
    model: { source: source.model ?? null, copy: copy.model ?? null, match: (source.model ?? null) === (copy.model ?? null) },
    temperature: { source: source.temperature ?? null, copy: copy.temperature ?? null, match: source.temperature === copy.temperature },
    webSearchEnabled: { source: source.webSearchEnabled ?? null, copy: copy.webSearchEnabled ?? null, match: source.webSearchEnabled === copy.webSearchEnabled },
    imageGenerationEnabled: { source: source.imageGenerationEnabled ?? null, copy: copy.imageGenerationEnabled ?? null, match: source.imageGenerationEnabled === copy.imageGenerationEnabled },
    extendedThinking: { source: source.extendedThinking ?? null, copy: copy.extendedThinking ?? null, match: source.extendedThinking === copy.extendedThinking },
    instruction: {
      source: instructionFingerprint(source.instruction),
      copy: instructionFingerprint(copy.instruction),
      match: instructionFingerprint(source.instruction)?.sha256 === instructionFingerprint(copy.instruction)?.sha256,
    },
    skillIds: {
      sourceCount: source.skillIds?.length ?? 0,
      copyCount: copy.skillIds?.length ?? 0,
      match: sameSet(source.skillIds, copy.skillIds),
    },
    actions: { sourceCount: source.actions?.length ?? 0, copyCount: copy.actions?.length ?? 0 },
    conversationStarters: {
      sourceCount: source.conversationStarters?.length ?? 0,
      copyCount: copy.conversationStarters?.length ?? 0,
      match: sameSet(source.conversationStarters, copy.conversationStarters),
    },
    knowledgeFolderIds: { match: sameSet(source.knowledgeFolderIds, copy.knowledgeFolderIds) },
    attachments: { sourceCount: source.attachments?.length ?? 0, copyCount: copy.attachments?.length ?? 0, match: sameSet(source.attachments, copy.attachments) },
  };
}

export interface DuplicationResult {
  status: "created" | "already_exists";
  sourceAgentId: string;
  copyAgentId: string;
  copyName: string;
  copyOwner: { id?: string; name?: string | null; email?: string } | null;
  editorGrantFor: string | null;
  actionsCarried: boolean;
  createNote?: string;
  comparison: ReturnType<typeof compareAgentConfigs>;
}

/** Paul's Langdock user id, resolved from an agent he owns (the
 *  Elite Execution Agent behind Orba Max). Used only to grant him
 *  editor access on the copy. */
async function resolveEditorUserId(): Promise<string | null> {
  try {
    const configured = langdockSpecialistAgents();
    const elite = configured?.elite;
    if (!elite?.agentId) return null;
    const agent = await getAgent(elite.agentId);
    return typeof agent.owner?.id === "string" ? agent.owner.id : null;
  } catch {
    return null;
  }
}

export async function duplicateVisualImageCreator(): Promise<DuplicationResult> {
  const imageProfile = langdockProfileAgent("image");
  if (!imageProfile) throw new Error("IMAGE_PROFILE_UNMAPPED");
  const sourceAgentId = imageProfile.agentId;
  const copyName = "Visual Image Creator (Copy)";

  const existing = (await listAgentNames()).find((agent) => agent.name === copyName);
  const source = await getAgent(sourceAgentId);
  if (existing) {
    const copy = await getAgent(existing.id);
    return {
      status: "already_exists",
      sourceAgentId,
      copyAgentId: existing.id,
      copyName,
      copyOwner: copy.owner ?? null,
      editorGrantFor: null,
      actionsCarried: (copy.actions?.length ?? 0) > 0,
      comparison: compareAgentConfigs(source, copy),
    };
  }

  const editorUserId = await resolveEditorUserId();
  let createBody = buildCreateBody(source, copyName, editorUserId ?? undefined);
  let created = await langdockFetch("/create", { method: "POST", body: JSON.stringify(createBody) });
  let actionsCarried = true;
  let createNote: string | undefined;
  if (created.status !== 201 && created.status !== 200) {
    // The documented failure mode: an action (or skill) the key
    // cannot attach. Retry once WITHOUT the source's actions —
    // actions arrive without preselected connections anyway and
    // are attached deliberately in the editor — and say so.
    const message = JSON.stringify(created.body).slice(0, 400);
    const withoutActions = { ...createBody };
    delete (withoutActions as { actions?: unknown }).actions;
    const retried = await langdockFetch("/create", { method: "POST", body: JSON.stringify(withoutActions) });
    if (retried.status !== 201 && retried.status !== 200)
      throw new Error(`LANGDOCK_CREATE_HTTP_${created.status}_THEN_${retried.status}: ${message}`);
    created = retried;
    actionsCarried = false;
    createNote = `Created without the source's actions after the first create was rejected: ${message}`;
    createBody = withoutActions;
  }
  const newAgent = (created.body as { agent?: LangdockAgentConfig })?.agent;
  if (!newAgent?.id) throw new Error("LANGDOCK_CREATE_MALFORMED");
  const copy = await getAgent(newAgent.id);
  return {
    status: "created",
    sourceAgentId,
    copyAgentId: newAgent.id,
    copyName,
    copyOwner: copy.owner ?? newAgent.owner ?? null,
    editorGrantFor: editorUserId,
    actionsCarried,
    ...(createNote ? { createNote } : {}),
    comparison: compareAgentConfigs(source, copy),
  };
}
