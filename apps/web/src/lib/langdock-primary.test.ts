import { describe, expect, it } from "vitest";
import { ORBA_WORKSPACE_PROTOCOL } from "./langdock-primary";

/**
 * Layer B presence pin (ChatGPT reply #8, 2026-12-17): the
 * workspace protocol is an instruction-layer commitment, so the
 * only thing a test can honestly pin is that the instruction
 * the agents receive still carries every commitment. If the
 * protocol text is reworded, these substrings are the contract
 * that must survive the rewording.
 */
describe("Orba project workspace protocol (Layer B)", () => {
  it("pins the canonical-root discipline", () => {
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("canonical root and entry page");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("apply every change directly to the canonical files");
  });

  it("pins the no-backup-copy rule and version-history rollback", () => {
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "Never create a full-site backup copy inside the workspace",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("version history of");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("rollback uses that history");
  });

  it("pins the designated scratch area", () => {
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("qa/ folder");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("designated scratch area");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("never published");
  });

  it("pins the file-completeness clause (cycle 144, attempt 17 build 2)", () => {
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("never leave a build marker");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("@@END@@");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("before you end a pass, re-read each file you wrote");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("balanced tags, braces and rules");
  });

  it("pins the statically verifiable structure clause (cycle 146, attempt 19 build 5)", () => {
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("one variable per const, let or var statement");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("never a comma-joined list");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("its own dedicated layer element");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("cannot prove from the files");
  });

  it("pins the functional-completeness clause (cycle 148)", () => {
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("Completeness is functional as well as textual");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("Every form you deliver must work");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "a real submission target or a submit handler bound in a script",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "resolves to an element that exists in the delivered page",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "Parse every script you deliver with a real syntax check",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("a script that does not parse is unfinished");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "at every viewport width the delivery supports, desktop included",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "must open a visible navigation whose items a visitor can see and use",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "is a defect to fix, not a delivery to report as working",
    );
  });

  it("pins the anchor-arrival clause (cycle 150)", () => {
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "An anchor that resolves is not necessarily an anchor that arrives",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "must bring the section it names meaningfully into view",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "at every viewport width the delivery supports, phone included",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("scroll-margin or an equivalent offset");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "a fixed or sticky header cannot cover the section once scrolling settles",
    );
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("Verify arrival, not just resolution");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "activate each navigation item and confirm the named section is visibly presented",
    );
  });

  it("pins verify-before-reporting and the never-report-undelivered rule", () => {
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("Before reporting a modification complete, verify");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain("canonical deliverable");
    expect(ORBA_WORKSPACE_PROTOCOL).toContain(
      "Never report a modification as delivered when the published site does not contain it.",
    );
  });
});
