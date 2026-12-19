import { describe, expect, it } from "vitest";
import { closingTextEndsAbnormally } from "./closing-text";

// Cycle 119: battery attempt 7 build 1 (Costa Azul,
// session_1796900743291) and attempt 6 build 2 (Zahnarztpraxis
// Isar, session_1796895606691) both closed on narration that
// ended mid-sentence with finishReason "stop" — no closing
// summary, and no wrap-up was ever requested because the
// finalize step only checked whether the closing segment was
// empty or a short fragment, never how it ended. The classifier
// is conservative by design: it fires only on positive
// truncation signals, so complete summaries that end without a
// final period — on a list, a link, a code span, a table, an
// emoji — must never fire it.

describe("closingTextEndsAbnormally — incident endings and variants", () => {
  it.each([
    // Attempt 7 build 1, verbatim tail: trails off on a comma.
    "All references resolve. Now a real browser test at desktop,",
    // Attempt 6 build 2, verbatim tail: cut mid-word ("th").
    "Impressum is closed properly. Now I'll write the privacy policy in sections. That command was over th",
    // Trailing function words.
    "The gallery, menu and booking form are all in the served page and",
    "Everything checks out, so the last thing I will verify is the",
    "I updated the styles, the markup and",
    "Here is what I did:",
    "The build finished with one warning —",
    "The form now submits via",
    "All sections are in place, including",
    // German narration trailing off.
    "Ich habe die Seite gebaut und die Bilder in",
    "Die Datenschutzseite ist noch nicht fertig, weil",
    "Ich prüfe jetzt noch die Galerie und",
  ])("fires on %j", (text) => {
    expect(closingTextEndsAbnormally(text, "stop")).toBe(true);
  });

  it.each(["length", "error", "content-filter", "other", "unknown"])(
    "fires on a %s finish even when the text looks complete",
    (finishReason) => {
      expect(closingTextEndsAbnormally("The site is complete.", finishReason)).toBe(true);
    },
  );

  it("fires on an abnormal finish with no text at all", () => {
    expect(closingTextEndsAbnormally("", "length")).toBe(true);
  });
});

describe("closingTextEndsAbnormally — complete endings never fire", () => {
  it.each([
    "The site is complete.",
    "The site is complete",
    "Done — the gallery, menu and booking form are all in the served page",
    "The Costa Azul site is finished: lessons with prices, instructor profiles and a booking form that opens the visitor's email app, since there is no server behind it. Names, prices and reviews are realistic examples to replace with the real details.",
    "Your 12 images are ready — generated above and saved in your Orba storage.",
    "Ask me anything",
    "Here is the preview, ready to go",
    "The winter specials run until 28 February",
    "It is open Tue–Sat, 10:00–18:00",
    "Version 2 is in the preview",
    "Die Seite ist fertig und wurde geprüft.",
    "Die Seite ist fertig und wurde geprüft",
    // Endings the brief names explicitly: list, link, code, table, emoji.
    "What changed:\n- Updated the hero\n- Added the menu\n- Fixed the form",
    "1. Updated the hero\n2. Added the menu\n3. Fixed the form",
    "You can see it in [the preview](https://example.com/preview)",
    "The finished page is at https://example.com/preview",
    "Set the title in `index.html`",
    "Run it locally with:\n```\nnpm run dev\n```",
    "| Plan | Price |\n| --- | --- |\n| Basic | €10 |",
    "Your site is ready 🎉",
    "He called it “a quiet room for tea.”",
    "Everything is delivered (see the preview)",
    "The new version is now **live**",
    "---",
    "",
    "   ",
  ])("does not fire on %j", (text) => {
    expect(closingTextEndsAbnormally(text, "stop")).toBe(false);
    expect(closingTextEndsAbnormally(text)).toBe(false);
  });

  it("does not fire on a tool-calls finish with a complete ending", () => {
    expect(closingTextEndsAbnormally("The site is complete.", "tool-calls")).toBe(false);
  });
});
