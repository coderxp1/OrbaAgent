export const frontendCapabilities = [
  {name:"Static HTML, CSS and JavaScript", tool:"project_validate", use:"Brochure sites and lightweight interactions with a static preview."},
  {name:"React", tool:"project_build_react", use:"Application state and reusable interactive component trees."},
  {name:"Next.js", tool:"project_build_next", use:"Server rendering and application routes when the isolated runtime supports them."},
  {name:"Tailwind CSS", tool:"project_install_dependency", use:"Utility styling when it simplifies a supported build."},
  {name:"shadcn/ui", tool:"project_install_dependency", use:"Licensed React component source with a project-specific design system."},
  {name:"Radix UI", tool:"project_install_dependency", use:"Accessible React primitives for dialogs, menus and other complex behavior."},
  {name:"Motion", tool:"project_install_dependency", use:"Interaction animation that benefits from an animation library."},
  {name:"Lucide", tool:"project_install_dependency", use:"Consistent icons where they aid recognition or navigation."},
  {name:"Local typography", tool:"project_import_font", use:"Geist, Inter, Manrope, Plus Jakarta Sans, DM Sans, Space Grotesk, Playfair Display, Fraunces and Cormorant Garamond. Import the font, link its returned stylesheet, then use its exact family name."},
  {name:"Playwright", tool:"project_visual_review", use:"Isolated browser interaction and rendered viewport captures."},
  {name:"Orba Image Generation", tool:"project_generate_image", use:"Original campaign imagery transferred into the isolated project."},
] as const;

export function frontendCapabilityInstructions(tools: readonly string[]) {
  const available = new Set(tools);
  return [
    "Choose a stack supported by the authorized capabilities below. Use frameworks, libraries, fonts and effects only when justified by the brief. If an explicitly required stack is unavailable, state the limitation.",
    ...frontendCapabilities.map(({name,tool,use}) =>
      `${name} [${available.has(tool) ? "available" : "unavailable"}] — ${use}`),
  ].join("\n");
}
