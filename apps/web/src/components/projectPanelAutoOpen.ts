/**
 * The project panel's auto-open decision (cycle 111), extracted
 * from ProjectWorkspace as a pure function so the per-version mark
 * semantics are pinned by unit tests instead of only by the
 * component's behaviour.
 *
 * The rule, unchanged: the panel opens itself exactly once per
 * promoted version — when the run that produced it finishes in
 * this session, or when a conversation is loaded showing a
 * promoted version this browser has never opened. It never opens
 * while a run is busy, never for a version the user collapsed the
 * panel on, and never twice for the same version. The preference
 * toggle ("Open the preview automatically…") disables it whole.
 *
 * Stability backlog item 8: the decision was never the defect —
 * after the attempt-13 build-4 disconnect test the panel did not
 * open because the component never OBSERVED the promoted version
 * (its delivery fetch runs on mount and polls only while busy, so
 * a promotion landing while the page was stale was invisible).
 * The remedy is the refetch-on-return trigger (refetchOnReturn.ts)
 * feeding fresh delivery state into this same decision; the
 * decision itself is deliberately untouched.
 */

export type PanelAutoOpenDecision =
  | { open: true }
  | {
      open: false;
      reason: "disabled" | "busy" | "no-current" | "closed-by-user" | "already-opened";
    };

export function decidePanelAutoOpen(input: {
  autoOpen: boolean;
  busy: boolean;
  currentPreview: string | null;
  openedVersions: readonly string[];
  closedVersions: readonly string[];
}): PanelAutoOpenDecision {
  if (!input.autoOpen) return { open: false, reason: "disabled" };
  if (input.busy) return { open: false, reason: "busy" };
  const current = input.currentPreview;
  if (!current) return { open: false, reason: "no-current" };
  if (input.closedVersions.includes(current))
    return { open: false, reason: "closed-by-user" };
  if (input.openedVersions.includes(current))
    return { open: false, reason: "already-opened" };
  return { open: true };
}
