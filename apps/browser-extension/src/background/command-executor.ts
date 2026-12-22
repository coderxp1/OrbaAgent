/**
 * Tab command executor (design §4.1/§5).
 *
 * Executes ONE validated command envelope against ONE tab. The
 * executor is the device-side enforcement point for the authorized-
 * tab registry: a command naming a tab outside the registry is
 * refused with a `denied` outcome — even if the server believed the
 * tab authorized — and never reaches the page. The registry is
 * consulted against the tab's CURRENT origin (read from the tabs
 * port at execution time), so a grant cannot follow a tab across a
 * navigation.
 *
 * Verbs are the content script's real vocabulary, nothing wider:
 *  - `extract_page` — read the page through the content script
 *    (extraction redacts credential/hidden values by construction);
 *  - `fill_field` — two sub-steps: describe the target field and
 *    classify it with page-safety (a credential field is refused
 *    here, before any mutation is dispatched), then dispatch the
 *    fill. The content script classifies again on its side —
 *    defense in depth, same classifier.
 *
 * Stop (§4.5): the AbortSignal is checked before every sub-step, so
 * an abort that lands between describe and fill prevents the fill —
 * stop prevents completion side effects, it does not merely report
 * them afterwards. An abort that lands while the fill itself is in
 * flight cannot un-send the message; the outcome then reports what
 * the page actually answered, honestly.
 */

import type { CommandEnvelope, CommandOutcome } from "../shared/command-protocol";
import { isSensitiveField } from "../content/page-safety";
import type { FieldDescriptor } from "../content/page-safety";
import type { ClientJournal } from "./client-journal";
import { TabRegistry } from "./tab-registry";
import type { TabsPort } from "./tabs-port";

export interface CommandExecutor {
  execute(envelope: CommandEnvelope, signal: AbortSignal): Promise<CommandOutcome>;
}

interface FillArgs {
  selector: string;
  value: string;
}

function readFillArgs(envelope: CommandEnvelope): FillArgs | null {
  const args = envelope.action.args;
  if (!args) return null;
  if (typeof args.selector !== "string" || args.selector.length === 0) return null;
  if (typeof args.value !== "string") return null;
  return { selector: args.selector, value: args.value };
}

export class TabCommandExecutor implements CommandExecutor {
  constructor(
    private readonly registry: TabRegistry,
    private readonly tabs: TabsPort,
    private readonly journal: ClientJournal,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async execute(envelope: CommandEnvelope, signal: AbortSignal): Promise<CommandOutcome> {
    const done = (outcome: Omit<CommandOutcome, "completedAt">): CommandOutcome => ({
      ...outcome,
      completedAt: this.now(),
    });
    const { action } = envelope;

    if (typeof action.tabId !== "number") {
      return done({ status: "error", error: "tab-required" });
    }
    const tabId = action.tabId;

    const tab = await this.tabs.getTab(tabId).catch(() => null);
    if (!tab) return done({ status: "error", error: "tab-not-found" });

    if (!this.registry.isAuthorized(tabId, tab.origin)) {
      this.journal.add("command-denied", {
        commandId: envelope.commandId,
        tabId,
        origin: tab.origin,
        detail: "tab-not-authorized",
      });
      return done({ status: "denied", error: "tab-not-authorized" });
    }
    // The grant covers this one command (a no-op for session/origin
    // grants); consume before dispatch so a replayed envelope can
    // never ride a once-grant twice.
    this.registry.consumeOnce(tabId, tab.origin);

    if (signal.aborted) return done({ status: "aborted", error: "stopped-before-dispatch" });

    switch (action.type) {
      case "extract_page": {
        const page = await this.send(tabId, { type: "orba.extractPage" }, signal);
        if (page.aborted) return done({ status: "aborted", error: "stopped-in-flight" });
        if (!page.ok) return done({ status: "error", error: page.error });
        return done({ status: "ok", result: page.value });
      }
      case "fill_field": {
        const args = readFillArgs(envelope);
        if (!args) return done({ status: "error", error: "invalid-args" });

        // Sub-step 1: describe + classify. No mutation has happened
        // yet; a credential field or a stop both end the command here.
        const described = await this.send(
          tabId,
          { type: "orba.describeField", selector: args.selector },
          signal,
        );
        if (described.aborted) return done({ status: "aborted", error: "stopped-before-fill" });
        if (!described.ok) return done({ status: "error", error: described.error });
        const descriptor = (described.value as { descriptor?: FieldDescriptor } | null)?.descriptor;
        if (!descriptor) return done({ status: "error", error: "element-not-found" });
        if (isSensitiveField(descriptor)) {
          this.journal.add("command-denied", {
            commandId: envelope.commandId,
            tabId,
            origin: tab.origin,
            detail: "credential-field-refused",
          });
          return done({ status: "error", error: "credential-field-refused" });
        }
        if (signal.aborted) return done({ status: "aborted", error: "stopped-before-fill" });

        // Sub-step 2: the fill itself.
        const filled = await this.send(
          tabId,
          { type: "orba.fillField", selector: args.selector, value: args.value },
          signal,
        );
        if (filled.aborted) return done({ status: "aborted", error: "stopped-in-flight" });
        if (!filled.ok) return done({ status: "error", error: filled.error });
        const fillResult = filled.value as { ok?: boolean; error?: string } | null;
        if (!fillResult?.ok) {
          return done({ status: "error", error: fillResult?.error ?? "fill-failed" });
        }
        return done({ status: "ok", result: { filled: args.selector } });
      }
      default:
        return done({ status: "error", error: "unsupported-action" });
    }
  }

  /**
   * One content-script round trip. The abort signal cannot cancel a
   * chrome.tabs.sendMessage already in flight; when the signal has
   * fired by the time the answer returns, the caller learns the step
   * was aborted and decides whether the answer may be used (for the
   * fill dispatch it is not — see execute()).
   */
  private async send(
    tabId: number,
    message: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; aborted: boolean; value: unknown }
    | { ok: false; aborted: boolean; error: string }
  > {
    try {
      const value = await this.tabs.sendToTab(tabId, message);
      return { ok: true, aborted: signal.aborted, value };
    } catch (error) {
      return {
        ok: false,
        aborted: signal.aborted,
        error: error instanceof Error ? error.message : "tab-unreachable",
      };
    }
  }
}
