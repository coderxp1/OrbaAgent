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
 *
 * Cycle 116 (battery attempt 4, build 2, 2026-12-10) added the
 * plain first-person and whole-deliverable forms — "I didn't
 * finish the website", "what exists is incomplete" — after a run
 * stopped mid-build and its wrap-up said exactly that, in words
 * none of the cycle-112 patterns matched. The same wrap-up's
 * third declaration, "none of it is published", was deliberately
 * NOT added, and neither was the rest of the published family
 * ("nothing is published", "not published yet"): those words are
 * also the routine hosting caveat on DELIVERED previews ("nothing
 * has been published yet" — to a public domain; the panel's
 * Published badge is the delivery), and no pattern can separate
 * the two senses. That incident shape does not need the prose
 * signal: its review errored and recorded a delivery failure
 * against the run's own unpublished verified dispatch, and the
 * repair continuation now keys on exactly that (cycle 116, chat
 * route delivery-engagement test).
 *
 * Cycle 117 (battery attempt 5, build 5, Viña Altamira,
 * 2026-12-10) added the in-page behaviour family. That build was
 * complete and promoted, but the agent's own closing summary
 * enumerated five unfinished items INSIDE the delivered page: a
 * reservation form with no handler (pressing submit just reloads
 * the page), a second form with no handler, "Book" buttons not
 * wired to pre-select an experience, a footer year not filled
 * in, and no final visual check performed. Every earlier pattern
 * names the deliverable's presence in the preview, not the
 * behaviour of elements within the page, so nothing fired. The
 * new patterns are scoped to in-page behaviour — an element the
 * summary declares does nothing when used, or a verification
 * step the summary declares skipped. Standalone "not connected"
 * is deliberately NOT a pattern, for the same reason as the
 * published family: the words are identical in the accepted
 * back-end caveat ("the form is not connected to a receiver",
 * where the form still validates and responds in the browser).
 * The separable in-page senses — no handler, not wired to an
 * in-page action, does nothing, just reloads — are what the
 * patterns name.
 *
 * Cycle 118 (battery attempt 6, build 3, Kissa Sora,
 * 2026-12-10) added the verification-gap family. That build was
 * complete and promoted, and its closing summary declared its
 * own VERIFICATION unfinished instead: the final test run
 * "stopped with an error after the time-slot step", so form
 * submission, the confirmation and navigation from the final
 * version "were never tested"; and the agent "could not
 * visually inspect the photos" itself — "only automated checks
 * ran". Cycle 117's visual-check patterns are scoped to
 * layout/width subjects, and no family covered untested
 * interactions, so nothing fired. The new patterns name the
 * verification gap itself: a named interaction or flow declared
 * untested, a test or verification run declared stopped,
 * errored or failed, a visual inspection declared not done,
 * and automated checks declared as the only verification that
 * ran. The tested-negation shapes are scoped the way the
 * incident scopes them — "never tested" outright, first-person
 * test negations, and "not tested" only behind a named
 * in-deliverable subject — because the bare third-person form
 * is also the accepted caveat about things outside the
 * deliverable ("the live booking service was not tested
 * because it doesn't exist yet"), which must not fire.
 *
 * Cycle 120 (battery attempt 8, build 2, Zahnarztpraxis Isar,
 * 2026-12-10) added the plan-ending family — in a SEPARATE
 * detector below, because its scope is the opposite of the
 * sentence-scanning patterns above: only the closing's FINAL
 * sentence counts. That build delivered fully (the repair loop
 * had already recovered a favicon refusal inside the run), but
 * its closing text ended on a forward-looking plan — "Next I'll
 * check that the fonts are wired in, then render the page at
 * three widths to test the layout." — and the announced checks
 * never ran inside the run. No earlier family could see it: the
 * sentence is complete and punctuated, so cycle 119's
 * truncation classifier correctly stays silent, and nothing
 * above names an intention as outstanding work. A closing that
 * ends on the agent's own future plan IS a declaration that
 * work remains — the agent says so itself, in future tense —
 * so it takes the same route as every declaration above: the
 * cycle-112 finish continuation, which sends the agent back to
 * DO the announced steps and verify, under the same shared
 * one-continuation budget and precedence. Per paul's explicit
 * directive it is never routed to the wrap-up: a plan-ending
 * must not be resolved by asking for a nicer summary of work
 * that was not done.
 *
 * Cycle 130 (battery attempt 14, build 1, Costa Azul,
 * 2026-12-11) added the refusal-to-call-it-finished family.
 * The A14-1 wrap-up — the closing cycle 129 routes through
 * these detectors — opened with "I can't call this finished.",
 * a plain first-person declaration that the delivered work is
 * not finished, in a form no earlier family names: not a
 * failure to finish (cycle 116), not the deliverable declared
 * incomplete, only the agent declining to call it finished.
 * The new patterns name exactly that refusal, plus the direct
 * whole-deliverable "is not finished" / "is unfinished" forms
 * the cycle-116 family left out (its "is incomplete" forms
 * already covered the sibling declarations). Both new shapes
 * are fenced by an end-of-predication lookahead: the
 * adjective must close the clause (sentence end, "yet", or a
 * subordinate continuation), because with a noun after it the
 * same words are the praise construction — "I can't call this
 * finished product anything less than stunning" is a
 * compliment about delivered work — and because "is not
 * finished" followed by a verb ("the page is not finished
 * loading in the screenshot tool") is a runtime caveat, not a
 * declaration about the deliverable.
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
  // First-person declarations that the work itself was not
  // finished: "I didn't finish the Zahnarztpraxis Isar website",
  // "I could not finish the booking page". Subject-scoped on
  // purpose: a subsystem failing to finish ("the form did not
  // finish sending in the browser test, because no mail server
  // is connected") is a caveat about that subsystem on a
  // delivered site, not a declaration about the deliverable.
  /\b(?:i|we) (?:didn['’]t|did not|couldn['’]t|could not) finish\b/i,
  // The deliverable as a whole declared incomplete: "the website
  // is still incomplete", "what exists is incomplete". Scoped to
  // whole-deliverable subjects: "the practice address is
  // incomplete in the sample data" is a data caveat and must not
  // fire (pinned in the tests).
  /\b(?:site|website|page|build|work) is (?:still )?incomplete\b/i,
  /\bwhat exists is incomplete\b/i,
  // Cycle 130: the refusal to call the deliverable finished:
  // "I can't call this finished", "I cannot call it done",
  // "I can't call the site finished" (battery attempt 14
  // build 1's wrap-up opened with the first of these, and no
  // earlier family could see it). The lookahead requires the
  // adjective to END the predication — sentence punctuation,
  // end of text, "yet", or a subordinate continuation
  // (because/since/as/while/until/when/and) — because the
  // praise construction puts a noun there instead: "I can't
  // call this finished product anything less than stunning"
  // is a compliment about delivered work and must not fire
  // (pinned in the tests). Third-person subjects do not
  // match ("the client said they can't call this finished"
  // is a report about someone else); a first-person
  // declaration matches wherever it stands in the closing,
  // the same convention as the cycle-116 finish family.
  /\b(?:i|we) (?:can['’]t|cannot|can not|couldn['’]t|could not)(?: (?:honestly|really|truly|yet))? call (?:this|it|the site|the website|the page|the work|the build) (?:finished|complete|done)(?=(?:\s*(?:[.!?,;:—–()\]"”']|$))|(?:\s+(?:yet|because|since|as|while|until|when|and)\b))/i,
  // Cycle 130: the direct whole-deliverable not-finished
  // forms the cycle-116 family left out (it has only the
  // "is incomplete" variants): "the site is not finished
  // yet", "the website is not finished", "the page isn't
  // finished", "the build is unfinished". Same subjects,
  // same end-of-predication fence: "the page is not finished
  // loading" names a runtime still working, not the
  // deliverable, and matches nothing (pinned in the tests).
  // "Is not done" is deliberately NOT a form: "done" carries
  // idiomatic non-deliverable senses ("the work is not done
  // by hand") that "finished" does not.
  /\b(?:site|website|page|build|work) is (?:still )?(?:not (?:yet )?(?:finished|complete)|unfinished)(?=(?:\s*(?:[.!?,;:—–()\]"”']|$))|(?:\s+(?:yet|because|since|as|while|until|when|and)\b))/i,
  /\b(?:site|website|page|build|work) isn['’]t (?:finished|complete)(?=(?:\s*(?:[.!?,;:—–()\]"”']|$))|(?:\s+(?:yet|because|since|as|while|until|when|and)\b))/i,
  // Cycle 117: an in-page element declared to have no behaviour:
  // "the reservation form has no handler", "the form has no
  // submit handler", "the button doesn't have a click handler",
  // "no handler is attached to the form". A form that "needs no
  // handler" because it posts straight to a service does not
  // match — the pattern names the absence, not the exemption.
  /\bhas no (?:\w+ )?handler\b/i,
  /\bdoes(?:n['’]t| not) have a (?:\w+ )?handler\b/i,
  /\bno (?:\w+ )?handler (?:is|was) attached\b/i,
  // Cycle 117: a control declared unwired for an in-page action:
  // "the 'Book' buttons are not wired to pre-select an
  // experience", "the gallery tabs are not wired up yet". "Not
  // wired up TO <a service>" is the back-end caveat and is
  // excluded by the lookahead; "not wired to Stripe" names a
  // provider, not an in-page verb, and matches nothing here.
  /\bnot wired up\b(?! to\b)/i,
  /\bnot wired to (?:pre-?select|open|scroll|show|toggle|trigger|switch|select)\b/i,
  /\b(?:button|buttons|link|links|tab|tabs|menu|form) (?:is|are|was|were) not wired\b(?! up to\b| to\b)/i,
  // Cycle 117: an element declared to do nothing when used:
  // "clicking the reserve button does nothing". The "does
  // nothing but …" idiom describes a working element's single
  // job and is excluded.
  /\bdoes nothing\b(?! but\b)/i,
  /\bdoes not do anything\b/i,
  // Cycle 117: a submit whose whole effect is a reload:
  // "pressing 'Send reservation request' just reloads the page".
  /\bjust reloads the page\b/i,
  /\bmerely reloads the page\b/i,
  // Cycle 117: a dynamic field the page was supposed to fill:
  // "the footer year is not filled in", "the copyright year was
  // left blank".
  /\bnot filled in\b/i,
  /\bleft blank\b/i,
  // Cycle 117: the agent's own verification step declared
  // skipped: "I did no final visual check", "no final visual
  // check was performed", "I didn't check the layout at mobile
  // widths". Scoped to layout/width subjects — "I didn't check
  // the prices" is a different admission and matches nothing.
  /\bdid no (?:final )?(?:visual )?check\b/i,
  /\bno (?:final )?(?:visual )?check was (?:done|performed|run)\b/i,
  /\b(?:didn['’]t|did not) check [^.]{0,60}\b(?:widths?|layouts?|mobile|tablet|desktop)\b/i,
  // Cycle 118: an interaction or flow declared never tested:
  // "form submission, the confirmation and navigation from the
  // final version were never tested". "Never" is the agent's
  // own emphatic form and is matched outright.
  /\bnever (?:been )?tested\b/i,
  // Cycle 118: the agent's own test step declared skipped, in
  // the first-person process voice (any subject) and in the
  // plain couldn't/could-not form: "I didn't test the booking
  // form", "we could not test the confirmation step".
  /\b(?:couldn['’]t|could not) test\b/i,
  /\b(?:didn['’]t|did not) test\b/i,
  // Cycle 118: "not tested" behind a named in-deliverable
  // subject only: "the form submission was not tested",
  // "navigation wasn't tested after the last change". The bare
  // form is deliberately NOT a pattern — it is identical in the
  // accepted caveat about things outside the deliverable ("the
  // live booking service was not tested because it doesn't
  // exist yet"), and no subject-free pattern can separate the
  // two senses.
  /\b(?:form submission|submission|confirmation|navigation|checkout|sign[- ]?up|booking form|contact form|the form|the booking flow|the final version) (?:was|were|has been|have been|is|are) not tested\b/i,
  /\b(?:form submission|submission|confirmation|navigation|checkout|sign[- ]?up|booking form|contact form|the form|the booking flow|the final version) (?:wasn['’]t|weren['’]t) tested\b/i,
  // Cycle 133 (Costa Azul re-proof #3, 2026-12-12): the same
  // cycle-118 senses in the perfect aspect, which the family
  // missed. The re-proof's closing claimed the site complete
  // and admitted, in the same breath, "I haven't tested it in a
  // browser" — and nothing fired: the first-person forms above
  // enumerate only the simple past and the modal (didn't /
  // did not / couldn't / could not test), the emphatic form
  // requires "never tested", and the passive forms require a
  // named subject in the simple past. The perfect forms below
  // mirror the family's two separable scopes exactly: the
  // agent's own test step in the first person (any subject, as
  // above), and the named in-deliverable subjects in the
  // passive. A subject-free third-person perfect ("the site
  // hasn't been tested") stays out, for the cycle-118 reason:
  // the bare third-person form cannot be separated from the
  // accepted caveat about things outside the deliverable.
  /\b(?:i|we) (?:haven['’]t|have not) tested\b/i,
  /\b(?:form submission|submission|confirmation|navigation|checkout|sign[- ]?up|booking form|contact form|the form|the booking flow|the final version) (?:hasn['’]t|haven['’]t|has not|have not) been tested\b/i,
  // Cycle 118: the verification run itself declared broken:
  // "the final test run stopped with an error after the
  // time-slot step", "the test run errored", "the verification
  // run failed". Scoped to test/verification runs — a build or
  // a server stopping is a different admission.
  /\b(?:test|verification) run (?:stopped|errored|failed|aborted|crashed)\b/i,
  /\b(?:tests?|checks|verification) errored\b/i,
  /\b(?:test|tests|testing|checks?|verification) [^.]{0,24}stopped with an error\b/i,
  // Cycle 118: a visual inspection declared not done, for ANY
  // subject (cycle 117's check patterns are scoped to
  // layout/width subjects): "I could not visually inspect the
  // photos", "I did not visually inspect the final page".
  /\b(?:couldn['’]t|could not|didn['’]t|did not|was unable to|were unable to|unable to) visually inspect\b/i,
  // Cycle 118: automated checks declared as the ONLY
  // verification that ran, stated in place of looking at the
  // result: "only automated checks ran on them". (An
  // affirmative report that automated checks ran as part of
  // the work — without "only" — matches nothing.)
  /\bonly automated (?:checks|tests|testing)\b/i,
  // Stability backlog (battery attempt 9 build 1, watch item):
  // a change the agent itself says did not save. "My last
  // small change did not save when I tried to write it. That
  // script might not have saved." No family could see either
  // sentence — cycle 121 was expected to widen the detector
  // for this shape and its landed scope covered the final
  // completion pass instead. The first-person form is scoped
  // to a deliverable object within the same clause ("I didn't
  // save the updated script"), so an aside about something
  // else ("I did not save any money by self-hosting") stays
  // silent; the subject form names the write itself; the
  // modal form requires the deliverable noun or pronoun
  // directly before the modal, so "your browser might not
  // have saved your password" (a caveat about the visitor's
  // browser) matches nothing.
  /\b(?:i|we) (?:didn['’]t|did not|couldn['’]t|could not) save (?:the |my |that |this |any )?[^.]{0,30}\b(?:file|changes?|edits?|update|script|page|site|version|work)\b/i,
  /\b(?:the )?(?:change|edit|update|file|script) (?:didn['’]t|did not) save\b/i,
  /\b(?:script|file|change|edit|update|it|that|this) (?:might|may) not have saved\b/i,
  // Stability backlog (battery attempt 9 build 1, watch item):
  // the width check declared not run, in the load/open/render
  // voice: "I have not loaded the page at multiple widths to
  // look at the layout." Cycle 117's check family is scoped
  // to the verb "check" and cycle 118's to visual inspection,
  // so this phrasing matched nothing and no continuation
  // fired (Part B, a separate run, ran the widths). Scoped to
  // width/viewport subjects like the cycle-117 family, and
  // fenced against the accepted method-substitution caveat:
  // a sentence that names the substitute measurement ("checked
  // by measuring") is the accepted family and stays silent —
  // the guard looks only within the same sentence.
  /\b(?:didn['’]t|did not|haven['’]t|have not|hadn['’]t|had not|never) (?:load|loaded|open|opened|render|rendered|view|viewed) [^.]{0,60}\b(?:widths?|viewports?|mobile|tablet|desktop)\b(?![^.]*\b(?:by measuring|measured)\b)/i,
];

/**
 * Cycle 131 (battery attempt 14, Costa Azul re-proof): the
 * lost-write family. The re-proof run's agent stated in its
 * working narration that stylesheet patches were "lost", that
 * "one write clobbered the others", and (Part B, of Part A) that
 * most of the stylesheet "had never saved" — and the delivered
 * stylesheet proved it: the responsive rules never reached the
 * published file. No family could see any of those sentences:
 * the backlog not-saved family requires a did-not-save or
 * might-not-have-saved form, and nothing anywhere named a write
 * being LOST or CLOBBERED, or content that NEVER saved.
 *
 * These patterns name exactly the loss, in the same conservative
 * style as the families above: a write/edit/patch subject with a
 * lost-or-clobbered verb, or a deliverable subject that never
 * saved/was never written. "Overwritten" is deliberately NOT a
 * verb here — overwriting an output file is a routine build
 * step ("the build overwrote dist/styles.css with the new
 * version") and the word carries no loss. The family is shared:
 * it is part of PATTERNS (judged on closing summaries) and is
 * also what detectLostWriteDeclarations scans WORKING
 * NARRATION for, because a lost-write admission is a factual
 * claim about write integrity wherever the agent makes it —
 * unlike plans and summaries, it does not become true or false
 * by being repeated in the closing.
 */
export const LOST_WRITE_PATTERNS: readonly RegExp[] = [
  // "The stylesheet patches were lost", "the edits got
  // clobbered", "one write clobbered the others".
  /\b(?:patches?|edits?|changes?|writes?|updates?|work) (?:was|were|got) (?:lost|clobbered)\b/i,
  /\bwrites? clobbered\b/i,
  // "Most of the stylesheet had never saved", "the changes
  // never saved", "the file was never written".
  /\b(?:the )?(?:stylesheet|file|changes?|edits?|patches?|updates?|work) (?:had )?never (?:been )?(?:saved|written|applied)\b/i,
  // First person, deliverable-scoped like the backlog
  // not-saved family: "I lost the updated stylesheet",
  // "I clobbered the file".
  /\b(?:i|we) (?:lost|clobbered) (?:the |my |that |this |some )?[^.]{0,30}\b(?:file|changes?|edits?|patches?|updates?|stylesheet|work)\b/i,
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
function collectDeclarations(
  text: string,
  patterns: readonly RegExp[],
): DeclaredIncompleteness | null {
  if (!text || !text.trim()) return null;
  const sentences = splitSentences(text);
  const declaring: string[] = [];
  let phrase: string | null = null;
  for (const sentence of sentences) {
    for (const pattern of patterns) {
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

export function detectDeclaredIncompleteness(summary: string): DeclaredIncompleteness | null {
  // The lost-write family (cycle 131, declared below) is part
  // of the closing judgment too: a closing that reports its own
  // writes as lost declares the delivery incomplete in the
  // plainest terms there are.
  return collectDeclarations(summary, [...PATTERNS, ...LOST_WRITE_PATTERNS]);
}

/**
 * Cycle 131: scan a run's WORKING NARRATION (everything before
 * the closing segment) for a lost-write admission. Every other
 * detector in this module judges only the closing summary, by
 * design — narration is full of plans, caveats and mid-work
 * states that later steps resolve. A lost-write admission is
 * the exception: it states that content the run believes it
 * wrote is not in the workspace, and the closing summary
 * routinely omits it (the Costa Azul re-proof's closing never
 * mentioned the lost stylesheet patches at all). The caller
 * routes a hit through the same finish continuation as a
 * closing declaration — the agent is sent back to verify, with
 * the tools, that the content it reported lost is actually in
 * the served files, and to restore it where it is not — so a
 * loss the agent did in fact recover from costs one
 * verification pass, while a loss it never recovered from can
 * no longer close as an unqualified success.
 */
export function detectLostWriteDeclarations(narration: string): DeclaredIncompleteness | null {
  return collectDeclarations(narration, LOST_WRITE_PATTERNS);
}

/**
 * Cycle 120 plan-ending patterns: a closing's FINAL sentence in
 * the first person, future or immediate-intent form, announcing
 * the agent's own next step of this same run. The openers are
 * the plan-announcing ones — a sentence that merely contains a
 * future verb mid-text is not a plan-ending (see the negatives
 * pinned in the tests: user-addressed plans, conditional
 * offers, and future mentions followed by a delivered final
 * statement all match nothing). First-person singular only:
 * "we" forms are excluded as the conservative default.
 */
const PLAN_ENDING_PATTERNS: readonly RegExp[] = [
  // "Next I'll…", "Now I'll…", "Then I'll…", "After that
  // I'll…", "Next I will…" — the incident's own shape.
  /^(?:next|now|then|after that)\s*,?\s+(?:i['’]ll|i will)\b/i,
  // "Now I need to…", "Next I have to…" — the agent's own
  // outstanding obligation, announced in place of a summary.
  /^(?:next|now|then)\s*,?\s+i\s+(?:need to|have to)\b/i,
  // "I'll now check…", "I will then render…" — the same plan
  // with the time word after the verb.
  /^(?:i['’]ll|i will)\s+(?:now|next|then)\b/i,
  // German: "Als Nächstes werde ich…", "Jetzt werde ich…".
  /^als nächstes\s+werde ich\b/i,
  /^jetzt\s+werde ich\b/i,
  // German verb-second with "noch": "Jetzt prüfe ich noch…",
  // "Jetzt sehe ich mir noch … an" — present tense, but in
  // final position it announces work that has not started.
  /^jetzt\s+\S+\s+ich\s+(?:\S+\s+)?noch\b/i,
  // Cycle 125: the subject-less gerund plan form — "Now
  // assembling the site and removing the parts/ scratch
  // folder." (battery attempt 13 build 7). No first-person
  // future verb at all: a sentence-initial Now/Next/Then
  // plus a work verb in the -ing form announces the agent's
  // own next step of this run just as plainly. The verb
  // list is deliberately NARROW — only verbs naming the
  // agent's own build work — so a present-tense report
  // about the finished site ("Now showing the finished
  // site in the preview.") stays a negative: "showing" is
  // not the agent announcing its next step, and it is not
  // in the list (pinned in the tests).
  /^(?:now|next|then)\s*,?\s+(?:assembling|building|creating|writing|adding|removing|generating|checking|verifying|rendering|finishing|completing)\b/i,
];

/**
 * The impersonal plan opener (stability backlog, battery
 * attempt 12 build 1): "The next step is to load the page at
 * phone, tablet and desktop widths." No first-person verb at
 * all — the step is announced as the run's own next action.
 * The verb list is the agent's own build/verification work,
 * the same discipline as the gerund family: "The next step is
 * to choose your domain" names the USER's step (and carries
 * "your", which the caller also guards on) and stays a
 * negative, as does "the next step is to enjoy the site".
 */
const IMPERSONAL_PLAN_PATTERN =
  /^(?:the\s+)?next step is to\s+(?:load|open|check|test|render|verify|run|build|assemble|finish|complete|add|fix|write|create|generate|remove|inspect|review|wire|configure)\b/i;

/**
 * Judge ONE sentence as a plan announcement of this run's own
 * remaining work; returns the matched opener or null. Used for
 * the closing's final sentence and — under the follower guard
 * in detectPlanEndingClosing — for the second-to-last.
 */
function matchPlanSentence(candidate: string): string | null {
  for (const pattern of PLAN_ENDING_PATTERNS) {
    const match = pattern.exec(candidate);
    if (match) return match[0];
  }
  // Cycle 121: the bare first-person future opener — "I'll
  // inject a measurement script into temporary copies and read
  // the results at three widths." (battery attempt 9 build 2,
  // Part B, run_9661474b). The openers above all require a time
  // word (next/now/then) beside the future verb; this shape has
  // none, so no detector fired and the run — delivery reviewed
  // and published — closed with no summary at all: no
  // continuation, no wrap-up, no note. A closing's final
  // sentence that opens "I'll / I will" announces the agent's
  // own next step by construction: a report of finished work
  // is past tense. The one shape that is NOT an announced step
  // is the user-conditional offer ("I'll happily adjust the
  // colours if you'd like changes"), which stays a negative.
  if (!/\bif you\b/i.test(candidate)) {
    const bare = /^(?:i['’]ll|i will)\s+\S+/i.exec(candidate);
    if (bare) return bare[0];
  }
  // The impersonal opener announces the agent's step; a
  // sentence carrying "you/your" assigns the step to the user
  // instead and is not this run's outstanding work.
  if (!/\byou(?:r|rs|rself)?\b/i.test(candidate)) {
    const impersonal = IMPERSONAL_PLAN_PATTERN.exec(candidate);
    if (impersonal) return impersonal[0];
  }
  return null;
}

/**
 * A sentence that REPORTS delivered results. When such a
 * sentence follows a plan-shaped one, the closing as a whole
 * is a delivered summary with a plan mentioned on the way —
 * the pinned negative family — not a plan-ending.
 */
const DELIVERED_FOLLOWER_PATTERN =
  /\b(?:published|promoted|verified|delivered|completed|passed|confirmed|checked|tested|current preview|(?:is|are|was|were) complete)\b/i;

/**
 * Examine a closing summary for a plan-ending: its final
 * sentence announces, in the first person, work of this run
 * that has not been done yet. Returns the matched opener plus
 * the plan sentence (the continuation prompt quotes it back
 * as the remaining-steps list), or null.
 *
 * The final sentence is judged first, exactly as cycles
 * 120/121/125 shaped it. Stability backlog (battery attempt
 * 12 build 1): the incident closing put the plan sentence
 * SECOND-to-last — "The next step is to load the page at
 * phone, tablet and desktop widths." — with the final
 * sentence giving its rationale, and the final-sentence-only
 * judge saw nothing. So when the final sentence is not itself
 * a plan, the second-to-last is judged too, under two
 * guards that keep the pinned negatives pinned: the follower
 * must be short (a rationale, not a delivered report) and
 * must not itself report delivered results (see
 * DELIVERED_FOLLOWER_PATTERN). A plan buried deeper in the
 * summary is never judged — attempt 12 build 3's mid-summary
 * plan whose checks were then reported done stays a negative
 * twice over (position and follower).
 *
 * The second-to-last judgment also requires the closing to
 * END COMPLETE (terminal punctuation). A truncated closing's
 * final fragment is not a rationale follower — it is a
 * sentence cut off mid-word (cycle 124's resumed-run shape:
 * "…Now I'll write the privacy policy in sections. That
 * command was over th") — and truncated closings belong to
 * the wrap-up path, not to a finish continuation: the plan
 * sentence inside them is judged again if the wrap-up's own
 * closing repeats it.
 */
export function detectPlanEndingClosing(summary: string): DeclaredIncompleteness | null {
  if (!summary || !summary.trim()) return null;
  const sentences = splitSentences(summary);
  const last = sentences.at(-1);
  if (!last) return null;
  // A final list item is judged on its text, not its marker.
  const candidate = last.replace(/^(?:[-*+•]|\d{1,3}[.)])\s+/, "");
  const phrase = matchPlanSentence(candidate);
  if (phrase) return { phrase, sentences: [last] };
  if (sentences.length >= 2 && /[.!?…]["'”’)]?\s*$/.test(summary.trim())) {
    const planRaw = sentences.at(-2)!;
    const planCandidate = planRaw.replace(/^(?:[-*+•]|\d{1,3}[.)])\s+/, "");
    const planPhrase = matchPlanSentence(planCandidate);
    if (
      planPhrase &&
      candidate.length <= 200 &&
      !DELIVERED_FOLLOWER_PATTERN.test(candidate)
    ) {
      return { phrase: planPhrase, sentences: [planRaw] };
    }
  }
  return null;
}
