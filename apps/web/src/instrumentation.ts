export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.ORBA_CONNECTOR_JOB_WORKER === "true") {
    const { startConnectorJobWorker } = await import("@/lib/connector-jobs");
    startConnectorJobWorker();
  }
}
