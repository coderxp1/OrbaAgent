/**
 * Content script — injected on demand (chrome.scripting) into
 * AUTHORIZED tabs only; it is never registered for automatic injection
 * (design §2/§5).
 *
 * Everything it returns is untrusted page data. Credential fields are
 * excluded by construction via page-safety.ts: fill requests naming a
 * sensitive field are refused, and extraction redacts their values.
 * There is no override.
 */

import { type FieldDescriptor, isSensitiveField, redactExtractedFields } from "./page-safety";

function describeField(el: Element): FieldDescriptor {
  const input = el as HTMLInputElement;
  return {
    type: input.type ?? el.tagName.toLowerCase(),
    name: input.name || undefined,
    id: el.id || undefined,
    autocomplete: input.autocomplete || undefined,
  };
}

function extractPage(): { title: string; text: string; fields: unknown[] } {
  const fields = Array.from(document.querySelectorAll("input, textarea, select")).map((el) => {
    const descriptor = describeField(el);
    return { ...descriptor, value: (el as HTMLInputElement).value };
  });
  return {
    title: document.title,
    text: (document.body?.innerText ?? "").slice(0, 50_000),
    fields: redactExtractedFields(fields),
  };
}

function fillField(selector: string, value: string): { ok: boolean; error?: string } {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, error: "element-not-found" };
  if (isSensitiveField(describeField(el))) return { ok: false, error: "credential-field-refused" };
  const input = el as HTMLInputElement;
  input.focus();
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true };
}

/**
 * Describe one field WITHOUT touching it. The executor classifies
 * the descriptor (page-safety) and only dispatches a fill for a
 * non-sensitive field — so a stop or a credential refusal lands
 * before any mutation is sent (design §4.5/§5). fillField below
 * classifies again on this side; there is no path around either
 * check.
 */
function describeFieldBySelector(selector: string): {
  descriptor?: FieldDescriptor;
  error?: string;
} {
  const el = document.querySelector(selector);
  if (!el) return { error: "element-not-found" };
  return { descriptor: describeField(el) };
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (typeof message !== "object" || message === null) return;
  const msg = message as { type?: string; selector?: string; value?: string };
  if (msg.type === "orba.extractPage") {
    sendResponse(extractPage());
    return true;
  }
  if (msg.type === "orba.describeField" && msg.selector) {
    sendResponse(describeFieldBySelector(msg.selector));
    return true;
  }
  if (msg.type === "orba.fillField" && msg.selector && typeof msg.value === "string") {
    sendResponse(fillField(msg.selector, msg.value));
    return true;
  }
  return;
});
