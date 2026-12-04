import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const ionosRates = {
  "openai/gpt-oss-120b": [15, 65],
  "mistralai/Mistral-Small-24B-Instruct": [10, 30],
  "Qwen/Qwen3.5-9B": [10, 15],
  "meta-llama/Llama-3.3-70B-Instruct": [65, 65],
} as const;

// Prices are hundredths of a micro-euro per token.
type Limits = { global: number; customer: number; task: number; iterations: number };
type Scope = { tenantId: string; userId: string; agentRunId: string };
type Usage = { promptTokens: number; completionTokens: number };

export function reserveInference(
  file: string,
  limits: Limits,
  scope: Scope,
  model: string,
  inputLimit: number,
  outputLimit: number,
) {
  if (process.env.ORBA_INFERENCE_STOP === "true") throw new Error("Inference has been stopped");
  const values = [limits.global, limits.customer, limits.task, limits.iterations, inputLimit, outputLimit];
  if (values.some((value) => !Number.isSafeInteger(value) || value <= 0) ||
      !scope.tenantId || !scope.userId || !scope.agentRunId ||
      !Object.hasOwn(ionosRates, model)) throw new Error("Inference budget configuration unavailable");
  const [input, output] = ionosRates[model as keyof typeof ionosRates];
  const ceiling = input * inputLimit + output * outputLimit;
  if (!Number.isSafeInteger(ceiling)) throw new Error("Invalid inference reservation");
  const id = randomUUID();
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS inference_usage (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, user TEXT NOT NULL, task TEXT NOT NULL,
        model TEXT NOT NULL, reserved INTEGER NOT NULL, charged INTEGER NOT NULL,
        prompt INTEGER, completion INTEGER, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      BEGIN IMMEDIATE;`);
    if (db.prepare("SELECT 1 FROM inference_usage WHERE charged > reserved LIMIT 1").get())
      throw new Error("Inference stopped after provider usage exceeded a reservation");
    const sums = db.prepare(`SELECT
      coalesce(sum(charged),0) AS total,
      coalesce(sum(CASE WHEN tenant=? AND user=? AND created >= date('now') THEN charged ELSE 0 END),0) AS customer,
      coalesce(sum(CASE WHEN tenant=? AND user=? AND task=? THEN charged ELSE 0 END),0) AS task,
      count(CASE WHEN tenant=? AND user=? AND task=? THEN 1 END) AS iterations
      FROM inference_usage`).get(scope.tenantId, scope.userId,
      scope.tenantId, scope.userId, scope.agentRunId,
      scope.tenantId, scope.userId, scope.agentRunId);
    if (!sums || Number(sums.total) + ceiling > limits.global ||
        Number(sums.customer) + ceiling > limits.customer ||
        Number(sums.task) + ceiling > limits.task || Number(sums.iterations) >= limits.iterations)
      throw new Error("Inference budget exhausted");
    db.prepare(`INSERT INTO inference_usage(id,tenant,user,task,model,reserved,charged)
      VALUES (?,?,?,?,?,?,?)`).run(id, scope.tenantId, scope.userId, scope.agentRunId, model, ceiling, ceiling);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return (usage?: Usage) => {
    if (!usage || !Number.isSafeInteger(usage.promptTokens) || !Number.isSafeInteger(usage.completionTokens) ||
        usage.promptTokens <= 0 || usage.completionTokens < 0) return;
    const charged = usage.promptTokens * input + usage.completionTokens * output;
    if (!Number.isSafeInteger(charged)) return;
    const ledger = new DatabaseSync(file);
    try {
      ledger.exec("PRAGMA busy_timeout=5000");
      ledger.prepare(`UPDATE inference_usage SET prompt=?, completion=?, charged=?
        WHERE id=? AND prompt IS NULL`).run(usage.promptTokens, usage.completionTokens, charged, id);
    } finally {
      ledger.close();
    }
  };
}
