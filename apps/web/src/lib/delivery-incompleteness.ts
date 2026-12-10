/**
 * Agent-declared incompleteness (cycle 112, 2026-12-09).
 *
 * The bridge delivery check verifies the workspace the agent left
 * behind — it cannot verify that the workspace is the deliverable
 * the user asked for. Battery restart build 2 made the gap
 * concrete: the project keeps a src/ → site/ structure, the agent
 * edited the source and the served assets but never regenerated
 * the served page, so the requested section never reached the
 * preview. A new version was still promoted (the pipeline had
 * faithfully delivered the workspace) and the run closed as a
 * success — while the agent's own closing summary said, in plain
 * words, that the section "isn't in the preview yet", that "the
 * preview was not rebuilt", and listed the steps still needed to
 * finish.
 *
 * This detector reads that closing summary for EXPLICIT
 * declarations that the requested work is not delivered. It is
 * deliberately conservative: a false positive sends finished work
 * back for another agent pass, so every pattern names the
 * deliverable itself (the preview, the served page, finishing the
 * work) in an unambiguous unfinished form. Advisory caveats agents
 * routinely and correctly attach to SUCCESSFUL summaries — sample
 * business details to replace with real ones, placeholder contact
 * information, a form that only works in the browser until a
 * backend is connected, invented quotes, "the site is not deployed
 * yet" (Orba delivers a preview, not public hosting) — match
 * nothing here, and the unit tests pin those negatives.
 */

export interface DeclaredIncompleteness {
  /** The exact substring of the summary that matched. */
  phrase: string;
  /** The summary sentences that carry a declaration, in order —
   * the continuation prompt quotes them back to the agent as its
   * own remaining-steps list. */
  sentences: string[];
}

const PATTERNS: readonly RegExp[] = [
  // The change is not in the preview: "the section isn't in the
  // preview yet", "the new section is not in the preview".
  /\bisn['’]t in the preview\b/i,
  /\bnot in the preview\b/i,
  // The served page/preview was never rebuilt from the source:
  // "the preview was not rebuilt", "the page wasn't rebuilt".
  /\bwas not rebuilt\b/i,
  /\bwasn['’]t rebuilt\b/i,
  /\bhas not been rebuilt\b/i,
  /\bhasn['’]t been rebuilt\b/i,
  // Not live, stated as the deliverable's own state: "the section
  // is not live yet". (Bare "not deployed yet" is NOT a pattern:
  // successful summaries say it about public hosting, which Orba
  // does not provide.)
  /\bnot live yet\b/i,
  // Work the summary itself says is still outstanding, in the
  // summary's own finishing vocabulary.
  /\bstill needs? to\b/i,
  /\bremains to be done\b/i,
  /\bneeded to finish\b/i,
  /\bsteps? (?:are |is )?(?:still )?required to finish\b/i,
  // The change exists somewhere but is not what the preview shows.
  /\bnot (?:yet )?reflected in the preview\b/i,
  /\bdoes not (?:yet )?appear in the preview\b/i,
  /\bnot (?:yet )?visible in the preview\b/i,
];

function splitSentences(summary: string): string[] {
  return summary
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/**
 * Examine an agent's closing summary for an explicit declaration
 * that the requested work is not delivered. Returns the first
 * matched phrase plus every sentence carrying a declaration, or
 * null when the summary declares nothing unfinished. Applied ONLY
 * to the closing summary (never to working narration), and the
 * caller additionally gates on a project delivery/review existing
 * for the run.
 */
export function detectDeclaredIncompleteness(summary: string): DeclaredIncompleteness | null {
  if (!summary || !summary.trim()) return null;
  const sentences = splitSentences(summary);
  const declaring: string[] = [];
  let phrase: string | null = null;
  for (const sentence of sentences) {
    for (const pattern of PATTERNS) {
      const match = pattern.exec(sentence);
      if (match) {
        declaring.push(sentence);
        phrase ??= match[0];
        break;
      }
    }
  }
  if (phrase === null) return null;
  return { phrase, sentences: declaring };
}
