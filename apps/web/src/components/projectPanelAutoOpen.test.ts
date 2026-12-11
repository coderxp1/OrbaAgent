import { describe, expect, it } from "vitest";
import { decidePanelAutoOpen } from "./projectPanelAutoOpen";

const base = {
  autoOpen: true,
  busy: false,
  currentPreview: "version-2",
  openedVersions: [] as string[],
  closedVersions: [] as string[],
};

describe("decidePanelAutoOpen (cycle 111 semantics, pinned)", () => {
  it("opens for a promoted version this browser has never opened", () => {
    expect(decidePanelAutoOpen(base)).toEqual({ open: true });
  });

  it("opens on load for an unseen version even when an older one was opened", () => {
    // The disconnect/reopen case: the marks name the OLD version;
    // the current promoted version is a different id and opens.
    expect(
      decidePanelAutoOpen({ ...base, openedVersions: ["version-1"] }),
    ).toEqual({ open: true });
  });

  it("never opens while a run is busy", () => {
    expect(decidePanelAutoOpen({ ...base, busy: true })).toEqual({
      open: false,
      reason: "busy",
    });
  });

  it("never opens when the preference is off", () => {
    expect(decidePanelAutoOpen({ ...base, autoOpen: false })).toEqual({
      open: false,
      reason: "disabled",
    });
  });

  it("does not open when nothing is promoted", () => {
    expect(decidePanelAutoOpen({ ...base, currentPreview: null })).toEqual({
      open: false,
      reason: "no-current",
    });
  });

  it("never re-opens a version the user collapsed the panel on", () => {
    expect(
      decidePanelAutoOpen({ ...base, closedVersions: ["version-2"] }),
    ).toEqual({ open: false, reason: "closed-by-user" });
  });

  it("never opens the same version twice", () => {
    expect(
      decidePanelAutoOpen({ ...base, openedVersions: ["version-2"] }),
    ).toEqual({ open: false, reason: "already-opened" });
  });

  it("a collapse mark wins over everything except the preference and busy gates", () => {
    expect(
      decidePanelAutoOpen({
        ...base,
        openedVersions: ["version-2"],
        closedVersions: ["version-2"],
      }),
    ).toEqual({ open: false, reason: "closed-by-user" });
  });
});
