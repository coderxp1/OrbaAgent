import { describe, expect, it } from "vitest";
import { detectDeclaredIncompleteness } from "./delivery-incompleteness";

// Cycle 112: a run must not close as an unqualified success when
// the agent's own closing summary declares the requested work
// unfinished. The positives are the battery restart build 2
// incident's actual phrasings; the negatives are the advisory
// caveats the battery's PASSING summaries routinely carry — a
// detector that fires on those would send finished work back.

describe("detectDeclaredIncompleteness — incident phrasings fire", () => {
  it("fires on the incident's composite summary and quotes its sentences", () => {
    const summary =
      "The appointment-request section is built in the source files, but it isn't in the preview yet. " +
      "The preview was not rebuilt from the updated source. " +
      "Three steps are needed to finish: rebuild the page from the updated source, add the new script, and check the result.";
    const found = detectDeclaredIncompleteness(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase.toLowerCase()).toContain("in the preview");
    expect(found?.sentences).toHaveLength(3);
    expect(found?.sentences[0]).toContain("isn't in the preview yet");
    expect(found?.sentences[1]).toContain("was not rebuilt");
    expect(found?.sentences[2]).toContain("needed to finish");
  });

  it.each([
    "The new section is not in the preview.",
    "The section isn’t in the preview yet.", // curly apostrophe
    "The page wasn't rebuilt after the source edit.",
    "The updated page has not been rebuilt.",
    "The change is not live yet.",
    "The served page still needs to be regenerated from the source.",
    "Wiring the form into the page remains to be done.",
    "Two more steps are required to finish the update.",
    "The change is not reflected in the preview.",
    "The new gallery does not appear in the preview.",
    "The added section is not visible in the preview.",
  ])("fires on: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).not.toBeNull();
  });

  it("fires on the cycle-116 incident's wrap-up and quotes its declaring sentences", () => {
    // Battery attempt 4 build 2 (2026-12-10): the agent stopped
    // mid-build; the wrap-up it was asked for said exactly this.
    // The third sentence's "none of it is published" is
    // deliberately NOT a pattern (the published family is
    // excluded — see the negatives), so only the first two
    // sentences are quoted.
    const summary =
      "I didn't finish the Zahnarztpraxis Isar website. " +
      "What exists is incomplete, and none of it is published.";
    const found = detectDeclaredIncompleteness(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase.toLowerCase()).toContain("didn't finish");
    expect(found?.sentences).toHaveLength(2);
    expect(found?.sentences[0]).toContain("didn't finish");
    expect(found?.sentences[1]).toContain("What exists is incomplete");
  });

  it.each([
    "The website is still incomplete: the gallery and the price list are missing.",
    "The site is incomplete — index.html is only a stub with the title and meta tags.",
    "I could not finish the booking page, so the form is not wired up.",
    "We didn't finish the migration of the old pages.",
  ])("fires on: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).not.toBeNull();
  });

  it("collects only the declaring sentences from a mixed summary", () => {
    const summary =
      "The clinic site is complete: treatments, team, prices and FAQ are all in place. " +
      "One part is missing, though: the appointment section isn't in the preview yet. " +
      "Everything else checks out at desktop, tablet and mobile widths.";
    const found = detectDeclaredIncompleteness(summary);
    expect(found?.sentences).toEqual([
      "One part is missing, though: the appointment section isn't in the preview yet.",
    ]);
  });

  it("returns null for an empty or blank summary", () => {
    expect(detectDeclaredIncompleteness("")).toBeNull();
    expect(detectDeclaredIncompleteness("   \n ")).toBeNull();
  });
});

describe("detectDeclaredIncompleteness — advisory caveats never fire", () => {
  it.each([
    // The exact negative cases from the battery summaries.
    "Business details are samples to replace with real ones before launch: address, phone, email and hours are examples I made up.",
    "The form works in the browser only until connected to a booking service; after validation it opens the visitor's email app.",
    "The three quotes are written examples from made-up students; swap in real, permitted quotes when you have them.",
    // Other caveats from passing battery summaries.
    "The site is not deployed yet; it is delivered as a preview in your project panel.",
    "Placeholder contact details should be replaced: hello@barkandbloom.example and (512) 555-0142 are fictional.",
    "That cleanup needed approval, so it was left in place; the original full-size images can be deleted whenever you say so.",
    "Public hosting is not confirmed: the hosting check did not run, so the site is not on a public web address yet.",
    "Taking payments would need Shopify or Stripe plus account details.",
    "The rating figure, bios, prices and contact details should be checked before real use.",
    "Everything is delivered: the new section is in the preview, the accent color is updated, and the version was promoted.",
    // Cycle 116: the published family in its hosting sense — the
    // same words the attempt-4 wrap-up used about the preview are
    // the routine caveat about public hosting on a delivered
    // preview, and no pattern may fire on them.
    "Nothing has been published yet: the site is not on a public domain, and the preview in your project panel is the delivered version.",
    "The site is not published to a public web address yet; hosting is a separate step whenever you want it.",
    // Cycle 116: a subsystem failing to finish is a caveat about
    // that subsystem, not a declaration about the deliverable.
    "The form did not finish sending in the browser test because no mail server is connected; the site itself is complete and in the preview.",
    // Cycle 116: a data caveat with a non-deliverable subject.
    "The practice address is incomplete in the sample data; replace it with the real address before launch.",
  ])("does not fire on: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).toBeNull();
  });
});
