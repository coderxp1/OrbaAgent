import { Ajv, type ValidateFunction } from "ajv";

const validator = new Ajv({
  strict: true,
  allErrors: false,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  ownProperties: true,
});
const compiled = new Map<string, ValidateFunction>();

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
      const error = check.errors?.[0];
      return `Invalid arguments: ${error?.instancePath || "/"} ${error?.message || "schema mismatch"}`;
    }
    return null;
  } catch {
    return "Invalid or unsupported tool schema/arguments";
  }
}
