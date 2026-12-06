export interface AgentCatalogEntry {
  id: string;
  name: string;
  description: string;
  role: string;
  category: string;
  capabilities: readonly string[];
  execution: { kind: "native" } | { kind: "company-managed"; provider: string };
  enabled: boolean;
}

const agents: readonly AgentCatalogEntry[] = [
  {
    id: "lead-dev",
    name: "Full-Stack Engineer Agent",
    role: "Primary Autonomous Developer",
    description: "Specialized in TypeScript, Next.js, Docker, API architectures, and debugging.",
    category: "Engineering",
    execution: { kind: "native" },
    enabled: true,
    capabilities: ["Git operations", "File editing", "Linter execution", "Test suites"],
  },
  {
    id: "reviewer",
    name: "Code Review & Security Auditor",
    role: "Static Analysis & Vulnerability Guard",
    description:
      "Analyzes pull requests, enforces security best practices, and identifies edge-case bugs.",
    category: "Review",
    execution: { kind: "native" },
    enabled: true,
    capabilities: ["OWASP auditing", "Type safety", "Performance profiling"],
  },
  {
    id: "devops",
    name: "DevOps & Infrastructure Worker",
    role: "CI/CD & Cloud Orchestrator",
    description:
      "Configures Docker containers, reverse proxies, GitHub Actions, and production deployments.",
    category: "Infrastructure",
    execution: { kind: "native" },
    enabled: true,
    capabilities: ["Docker compose", "Traefik routing", "Environment management"],
  },
  {
    id: "researcher",
    name: "Documentation & Technical Researcher",
    role: "Deep Knowledge Synthesis",
    description:
      "Researches public API specs, libraries, and open-source documentation to solve integration hurdles.",
    category: "Research",
    execution: { kind: "native" },
    enabled: true,
    capabilities: ["Web fetching", "API extraction", "Architecture briefs"],
  },
  {
    id: "orba-creative-director",
    name: "Orba Creative Director",
    role: "Creative direction and frontend architecture",
    description: "Designs premium websites across industries and reviews visual quality.",
    category: "Design",
    capabilities: ["Typography", "Art direction", "Responsive design", "Accessibility"],
    execution: { kind: "company-managed", provider: "langdock" },
    enabled: false,
  },
];


export function listNativeAgents(query: string) {
  const match = query.trim().toLowerCase();
  return agents.filter(agent => agent.enabled && agent.execution.kind === "native" &&
    [agent.name, agent.description, agent.category, ...agent.capabilities].some(value => value.toLowerCase().includes(match)));
}
