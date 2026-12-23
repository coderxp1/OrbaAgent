/**
 * Page safety classifier (EXTENSION-DESIGN.md §5).
 *
 * The form-fill executor and the page extractor both consult this
 * module. Credential fields are excluded BY CONSTRUCTION: there is no
 * flag, option or caller override that makes a sensitive field
 * fillable or its value extractable. Classification works on plain
 * descriptors so it is unit-testable without a DOM.
 */

export interface FieldDescriptor {
  type?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
}

const SENSITIVE_AUTOCOMPLETE_PREFIXES = [
  "current-password",
  "new-password",
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
  "cc-type",
  "cc-name",
] as const;

/** Token-boundary match so "shipping" never trips the "pin" token. */
const SENSITIVE_TOKEN =
  /(^|[^a-z0-9])(password|passwd|pwd|otp|one[-_ ]?time[-_ ]?code|secret|cvv|cvc|passcode)([^a-z0-9]|$)/;

export function isSensitiveField(field: FieldDescriptor): boolean {
  if (field.type?.toLowerCase() === "password") return true;

  const autocomplete = field.autocomplete?.toLowerCase().trim() ?? "";
  if (
    SENSITIVE_AUTOCOMPLETE_PREFIXES.some(
      (prefix) => autocomplete === prefix || autocomplete.startsWith(`${prefix} `),
    )
  )
    return true;

  const identity = `${field.name ?? ""} ${field.id ?? ""}`.toLowerCase();
  if (SENSITIVE_TOKEN.test(identity)) return true;

  return false;
}

/** Hidden inputs carry tokens and session state; their values never leave the page. */
export function isHiddenField(field: FieldDescriptor): boolean {
  return field.type?.toLowerCase() === "hidden";
}

export interface ExtractedField extends FieldDescriptor {
  value?: string;
}

/**
 * Strip the values of sensitive and hidden fields from an extraction
 * result. The field's presence (name/type) is kept so the agent can
 * see a form's shape; its value is replaced with undefined.
 */
export function redactExtractedFields<T extends ExtractedField>(fields: readonly T[]): T[] {
  return fields.map((field) =>
    isSensitiveField(field) || isHiddenField(field) ? { ...field, value: undefined } : field,
  );
}
