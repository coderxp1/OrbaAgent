import type { ChatMessage } from "@orbaagent/shared";

type ProjectType = "frontend" | "commerce" | "motion";
type Capability = "project_write_file" | "project_validate" | "project_publish" |
  "project_generate_image" | "project_visual_review" | "project_import_font";

interface ProjectSkill {
  id: string;
  version: number;
  activation: ProjectType;
  purpose: string;
  capabilities: readonly Capability[];
  workflow: string;
  standards: string;
  reference: string;
  validation: string;
  acceptance: string;
}

export const projectSkills = [
  ["hallmark", "frontend", "Build pages that look designed, not generated — the Hallmark design skill (v2, MIT, github.com/Nutlope/hallmark) adapted to Orba's project tools.", ["project_write_file","project_generate_image","project_validate"],
    "Follow the Hallmark flow. Material first: inventory what is real (the business name, its offer, supplied facts and images) and what is absent — never invent metrics, testimonials, ratings or claims about the business (designing the business's own new logo, below, is part of the build — inventing proof is not). Name the page's one job (visit, book, buy, sign up) and build from that job's anatomy — the sections real sites in the category are built around — never a default hero, figures band, steps and email-capture run. Deal a direction: choose ONE coherent theme (palette balance, type voice, surfaces, texture) so this build does not converge on the same look as every other build, and design one idea per screen with a single memorable signature shown on the first screen. Build the hero first, then the page. Before publishing, sweep the finished page against the Floor below and fix every violation.",
    "The Floor (non-waivable): every colour and every font goes through a token declared at :root — no literal colours or font-family past the token block; never transition: all, and never animate width, height, top or left; overflow-x: clip on html and body, never 100vw; image-bearing grid tracks use minmax(0, 1fr) and display headings carry overflow-wrap: break-word; every interactive element has an instant :focus-visible; every animation has a prefers-reduced-motion fallback and content is visible with scripting off; never an eyebrow label and never tracked-capital or small-cap labels — labels, captions, tags and nav links are the body face (or the theme's label face), a step smaller, sentence case, untracked; never middle-dot-joined meta strings, arrows glued to link text, or decorative status dots; never a purple-to-blue gradient, a card inside a card, an emoji as an icon, or one italic word inside a roman heading; the hero's headline, one sentence and primary action are all visible at 1280x800 without scrolling; about 80 words on any one screen; the container is capped and centred — at wide widths the gutters grow, the measure and grids do not.",
    "Premium standard (paul's standing rules, 2026-12-08): Vercel-template-grade landing pages — confident type scale, real composition, restraint. MEDIA IS MANDATORY, not decoration: every landing page's hero is led by premium original media — a short generated video via project_generate_video when it is available in the run and the brief suits it, otherwise (and usually in addition) original photography generated for this business with project_generate_image. For a people-facing business the hero image shows PEOPLE — candid, natural light, specific to this business, never a generic stock cliché — and supporting sections carry further original human imagery rather than repeating one picture. A hero with no media, a placeholder, or an empty frame fails the build. LOGO: design an original logo for the business as part of the build — a crafted typographic wordmark (the display face, deliberate spacing and weight, an optional simple geometric mark drawn as inline SVG) or a generated mark installed as a project asset — and use it in the header and footer; a page whose brand is bare default text is unfinished. Humanize the copy: concrete, specific, the way a person at the business would say it; no filler superlatives and no invented proof. Hallmark by Nutlope, MIT licence; theme catalogue and full gate list live in the upstream repository.",
    "Pre-publish sweep (the sloplint habit): re-read the built files against every Floor rule and the anti-tell list — eyebrow labels, one-coloured-word headlines, empty picture frames, invented metrics or testimonials, interchangeable card grids — and fix what fails; confirm the hero fits the first screen, the imagery is original, generated for this business and present in the project archive, and every asset reference resolves.",
    "The page looks made, not generated: one dealt direction carried consistently through tokens, type and surfaces; the hero leads with premium original media (video or photography of real people where the business is people-facing, with further original imagery in the body); an original designed logo/wordmark in the header; human, concrete copy with no invented claims; zero Floor violations."],
  ["premium-frontend-design", "frontend", "Give the project an industry-specific visual identity.", ["project_write_file"],
    "Define audience and primary action. Establish brand, typography, palette, photography and layout in one coherent visual concept before building.",
    "Use deliberate hierarchy, restrained decoration and purposeful space. Avoid interchangeable card grids and stock layouts.",
    "Combine Stripe-like content hierarchy with Linear-like component consistency, adapting both to the industry.",
    "Review the hero, content order and primary action at all three target sizes.", "The page communicates its offer before the first scroll."],
  ["design-taste", "frontend", "Make distinct, consistent visual choices.", ["project_write_file"],
    "Identify the focal point in each section and remove competing decoration or repeated components.",
    "Avoid gratuitous gradients, oversized pills, empty panels and emoji used as photography.",
    "Use a distinctive editorial opening with display typography; vary image scale, alignment and section density as the page progresses.", "Compare adjacent sections for repetition and alignment.",
    "Every section has a clear job and a consistent relationship to the visual system."],
  ["art-direction", "frontend", "Define an imagery and brand system around the customer’s industry.", ["project_write_file"],
    "Choose a visual concept, specify subject, lighting, composition and crop for imagery, and define the color palette around it.",
    "Treat all unprovided customer claims as unknown. Do not invent credentials, ratings, quotes or certifications.",
    "Direct a campaign-scale lead image and supporting images with shared lighting and color. Choose an intentional focal point and crop for each breakpoint.", "Check image crops at desktop and mobile widths and verify factual copy.",
    "Imagery fits the business and the written claims are supported or clearly illustrative."],
  ["typography", "frontend", "Establish a readable hierarchy that suits the brand.", ["project_write_file","project_import_font"],
    "Choose one strong family or a complementary pairing. Define heading, reading and label roles before setting each size.",
    "Use responsive scales, comfortable measure and real font weights. Import licensed fonts through project_import_font and link the returned project-relative stylesheet. Use intentional system fallbacks when the tool is unavailable.",
    "Use editorial serif display with humanist sans body where appropriate. Consider Geist, Manrope, Inter, DM Sans, Space Grotesk, Playfair Display or Fraunces.",
    "Check wrap points, text zoom, line height and contrast.", "Key copy is legible and hierarchy holds without color alone."],
  ["image-generation", "frontend", "Create original visual assets when imagery advances the brief.", ["project_generate_image"],
    "Prepare directed prompts with subject, environment, lighting and intended crop. Save optimized output into the authorized project.",
    "Use original photorealistic imagery where appropriate, WebP or AVIF with meaningful alt text, and intrinsic dimensions.",
    "Pair a wide contextual hero with closer supporting photographs.", "Confirm signed project assets are present and show correctly in the render.",
    "Required imagery exists in the project archive and visually supports the design."],
  ["ui-ux-design", "frontend", "Make primary customer journeys understandable and usable.", ["project_write_file"],
    "Plan navigation, primary action, empty and error states, and a clear completion or demo state.",
    "Use semantic controls and honest status copy. Mark demo forms and sample data explicitly.",
    "Follow familiar accessible navigation, form and feedback patterns.", "Exercise navigation and primary interactive controls.",
    "Customers can find and complete the main action or understand its demo limits."],
  ["responsive-design", "frontend", "Keep layouts usable from mobile to wide desktop.", ["project_write_file"],
    "Build fluid layouts with content-driven breakpoints and mobile-first navigation.",
    "Ensure tap targets, sensible media crops and no accidental horizontal overflow.", "Use an editorial grid that stacks in reading order.",
    "Render at 390, 768 and 1440 CSS pixels.", "Layout, focus and primary actions remain usable at each target width."],
  ["frontend-engineering", "frontend", "Choose a build appropriate to the project and worker capabilities.", ["project_write_file","project_validate","project_publish"],
    "Prefer a simple static stack for brochure sites. Choose React, Vite or Next.js when justified and available. Use Tailwind, shadcn/ui, Radix UI, Motion or Lucide if they materially help.",
    "Use local assets, semantic markup, permitted dependencies and production build checks inside the guest.",
    "Compose accessible components and keep content separate from styling and behavior.", "Run the actual framework build or static project checks and verify local asset references.",
    "The signed validation and snapshot refer to the same successfully built project version."],
  ["motion-design", "motion", "Use motion to explain changes or direct attention.", ["project_write_file"],
    "Choose a small set of meaningful transitions tied to real interaction.",
    "Honor prefers-reduced-motion and avoid essential information that only appears after animation.",
    "Animate opacity or transform for short, interruptible transitions.", "Test keyboard interaction and reduced motion.",
    "The interface remains understandable and usable with motion disabled."],
  ["ecommerce-design", "commerce", "Make buying decisions clear and credible.", ["project_write_file"],
    "Design product discovery, category navigation, price presentation, and cart or checkout states.",
    "Use supplied terms and pricing, express uncertainty honestly and label checkout demos.",
    "Use consistent product crops with contextual lifestyle imagery where helpful.", "Verify product information, filters and cart behavior.",
    "Users understand what they can buy and when a payment step is a demonstration."],
  ["visual-qa", "frontend", "Assess the visual quality of the actual rendered build.", ["project_visual_review"],
    "Deliver the functionally validated version, then capture desktop, tablet and mobile in isolated Chromium. Review the captures, repair identified issues and review the next validated version.",
    "Bind evidence to the exact build. Preserve the previous working version after failure.",
    "Review composition, hierarchy, contrast, overflow, navigation and image crops.", "Record findings and verify corrections against new captures.",
    "Only the exact reviewed version can receive visual certification. The validated preview remains available when review is incomplete."],
  ["accessibility", "frontend", "Support reading, navigation and interaction for diverse users.", ["project_write_file","project_validate"],
    "Use landmarks, logical headings, keyboard controls, visible focus, useful alt text and explicit form labels.",
    "Target WCAG AA contrast and verify common content and control states.", "Prefer native interactive elements and predictable focus order.",
    "Check keyboard operation, names and contrast. Test at increased zoom.", "Primary journeys are usable with keyboard and accessible names."],
  ["performance", "frontend", "Keep page delivery lightweight and responsive.", ["project_validate"],
    "Optimize assets and minimize blocking JavaScript, oversized fonts and costly motion.",
    "Set image dimensions, lazy-load below-fold media and prioritize the main visual only when appropriate.",
    "Build lean static output when the task allows it.", "Check asset sizes, layout stability and missing resources.",
    "No avoidable oversized assets or broken dependencies are present in the deliverable."],
] as const satisfies readonly (readonly [
  string, ProjectType, string, readonly Capability[], string, string, string, string, string,
])[];

export const projectSkillRegistry: readonly ProjectSkill[] = projectSkills.map(
  ([id,activation,purpose,capabilities,workflow,standards,reference,validation,acceptance]) =>
    ({id,version:1,activation,purpose,capabilities,workflow,standards,reference,validation,acceptance}),
);

export function selectProjectSkills(messages: readonly ChatMessage[], authorizedTools: readonly string[]) {
  const request = messages.filter(message => message.role === "user").map(message =>
    typeof message.content === "string" ? message.content :
      message.content.filter(part => part.type === "text").map(part => part.text).join(" "),
  ).join("\n");
  const frontend = /\b(?:website|landing page|storefront|web (?:app|application)|dashboard|interface|e-?commerce|online shop|online store)\b/i.test(request);
  const commerce = /\b(?:storefront|e-?commerce|online shop|online store|product catalog|store|checkout)\b/i.test(request);
  const motion = /\b(?:animation|motion|animate|animated|transitions)\b/i.test(request);
  const selected = projectSkillRegistry.filter(skill => frontend &&
    (skill.activation === "frontend" || (skill.activation === "commerce" && commerce) || (skill.activation === "motion" && motion)));
  const available = new Set(authorizedTools);
  return selected.map(skill => ({skill, missing: skill.capabilities.filter(capability => !available.has(capability))}));
}

export function projectSkillInstructions(selected: ReturnType<typeof selectProjectSkills>) {
  return selected.map(({skill,missing}) => [
    `${skill.id}@${skill.version} — ${skill.purpose}`,
    missing.length ? `Unavailable capabilities: ${missing.join(", ")}. Do not claim these steps occurred.` : "",
    skill.workflow, skill.standards, skill.reference, skill.validation, skill.acceptance,
  ].filter(Boolean).join(" ")).join("\n");
}
