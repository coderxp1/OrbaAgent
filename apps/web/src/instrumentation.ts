export async function register() {
  // Cycle 126: permission resumption reconciliation at startup —
  // dispatches left claimed by a dead process are recorded
  // "unknown" (never retried), and approvals decided while the
  // web tier was down are dispatched. No-ops when no worker state
  // database is configured.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { sweepApprovedPermissionsOnStartup } = await import("@/lib/permission-resumption");
    void sweepApprovedPermissionsOnStartup().catch(() => {});
  }
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.ORBA_CONNECTOR_JOB_WORKER === "true") {
    const { startConnectorJobWorker } = await import("@/lib/connector-jobs");
    startConnectorJobWorker();
  }
  // Langdock/HeyGen video jobs reconcile in the background whenever a pilot
  // mode that can submit is configured, so renders finish even with no
  // browser open. ORBA_LANGDOCK_VIDEO_RECONCILER=off disables the loop.
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    (process.env.ORBA_LANGDOCK_VIDEO_PILOT === "single-render" ||
      process.env.ORBA_LANGDOCK_VIDEO_PILOT === "general") &&
    process.env.ORBA_LANGDOCK_VIDEO_RECONCILER !== "off"
  ) {
    const { startLangdockVideoReconciler } = await import(
      "@/lib/media-jobs/langdock-video-reconciler"
    );
    startLangdockVideoReconciler();
  }
}
