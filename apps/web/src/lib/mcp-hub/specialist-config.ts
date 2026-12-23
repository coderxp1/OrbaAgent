/**
 * The single configuration point for Langdock specialist execution: the
 * configured engineering agents, by role. Agent IDs are deployment
 * configuration — each role's ID can be overridden by its environment
 * variable — and no other module hard-codes them.
 */
export interface LangdockSpecialistRole {
  role: string;
  name: string;
  agentId: string;
  /** The visual route may return asset entries only, never files. */
  assetsOnly: boolean;
}

const ROLE_DEFAULTS: ReadonlyArray<{
  role: string;
  name: string;
  env: string;
  agentId: string;
  assetsOnly: boolean;
}> = [
  { role: "elite", name: "Elite Execution Agent", env: "ORBA_LANGDOCK_ELITE_AGENT_ID", agentId: "bfda6b37-4f0a-4deb-86a8-c549c86fc09f", assetsOnly: false },
  { role: "principal", name: "Principal Engineer: AI Platform Builder", env: "ORBA_LANGDOCK_PRINCIPAL_AGENT_ID", agentId: "2e292496-a974-45ff-8809-15ef31aeefa9", assetsOnly: false },
  { role: "fullstack", name: "Full-Stack Developer", env: "ORBA_LANGDOCK_FULLSTACK_AGENT_ID", agentId: "e1460e64-9782-410c-b827-4f655018f680", assetsOnly: false },
  { role: "visual", name: "Visual Image Creator", env: "ORBA_LANGDOCK_VISUAL_AGENT_ID", agentId: "c1cf2b9e-cad7-4092-aef8-7dfd9110e719", assetsOnly: true },
  { role: "video", name: "Orba Video Studio", env: "ORBA_LANGDOCK_VIDEO_STUDIO_AGENT_ID", agentId: "d0c7c080-ca1e-4dbe-b51e-752431462aaa", assetsOnly: false },
];

export function langdockSpecialistAgents(): Record<string, LangdockSpecialistRole> {
  return Object.fromEntries(ROLE_DEFAULTS.map((role) => {
    const override = process.env[role.env]?.trim();
    return [role.role, {
      role: role.role,
      name: role.name,
      agentId: override && /^[a-zA-Z0-9_-]{1,128}$/.test(override) ? override : role.agentId,
      assetsOnly: role.assetsOnly,
    }];
  }));
}

/** Specialist execution is opt-in per deployment and off by default. */
export function specialistExecutionEnabled(): boolean {
  return process.env.ORBA_LANGDOCK_SPECIALIST_EXECUTION === "on";
}
