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
  ])("does not fire on: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).toBeNull();
  });
});
