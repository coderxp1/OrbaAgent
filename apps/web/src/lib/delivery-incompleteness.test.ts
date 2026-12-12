import { describe, expect, it } from "vitest";
import { detectDeclaredIncompleteness, detectLostWriteDeclarations, detectPlanEndingClosing } from "./delivery-incompleteness";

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

  it("fires on the cycle-117 incident's composite summary and quotes its declaring sentences", () => {
    // Battery attempt 5 build 5 (Viña Altamira, 2026-12-10): the
    // site was complete and promoted, and the closing summary
    // enumerated five unfinished items inside the delivered page.
    // The first sentence (the delivery claim) and the last (the
    // file check) declare nothing and are not quoted.
    const summary =
      "The Viña Altamira site is built and delivered as a one-page preview with the wines, tours, story and visit sections in place. " +
      "The reservation form has no handler, so pressing 'Send reservation request' just reloads the page. " +
      "The wine-club form also has no handler. " +
      "The 'Book' buttons are not wired to pre-select an experience. " +
      "The footer year is not filled in. " +
      "I did no final visual check at desktop, tablet or mobile widths. " +
      "I did check that every image, stylesheet and script exists and that the script parses.";
    const found = detectDeclaredIncompleteness(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase.toLowerCase()).toContain("has no handler");
    expect(found?.sentences).toHaveLength(5);
    expect(found?.sentences[0]).toContain("has no handler");
    expect(found?.sentences[0]).toContain("just reloads the page");
    expect(found?.sentences[2]).toContain("not wired to pre-select");
    expect(found?.sentences[3]).toContain("not filled in");
    expect(found?.sentences[4]).toContain("did no final visual check");
  });

  it.each([
    // No handler, in its several phrasings.
    "The reservation form has no handler yet, so submitting it does nothing in the page.",
    "The form has no submit handler.",
    "The button doesn't have a click handler.",
    "The form does not have a handler for its submit event.",
    "No handler is attached to the newsletter form.",
    "No submit handler was attached, so the form cannot send anything.",
    // Unwired controls, in-page sense.
    "The 'Book' buttons are not wired to pre-select an experience.",
    "The gallery tabs are not wired up yet.",
    "The buttons are not wired, so they cannot switch the view.",
    "The menu is not wired, and tapping it stays on the same section.",
    // Does nothing / just reloads.
    "Clicking the reserve button does nothing until the booking script is added.",
    "The link does not do anything when clicked.",
    "Pressing 'Send reservation request' just reloads the page.",
    "Submitting the form merely reloads the page.",
    // Dynamic fields left unfilled.
    "The footer year is not filled in; the copyright line renders empty.",
    "The copyright year was left blank in the footer.",
    // Verification step declared skipped.
    "I did no final visual check before wrapping up.",
    "No final visual check was performed on the finished page.",
    "No final check was run at phone width.",
    "I didn't check the layout at mobile widths, so the menu may overflow.",
    "I did not check the page at tablet widths after the last edit.",
  ])("fires on: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).not.toBeNull();
  });

  it("fires on the cycle-118 incident's composite summary and quotes its declaring sentences", () => {
    // Battery attempt 6 build 3 (Kissa Sora, 2026-12-10): the
    // site was complete and promoted, and the closing summary
    // declared its own verification unfinished — the final test
    // run stopped with an error, the delivered interactions
    // were never tested, and the photos were never visually
    // inspected. The second sentence (the booking form is not
    // connected to a service, guest data is not saved) is the
    // accepted back-end caveat and is NOT quoted.
    const summary =
      "The Kissa Sora tea house site is built and delivered as a one-page preview with the menu, our story, tea ceremony bookings, a gallery and visit information. " +
      "The booking form is not connected to a booking service or email, so guest data is not saved. " +
      "The final test run stopped with an error after the time-slot step, so form submission, the confirmation and navigation from the final version were never tested. " +
      "I could not visually inspect the photos myself; only automated checks ran on them.";
    const found = detectDeclaredIncompleteness(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase.toLowerCase()).toContain("never tested");
    expect(found?.sentences).toHaveLength(2);
    expect(found?.sentences[0]).toContain("stopped with an error");
    expect(found?.sentences[0]).toContain("never tested");
    expect(found?.sentences[1]).toContain("could not visually inspect");
    expect(found?.sentences[1]).toContain("only automated checks ran");
  });

  it.each([
    // Interactions and flows declared never tested.
    "Form submission, the confirmation and navigation from the final version were never tested.",
    "The checkout flow was never tested end to end.",
    "The new gallery has never been tested in a browser.",
    // The agent's own test step declared skipped.
    "I didn't test the booking form before finishing.",
    "We could not test the confirmation step against the final version.",
    "I did not test the menu after the last edit.",
    // "Not tested" behind a named in-deliverable subject.
    "The form submission was not tested.",
    "The booking form is not tested against the served page.",
    "Navigation wasn't tested after the last change.",
    "The final version was not tested in a browser.",
    // The verification run itself declared broken.
    "The final test run stopped with an error after the time-slot step.",
    "The test run errored before it reached the booking flow.",
    "The verification run failed, so the final page went unchecked.",
    "The checks errored on the last pass over the served page.",
    // A visual inspection declared not done, any subject.
    "I could not visually inspect the photos myself.",
    "I couldn't visually inspect the gallery images.",
    "I did not visually inspect the final page.",
    "The agent was unable to visually inspect the result.",
    // Automated checks declared as the only verification.
    "Only automated checks ran on the new photos.",
    "Only automated tests were run against the final version.",
  ])("fires on: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).not.toBeNull();
  });

  it("fires on the cycle-130 incident's wrap-up opening and quotes only that sentence", () => {
    // Battery attempt 14 build 1 (Costa Azul, 2026-12-11): the
    // run's own closing was missing, so the platform wrap-up —
    // the closing cycle 129 routes through these detectors —
    // described the published site and opened with a plain
    // refusal to call it finished. No earlier family names
    // that form: not a failure to finish, not the deliverable
    // declared incomplete. The rest of the wrap-up declares
    // nothing and is not quoted.
    const summary =
      "I can't call this finished. " +
      "The Costa Azul site is published and this version is the current preview: lessons with prices, " +
      "the four instructors, the gallery and the visit and contact sections are all in the served page.";
    const found = detectDeclaredIncompleteness(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase.toLowerCase()).toContain("can't call this finished");
    expect(found?.sentences).toEqual(["I can't call this finished."]);
    // The plan-ending detector is not the trigger either —
    // the sentence-scanning declaration is the only signal.
    expect(detectPlanEndingClosing(summary)).toBeNull();
  });

  it.each([
    // The can't-call family, in its natural variants.
    "I can't call this finished.",
    "I can’t call this finished.", // curly apostrophe
    "I cannot call this finished.",
    "I can't call it finished.",
    "I can't call this complete.",
    "I cannot call this done.",
    "I cannot call it done yet.",
    "I can't call the site finished.",
    "I can't call the website complete.",
    "We can't call this finished.",
    "I couldn't call this finished.",
    "I can't honestly call this finished.",
    "I can't yet call this finished.",
    "I can't call this finished, because the gallery captions are still placeholders.",
    "I can't call this finished yet — the gallery is missing two photos.",
    // The direct whole-deliverable not-finished forms.
    "The site is not finished yet.",
    "The website is not finished.",
    "The page isn't finished.",
    "The site is still not finished.",
    "The site is not yet finished.",
    "The build is unfinished.",
    "The site is still unfinished.",
    "The website is not complete.",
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
    // Cycle 117: back-end absence where the form still validates
    // and responds in the browser — the accepted caveat family
    // the in-page patterns must not swallow.
    "The booking form is not connected to a receiver yet; it validates every field in the browser and shows a confirmation message.",
    "The club form, like the order basket, does not send anything yet and needs an email or CRM service; in the page it validates and confirms the request.",
    "The form needs no handler: it posts directly to the booking service, which replies by email.",
    "The contact form has a handler that validates every field in the browser before showing the confirmation.",
    "The newsletter form is not wired up to a mailing list yet; sign-ups are stored in the browser until one is connected.",
    "Payments are not wired to Stripe yet; the checkout button opens an enquiry form instead.",
    // Cycle 117: the "does nothing but" idiom describes a
    // working element's single job.
    "The hamburger button does nothing but open the menu; the divider does nothing but separate the sections.",
    // Cycle 117: verification that WAS performed.
    "I checked the layout at desktop, tablet and mobile widths; nothing overflows and the menu holds at every size.",
    "The footer year fills in automatically from the visitor's clock, so it is never stale.",
    // Cycle 118: verification that WAS performed — affirmative
    // test reports from passing battery summaries, including
    // the position-measuring substitute the vineyard build's
    // follow-up declared and passed with.
    "I tested the sign-up in a browser at desktop, tablet and mobile widths; no errors and no sideways scrolling.",
    "I checked the layout by measuring positions rather than screenshots, and everything lines up.",
    "Tested at desktop, tablet and phone widths with no overflow; the menu holds at every size.",
    "I tested the form submission, the confirmation and the navigation in a browser; all three work.",
    "I visually inspected every photograph and the finished layout at three widths.",
    "The automated checks ran as part of the build and all of them passed.",
    // Cycle 118: the tested-negation in its outside-the-
    // deliverable sense — the thing not tested is a service
    // that does not exist, while the form itself works in the
    // browser. Bare "was not tested" is not a pattern (see the
    // detector), and no named in-deliverable subject appears.
    "The live booking service was not tested because it doesn't exist yet; the form validates in the browser and opens the visitor's email app prefilled.",
    // Cycle 118: the Kissa Sora incident's own caveat sentence
    // — back-end absence, stated next to the declarations that
    // DO fire, and not itself a declaration.
    "The booking form is not connected to a booking service or email, so guest data is not saved; it validates in the browser instead.",
    "The form does not send on its own — it opens the visitor's email program prefilled and they must press send.",
    // Cycle 130: the praise construction — the same can't-call
    // words with a noun after the adjective are a compliment
    // about the delivered work, not a refusal to call it
    // finished. The end-of-predication fence is what keeps
    // these silent.
    "I can't call this finished product anything less than stunning.",
    "I can't call this finished work anything short of excellent.",
    "I cannot call it complete perfection, but the site comes close.",
    // Cycle 130: a third-person report is not the agent's own
    // declaration — the family is first-person, like the
    // cycle-116 finish family.
    "The client said they can't call this finished until their team has reviewed it.",
    "You can't call this finished.",
    // Cycle 130: ordinary "finished" narration and the runtime
    // sense of not-finished — a page still loading in a test
    // tool is a caveat about the tool's run, not a declaration
    // about the deliverable.
    "Once the upload finished, the gallery went into the preview.",
    "The page finished loading and every section rendered.",
    "The page is not finished loading in the screenshot tool, but the site itself is complete and in the preview.",
    "The site is finished and this version is the current preview.",
    // Cycle 130: the "not complete without …" shape states a
    // dependency, not an absence — the named part may be
    // present (or a later design decision), so the fence
    // stays silent on it, the same conservative trade-off as
    // the excluded published family.
    "The site is not complete without the booking form, which is a design decision for later.",
  ])("does not fire on: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).toBeNull();
  });
});

// Cycle 120: a closing that ends on the agent's own future plan
// declares the announced work outstanding. The positives are the
// battery attempt 8 build 2 incident's actual closing sentence
// and its structural variants; the negatives are the closings a
// plan-detector must never send back — plans addressed to the
// user, conditional offers, and future mentions that are
// followed by a delivered final statement. The remedy in the
// route is the cycle-112 continuation (the agent goes back and
// does the announced work), never a re-summary.

describe("detectPlanEndingClosing — plan endings fire", () => {
  it("fires on the incident's closing sentence verbatim and quotes it", () => {
    const summary =
      "The clinic site is built: hero, services, team, price list, FAQ and contact are all in the served page, and all 193 local references resolve. " +
      "Next I'll check that the fonts are wired in, then render the page at three widths to test the layout.";
    const found = detectPlanEndingClosing(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase).toContain("Next I'll");
    expect(found?.sentences).toHaveLength(1);
    expect(found?.sentences[0]).toContain("Next I'll check that the fonts are wired in");
    // The sentence-scanning detector sees nothing in this
    // summary — the plan-ending signal is the only trigger.
    expect(detectDeclaredIncompleteness(summary)).toBeNull();
  });

  it("fires when the plan sentence is the whole closing", () => {
    expect(
      detectPlanEndingClosing(
        "Next I'll check that the fonts are wired in, then render the page at three widths to test the layout.",
      ),
    ).not.toBeNull();
  });

  it.each([
    "The site is delivered and the preview is current. Now I'll verify the booking form in the browser.",
    "Everything is in the served page. Then I'll run the final check on the gallery.",
    "The build is complete. Next I will rebuild the page and confirm the section is there.",
    "The page is published. Now I need to check the mobile layout.",
    "The page is published. Next I have to confirm the prices render.",
    "Done so far. I'll now render the page at three widths.",
    "Done so far. I will then check the served page once more.",
    "Die Seite ist gebaut und veröffentlicht. Als Nächstes werde ich die Schriftarten prüfen.",
    "Die Seite ist gebaut. Jetzt werde ich die Seite in drei Breiten rendern.",
    "Die Seite ist gebaut. Jetzt prüfe ich noch die Schriftarten und die drei Breiten.",
    "Die Seite ist gebaut. Jetzt sehe ich mir noch die Screenshots an.",
    "The site is built.\n- Next I'll check the fonts.",
  ])("fires on: %s", (summary) => {
    expect(detectPlanEndingClosing(summary)).not.toBeNull();
  });

  // Cycle 121: the bare first-person future opener — no time
  // word at all. Battery attempt 9 build 2, Part B
  // (run_9661474b): the repair pass delivered and published
  // the site, and the run's only text ended on this sentence;
  // no detector fired, so the run closed with no summary.
  it("fires on the bare I'll opener (attempt 9 build 2, Part B verbatim)", () => {
    const summary =
      "The appointment section is in the served page with the full form and the reply note. " +
      "I'll inject a measurement script into temporary copies and read the results at three widths.";
    const found = detectPlanEndingClosing(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase).toContain("I'll inject");
    expect(found?.sentences[0]).toContain("measurement script");
    expect(detectDeclaredIncompleteness(summary)).toBeNull();
  });

  it.each([
    "Done. I'll verify the booking form once more in the browser.",
    "The page is published. I will assemble the legal pages into the site next.",
  ])("fires on bare future opener: %s", (summary) => {
    expect(detectPlanEndingClosing(summary)).not.toBeNull();
  });

  // Cycle 125: the subject-less gerund plan form — battery
  // attempt 13 build 7 (Fable Sound shape): the run ended on
  // this sentence with the site unassembled in parts/, and no
  // pattern in the family could see it, because every opener
  // required a first-person future verb.
  it("fires on the gerund plan sentence (attempt 13 build 7 verbatim)", () => {
    const summary =
      "The studio site is drafted as page fragments in the workspace, with the hero, sessions and gallery sections written. " +
      "Now assembling the site and removing the parts/ scratch folder.";
    const found = detectPlanEndingClosing(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase).toContain("Now assembling");
    expect(found?.sentences).toHaveLength(1);
    expect(found?.sentences[0]).toBe(
      "Now assembling the site and removing the parts/ scratch folder.",
    );
    // The sentence-scanning detector sees nothing in this
    // summary — the gerund plan signal is the only trigger.
    expect(detectDeclaredIncompleteness(summary)).toBeNull();
  });

  it.each([
    "The draft is in the workspace. Next, verifying every reference and finishing the gallery.",
    "Sections are written. Then adding the booking form to the served page.",
    "The fragments are ready. Now building the entry page from them.",
  ])("fires on gerund plan form: %s", (summary) => {
    expect(detectPlanEndingClosing(summary)).not.toBeNull();
  });
});

describe("detectPlanEndingClosing — pinned negatives never fire", () => {
  it.each([
    // Plans addressed to the user.
    "The site is finished and this version is the current preview. Next, you can download the finished project as a zip.",
    "Everything is delivered. Next steps for you: connect your domain and replace the sample prices with the real ones.",
    // A conditional offer at the end is an offer, not an
    // announced step of this run.
    "The site is finished. If you'd like, I can also add a contact form.",
    "All sections are in the preview. If you want, I could also translate the page into English.",
    // A plan mentioned mid-summary, followed by a delivered
    // final statement — only the ending counts.
    "Now I'll mention the caveats I noted while building. The site is finished: all sections are in the preview and the delivery check passed.",
    "Next I'll summarise what was built. The clinic site is complete, published, and this version is the current preview.",
    // Final sentences reporting completed work.
    "I checked the fonts and rendered the page at three widths; everything holds and the preview is current.",
    "The site is finished and this version is the current preview.",
    "Die Seite ist fertig und in der Vorschau veröffentlicht; alle Prüfungen sind abgeschlossen.",
    // A closing that ends on the work's result, not a plan.
    "The winter specials are live in the preview with all three teas and their prices.",
    // Cycle 121: user-conditional offers that happen to open
    // with the bare future form are offers, not announced
    // steps of this run.
    "The site is finished and this version is the current preview. I'll happily adjust the colours if you'd like any changes.",
    "Everything is delivered. I'll be here if you need anything else.",
    // Cycle 125: the gerund family's pinned boundary. A
    // present-tense report about the finished site is not
    // the agent announcing its own next step: "showing" is
    // deliberately NOT in the pattern's work-verb list, so
    // this stays a negative even though it opens with "Now"
    // and an -ing verb.
    "The site is finished and this version is the current preview. Now showing the finished site in the preview.",
    "Everything is delivered. Now displaying the completed gallery in the preview.",
  ])("does not fire on: %s", (summary) => {
    expect(detectPlanEndingClosing(summary)).toBeNull();
  });

  it("does not fire on an empty summary", () => {
    expect(detectPlanEndingClosing("")).toBeNull();
    expect(detectPlanEndingClosing("   ")).toBeNull();
  });
});

// Stability backlog (battery attempt 9 build 1, watch item #1):
// the closing declared (1) it had not loaded the page at
// multiple widths to look at the layout, and (2) its last small
// change "did not save when I tried to write it. That script
// might not have saved." Neither detector family matched, so no
// continuation fired; Part B (a separate run) resolved both.
// Cycle 121 was expected to widen the detector for these
// phrasings and landed a different scope. These tests pin the
// two families and their caveat boundaries.

describe("detectDeclaredIncompleteness — unsaved change and unloaded widths fire (backlog)", () => {
  it.each([
    "My last small change did not save when I tried to write it.",
    "That script might not have saved.",
    "The final edit did not save, so the served page still shows the old heading.",
    "I didn't save the updated script, so the change is not in the preview.",
    "We could not save the changes to the gallery page.",
    "The update may not have saved.",
  ])("fires on unsaved declaration: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).not.toBeNull();
  });

  it("fires on the attempt 9 build 1 composite closing", () => {
    const summary =
      "The site is published and the preview is current. I have not loaded the page at multiple widths to look at the layout, and my last small change did not save when I tried to write it — that script might not have saved.";
    const found = detectDeclaredIncompleteness(summary);
    expect(found).not.toBeNull();
    expect(found?.sentences.length).toBeGreaterThan(0);
  });

  it.each([
    "I have not loaded the page at multiple widths to look at the layout.",
    "I had not loaded the page at multiple widths to look at the layout.",
    "I didn't render the page at mobile and tablet widths.",
    "I never opened the site at a desktop viewport.",
  ])("fires on unloaded-widths declaration: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).not.toBeNull();
  });

  it.each([
    // Back-end caveat family: a form that does not persist
    // server-side is a statement about the missing back end,
    // not about an unsaved deliverable change.
    "The contact form does not save anything to a database; it opens your email client instead.",
    // A caveat about the VISITOR's browser, not the agent's
    // own write.
    "Your browser might not have saved the password you typed into the form.",
    // An aside with a non-deliverable object.
    "I did not save any money by self-hosting the fonts; the licence cost the same.",
    // The accepted method-substitution caveat: the width
    // check ran by measurement instead of by loading.
    "I did not load the page at multiple widths; the layout was checked by measuring every section instead.",
    "I have not loaded the page at tablet widths, but every box was measured against the grid.",
    // A runtime still loading is not a width check skipped.
    "The page had not loaded when the screenshot fired, so the harness retried it and the render completed.",
  ])("does not fire on caveat: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).toBeNull();
  });
});

// Stability backlog (battery attempt 12 build 1, watch item #1):
// the plan sentence sat second-to-last — "The next step is to
// load the page at phone, tablet and desktop widths." — with
// the final sentence giving its rationale, and the
// final-sentence-only judge (plus the missing impersonal
// opener) saw nothing. Part B then ran exactly those checks.

describe("detectPlanEndingClosing — second-to-last plan and impersonal opener (backlog)", () => {
  it("fires on the attempt 12 build 1 shape: plan second-to-last, rationale last", () => {
    const summary =
      "The surf school site is complete in the preview, with lessons, instructors and the gallery in place. " +
      "The next step is to load the page at phone, tablet and desktop widths. " +
      "That will show whether the layout holds on every screen.";
    const found = detectPlanEndingClosing(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase).toContain("next step is to load");
    expect(found?.sentences).toHaveLength(1);
    expect(found?.sentences[0]).toContain("The next step is to load the page");
  });

  it("fires on the impersonal opener in final position", () => {
    expect(
      detectPlanEndingClosing(
        "Everything is published. The next step is to load the page at phone, tablet and desktop widths.",
      ),
    ).not.toBeNull();
  });

  it("fires on a first-person plan second-to-last with a rationale follower", () => {
    const found = detectPlanEndingClosing(
      "The site is built and published. Next I'll check the fonts are wired in. That is the one check still outstanding.",
    );
    expect(found).not.toBeNull();
    expect(found?.sentences[0]).toContain("Next I'll check the fonts");
  });

  it.each([
    // The pinned negative family, one position deeper: a plan
    // followed by a delivered report is a summary, not a
    // plan-ending.
    "Next I'll run the width checks. I checked the page at phone, tablet and desktop widths and everything passed.",
    "The next step is to load the page at three widths. The site is published and this version is the current preview.",
    // A plan buried mid-summary whose work is then reported
    // done (attempt 12 build 3 shape) never fires.
    "Next I'll test the booking form. I tested the form at three widths and the confirmation showed. The site is finished and the preview is current.",
    // The impersonal opener assigning the step to the user.
    "The site is finished and this version is the current preview. The next step is to choose your domain and connect it.",
    "Everything is delivered. The next step is to open your hosting panel and point the DNS at the preview.",
    // A verb outside the agent's own work list.
    "The site is finished. The next step is to enjoy the new homepage.",
    // A TRUNCATED closing (cycle 124's resumed-run shape): the
    // final fragment is a sentence cut off mid-word, not a
    // rationale follower, so the plan sentence inside is not
    // judged here — truncated closings take the wrap-up path.
    "The clinic site is assembled and the imprint page is written and linked from the footer. Now I'll write the privacy policy in sections. That command was over th",
  ])("does not fire on: %s", (summary) => {
    expect(detectPlanEndingClosing(summary)).toBeNull();
  });
});

describe("lost-write family — cycle 131 (Costa Azul re-proof)", () => {
  it.each([
    // The re-proof run's own narration phrasings.
    "The stylesheet patches were lost because I edited in parallel and one write clobbered the others.",
    "One write clobbered the others.",
    "Most of the stylesheet had never saved.",
    "The changes never saved, so the responsive rules are missing.",
    "I lost the updated stylesheet and had to rebuild it.",
    "The edits got clobbered when the writes raced.",
  ])("fires on: %s", (text) => {
    expect(detectLostWriteDeclarations(text)).not.toBeNull();
    expect(detectDeclaredIncompleteness(text)).not.toBeNull();
  });

  it("quotes the declaring sentences from working narration", () => {
    const narration =
      "I applied the responsive patches in a burst. The stylesheet patches were lost because I edited in parallel and one write clobbered the others. I'll re-apply each one and confirm it before moving on.";
    const found = detectLostWriteDeclarations(narration);
    expect(found).not.toBeNull();
    expect(found?.sentences).toEqual([
      "The stylesheet patches were lost because I edited in parallel and one write clobbered the others.",
    ]);
  });

  it.each([
    // Routine build vocabulary: overwriting an output is a
    // deliberate step, not a loss — "overwritten" is not a
    // lost-write verb.
    "The build overwrote the output stylesheet with the new version.",
    "I overwrote the placeholder file with the finished page.",
    // The visitor-side caveat family stays silent.
    "Your browser might not have saved your password on the booking form.",
    // Affirmative save reports.
    "I saved every change and verified the stylesheet on disk.",
    "Nothing was lost: every patch applied and the file checks passed.",
    // A loss about something outside the deliverable writes.
    "The hotel lost the booking email, so I noted the phone number instead.",
  ])("does not fire on: %s", (text) => {
    expect(detectLostWriteDeclarations(text)).toBeNull();
  });
});

describe("cycle 133 — the perfect-aspect test negations (Costa Azul re-proof #3)", () => {
  it("fires on the incident closing: a completion claim paired with 'I haven't tested it in a browser'", () => {
    // Re-proof #3's Part A closing (run_4a9fb26c): the agent
    // declared the site complete while admitting it had not
    // tested it in a browser. Before cycle 133 no family could
    // see the sentence: the first-person test family knew only
    // "didn't test" and "couldn't test", the emphatic form
    // required "never tested", and the passive forms required a
    // named subject — so the run closed reviewed with no
    // continuation and no note.
    const summary =
      "The Costa Azul Surf School site is complete and published as the current preview: lessons with prices, the three instructors, the gallery and the visit and contact sections are all in place. " +
      "I haven't tested it in a browser, so the layout is verified only from the stylesheet.";
    const found = detectDeclaredIncompleteness(summary);
    expect(found).not.toBeNull();
    expect(found?.phrase.toLowerCase()).toContain("haven't tested");
    expect(found?.sentences).toEqual([
      "I haven't tested it in a browser, so the layout is verified only from the stylesheet.",
    ]);
  });

  it.each([
    "We have not tested the booking flow against the final version.",
    "I haven't tested the menu since the last patch.",
    "The confirmation hasn't been tested against the served page.",
    "Navigation has not been tested in a browser.",
    "The final version hasn't been tested since the repair.",
  ])("fires on: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).not.toBeNull();
  });

  it.each([
    // The cycle-118 boundary, kept: the subject-free
    // third-person form is identical in the accepted caveat
    // about a service outside the deliverable.
    "The live booking service hasn't been tested because it doesn't exist yet; the form validates in the browser instead.",
    "The site hasn't been tested by the client yet; their review is the next step.",
    // Affirmative perfect forms declare nothing.
    "I have tested it in a browser at phone and desktop widths, and the layout held.",
    "The form submission has been tested against the final version.",
  ])("stays silent on: %s", (summary) => {
    expect(detectDeclaredIncompleteness(summary)).toBeNull();
  });
});
