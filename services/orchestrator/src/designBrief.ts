const fields = {
  identity:400, typography:400, palette:400, composition:500,
  photography:500, components:400, responsive:500,
} as const;

export const designBriefPrompt = `Develop a concrete, original creative brief for the website before writing code.
Return a JSON object with seven concise string fields: identity, typography, palette, composition, photography, components, responsive.
Specify a brand position, a primary customer action, distinct font roles, color values, and a hero composition with a deliberate focal point.
For the hero, specify the actual headline, placement of the primary action, the image focal point and crop, and what remains visible before scrolling on desktop and mobile. If the user supplies references, describe the visual principles to carry over. If they request a dark direction, design a restrained near-black palette with readable contrast and a purposeful accent. Choose the theme from the brief.
Choose fonts that actually render with the project offline. Use a workspace-hosted WOFF2 with appropriate licensing if available, or name deliberate local fallback families. Specify weights, line heights and responsive scale. Compose the headline, primary action and image together in the first viewport. Use an intentional dominant color and one action accent. Vary section composition instead of repeating equal cards.
Direct campaign-quality photography for the business, with subject placement, lighting and desktop and mobile crops.
Use the rhythm of editorial design: vary section density, image scale and alignment while retaining a coherent grid.
Describe how mobile reflows the composition and keeps the primary action usable.
Treat reference sites as quality evidence for typography, photographic scale and visual hierarchy. Create original branding, layouts, copy and assets.
Use supplied business facts. Label any illustrative rates or demo flows clearly. Avoid fabricated testimonials or credentials.
Return only the JSON. Do not write code or call tools.`;

export function parseDesignBrief(text: string) {
  try {
    const cleaned = text.trim().replace(/^\x60{3}(?:json)?\s*/i,"").replace(/\s*\x60{3}$/,"");
    const brief: unknown = JSON.parse(cleaned);
    if (!brief || typeof brief !== "object" || Object.keys(brief).length !== Object.keys(fields).length) return;
    const values = brief as Record<string, unknown>;
    if (Object.entries(fields).every(([name,max]) => {
      const value = values[name];
      return Object.hasOwn(values,name) && typeof value === "string" && value.trim().length >= 12 && value.length <= max;
    })) return brief;
  } catch {
    return undefined;
  }
}
