export type SkillMetadata = {
  id: string;
  name: string;
  description: string;
  version: number;
  ownership: "personal" | "system";
};

const stop = new Set("about and are build called create design development for from generate help include into make need page please project professional skill task the this use using want website with work".split(" "));
function keywords(text: string) {
  return new Set((text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []).filter(word => !stop.has(word)));
}

/** Discover from metadata before fetching any instructions. Explicit requests use $skill-name. */
export function selectRegisteredSkills<T extends SkillMetadata>(prompt: string, skills: readonly T[]): T[] {
  const explicit = new Set(Array.from(prompt.matchAll(/\$([a-z0-9]+(?:-[a-z0-9]+)*)\b/g), match => match[1]));
  const words = keywords(prompt);
  const ranked = skills.map(skill => {
    const named = explicit.has(skill.name) || (skill.name.includes("-") && words.size > 0 &&
      (" " + prompt.toLowerCase().replace(/[^a-z0-9-]+/g," ") + " ").includes(" " + skill.name + " "));
    const nameMatches = [...keywords(skill.name)].filter(word => words.has(word)).length;
    const matches = [...keywords(skill.description)].filter(word => words.has(word)).length;
    return {skill, score:named ? 100 : explicit.size ? 0 : nameMatches * 4 + (matches >= 2 ? Math.min(matches,3) : 0)};
  }).filter(({score}) => score >= 2)
    .sort((a,b) => b.score-a.score || Number(b.skill.ownership==="personal")-Number(a.skill.ownership==="personal") ||
      a.skill.name.localeCompare(b.skill.name))
    .map(({skill}) => skill);
  return [
    ...ranked.filter(skill => skill.ownership === "personal").slice(0,1),
    ...ranked.filter(skill => skill.ownership === "system").slice(0,2),
  ];
}
