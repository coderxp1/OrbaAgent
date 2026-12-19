import { createHash } from "node:crypto";
import type { SkillMetadata } from "./registered-skill-selection";

const entries = [
  ["professional-frontend", "Frontend landing pages, responsive websites, component design and accessibility.",
    "Establish a clear first-screen hierarchy, typography and visual focal point. Define the primary action, use workspace-hosted assets, and verify navigation, keyboard focus and the layout at desktop and mobile widths."],
  ["backend-engineering", "Backend engineering for API contracts, database migrations, service reliability and integration.",
    "Define the API contract and data invariants. Reuse authentication and transaction boundaries. Validate inputs and test success, authorization denial, partial failure and safe retry with synthetic data."],
  ["browser-testing", "Browser testing and responsive regression checks for web applications using Playwright.",
    "When an approved browser tool is available, check the primary user journey, narrow layouts, focus and error states. Report what you observed and which checks remain unverified."],
  ["commercial-imagery", "Image generation, campaign photography, asset composition and responsive crops.",
    "Specify subject, context, lighting and crop before generating imagery. Use an approved image tool when available, preserve asset provenance, add meaningful alternative text and verify that the image renders."],
  ["defensive-security", "Defensive security review for authorization, secret handling, data isolation and dependency risk.",
    "Identify trust boundaries and review access controls, credential exposure and input validation. Use synthetic data for verification. Document concrete findings and defensive remedies."],
  ["workflow-automation", "Workflow automation for recurring business processes, idempotency, retries and audit records.",
    "Identify the trigger, input, and safe success criteria. Use authorized integrations, include a dry run for side effects, avoid duplicate operations, and report recoverable failures."],
] as const;

export const systemSkills = entries.map(([name,description,instructions]) => {
  const markdown = "---\nname: " + name + "\ndescription: " + description + "\n---\n\n" + instructions;
  return {
    id:"system:"+name, name, description, markdown, version:1, ownership:"system",
    enabled:1, source:"Orba", license:"Orba proprietary (repository LICENSE)",
    sha256:createHash("sha256").update(markdown).digest("hex"),
  } satisfies SkillMetadata & { markdown:string; enabled:number; source:string; license:string; sha256:string };
});
