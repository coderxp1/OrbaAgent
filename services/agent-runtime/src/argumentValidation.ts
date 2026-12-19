import { Ajv, type ValidateFunction } from "ajv";

const validator = new Ajv({
  strict: true,
  // allErrors so a rejection can name every problem at once (see the
  // error composition in validateToolArguments); accept/reject
  // semantics are unchanged.
  allErrors: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  ownProperties: true,
});
const compiled = new Map<string, ValidateFunction>();

/**
 * Remove top-level properties the schema does not declare, when the
 * schema forbids additional properties. Models routinely decorate
 * calls with harmless extras (a "cwd", a "description"); rejecting
 * the entire call for that cost whole staging runs their step budget
 * (2026-12-07) although nothing about the extra property is unsafe:
 * the tool only ever receives its declared properties either way.
 * Missing required properties and wrong types still fail validation.
 */
export function stripUnknownArguments(
  schema: Record<string, unknown>,
  args: unknown,
): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  if (schema.additionalProperties !== false) return args;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return args;
  const allowed = new Set(Object.keys(properties as Record<string, unknown>));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (allowed.has(key) || key.startsWith("_")) out[key] = value;
  }
  return out;
}

/** Schemas are registered by server code; unsupported schemas fail closed. */
export function validateToolArguments(
  schema: Record<string, unknown>,
  args: unknown,
): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args))
    return "Arguments must be an object";
  if (Object.keys(args).some((key) => key.startsWith("_"))) return "Reserved internal argument";
  try {
    const encoded = JSON.stringify(args);
    if (!encoded || Buffer.byteLength(encoded) > 1024 * 1024) return "Arguments exceed size limit";
    if (schema.$async) return "Asynchronous schemas are not permitted";
    const key = JSON.stringify(schema);
    if (Buffer.byteLength(key) > 65536) return "Schema exceeds size limit";
    let check = compiled.get(key);
    if (!check) {
      check = validator.compile(schema);
      if (compiled.size >= 256) {
        compiled.clear();
        validator.removeSchema();
      }
      compiled.set(key, check);
    }
    if (!check(args)) {
      // Report every problem at once. Reporting only the first error
      // made models dribble required properties one per retry
      // (staging, 2026-12-08: task_complete rejected three times in a
      // row for 'summary', then 'verified', then
      // 'verificationEvidence'), burning turns and failure budget on
      // a call that never ran.
      const parts = (check.errors ?? []).slice(0, 5).map(
        (error) => `${error?.instancePath || "/"} ${error?.message || "schema mismatch"}`,
      );
      return `Invalid arguments: ${parts.join("; ") || "schema mismatch"}`;
    }
    return null;
  } catch {
    return "Invalid or unsupported tool schema/arguments";
  }
}
