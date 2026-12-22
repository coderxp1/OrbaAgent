export async function register() {
  // Run-journal state (security register GUARD-JOURNAL-DEGRADE):
  // announce at error level when the run-concurrency guard's
  // journal is deliberately unconfigured (turns execute unguarded)
  // or configured but broken (turns fail closed with 503), so the
  // degraded state is never silent. No-op log when ready.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { reportChatRunJournalStateAtStartup } = await import("@/lib/chat-runs");
    reportChatRunJournalStateAtStartup();
  }
  // Cycle 126: permission resumption reconciliation at startup —
  // dispatches left claimed by a dead process are recorded
  // "unknown" (never retried), and approvals decided while the
  // web tier was down are dispatched. No-ops when no worker state
  // database is configured.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { sweepApprovedPermissionsOnStartup } = await import("@/lib/permission-resumption");
    void sweepApprovedPermissionsOnStartup().catch(() => {});
    // Blueprint §1 (SOCIAL-DESIGN §2.4): the social resumption
    // reconciliation — dispatches left claimed by a dead
    // process are recorded "unknown" (never retried), and
    // intents consumed while the web tier was down are
    // dispatched. No-ops when no worker state database is
    // configured.
    const { sweepSocialIntentsOnStartup } = await import("@/lib/social-resumption");
    void sweepSocialIntentsOnStartup().catch(() => {});
  }
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.ORBA_CONNECTOR_JOB_WORKER === "true") {
    const { startConnectorJobWorker } = await import("@/lib/connector-jobs");
    startConnectorJobWorker();
  }
  // F4 scheduler host loop (Workstream 02): materializes due
  // schedule occurrences into the durable background-job journal.
  // Opt-in only — ORBA_SCHEDULER_ENABLED=1; a deployment that
  // does not set it behaves exactly as before.
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.ORBA_SCHEDULER_ENABLED === "1") {
    const { startSchedulerRunner } = await import("@/lib/scheduler-runner");
    startSchedulerRunner();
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
