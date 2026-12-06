export async function register() {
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
