import type { ToolExecutionResult } from "@orbaagent/shared";

const viewportWidths = [390, 768, 1440];
const authoringTools = new Set(["project_write_file", "project_run_command", "project_generate_image", "project_generate_video", "project_import_font"]);
// Automatic revision rounds granted to technical review failures inside
// one run. Subjective findings never consume a round: they are advisory.
const maxTechnicalRevisions = 2;

export class ProjectSkillWorkflow {
  private wroteSource = false;
  private sourceReads = 0;
  private validated = false;
  private validationDispatch?: string;
  private currentPublished = false;
  private delivered = false;
  private reviewFinished = false;
  private needsCorrection = false;
  private reviews = 0;
  private technicalRevisions = 0;
  private imageFailures = 0;
  private specialistAttempted = false;

  constructor(private readonly options: {existingProject:boolean;reviewEnabled:boolean}) {}

  get hasDelivered() { return this.delivered; }
  get complete() { return this.delivered && this.currentPublished && this.reviewFinished; }

  get nextEvidenceTool() {
    if (!this.validated) return;
    if (!this.currentPublished) return "project_publish";
    if (this.options.reviewEnabled && !this.reviewFinished && !this.needsCorrection) return "project_visual_review";
  }

  allows(name: string) {
    // Chat media generation produces artifacts addressed by absolute
    // /api/artifacts URLs, which the published preview cannot resolve;
    // a model that used it for a hero image produced a page whose
    // validation then failed on the root-absolute reference (staging,
    // 2026-12-08). Project imagery must come from
    // project_generate_image, which creates project-relative assets.
    if (name === "media_image_generate") return false;
    if (name === "media_video_generate") return false;
    if (name === "project_specialist_proposal") return !this.specialistAttempted && !this.wroteSource && !this.validated;
    if (name === "project_publish") return this.validated && !this.currentPublished;
    if (name === "project_visual_review") return this.nextEvidenceTool === name;
    if (this.nextEvidenceTool || this.complete) return false;
    if (!this.wroteSource) return name === "project_write_file" ||
      (this.options.existingProject &&
        (name === "project_validate" || (name === "project_read_file" && this.sourceReads < 3)));
    if (name === "project_generate_image" && this.imageFailures >= 2) return false;
    if (this.needsCorrection) return name === "project_write_file" || name === "project_read_file" || name === "project_generate_image" || name === "project_generate_video" || name === "project_import_font";
    return !this.validated;
  }

  /** Project tools that may run in the current workflow state. */
  allowedNow(): string[] {
    const candidates = ["project_write_file", "project_read_file", "project_generate_image", "project_generate_video", "project_import_font", "project_validate", "project_publish", "project_visual_review", "project_specialist_proposal"];
    return candidates.filter((name) => this.allows(name));
  }

  /**
   * Why a call is gated and what to do instead. The previous feedback
   * ("Workflow prerequisites are incomplete") named neither the missing
   * prerequisite nor the allowed operations, so models retried the same
   * gated call until the run gave up (staging, 2026-12-08: three Bean &
   * Leaf runs executed zero operations this way).
   */
  gateMessage(name: string): string {
    if (name === "media_image_generate")
      return "Workflow gate: media_image_generate was not run because chat media artifacts use absolute URLs that a published project cannot reference. Use project_generate_image instead: it creates the image as a project asset with a relative path the page can reference (for example assets/hero.png).";
    if (name === "media_video_generate")
      return "Workflow gate: media_video_generate was not run because chat media artifacts use absolute URLs that a published project cannot reference. Use project_generate_video instead: it creates the clip as a project asset with a relative path the page can reference (for example assets/hero.mp4).";
    const reason = !this.wroteSource
      ? "no project file has been written yet — this workflow writes the page source first, then generates or imports assets, then validates and publishes"
      : this.nextEvidenceTool
        ? `the build is validated and the required next step is ${this.nextEvidenceTool}`
        : this.needsCorrection
          ? "the visual review requires corrections before anything else can proceed"
          : this.validated
            ? "the build is already validated"
            : "the current workflow stage does not include it";
    const allowed = this.allowedNow();
    return `Workflow gate: ${name} was not run because ${reason}. Currently allowed: ${allowed.length ? allowed.join(", ") : "(no project operation — the build is complete)"}. Continue with an allowed operation; do not repeat ${name} until its prerequisite is met.`;
  }

  observe(name: string, result: ToolExecutionResult) {
    if (name === "project_specialist_proposal") this.specialistAttempted = true;
    if (name === "project_generate_image" && !result.success) this.imageFailures++;
    if (authoringTools.has(name) || name === "project_validate") {
      this.validated = false;
      this.validationDispatch = undefined;
      this.currentPublished = false;
      this.reviewFinished = false;
    }
    if (name === "project_visual_review") {
      this.reviews++;
      const evidence = result.metadata;
      const widths = evidence?.viewportWidths;
      const accepted = result.success && !!this.validationDispatch && evidence?.dispatchId === this.validationDispatch &&
        evidence?.decision === "accepted" && typeof evidence?.upstreamModel === "string" &&
        evidence.upstreamModel.length > 0 && Array.isArray(widths) && viewportWidths.every(width=>widths.includes(width));
      // Only technical failures (page errors, failed requests, broken or
      // undecodable images, overflow, unresolved references) force an
      // automatic revision, and only for at most maxTechnicalRevisions
      // rounds inside this run. Reviews recorded before technical
      // findings were reported separately used decision "revise" for
      // them, so that shape still counts; a verdict carrying an
      // explicitly empty technicalFindings list is subjective-only and
      // never blocks delivery. A review that could not run at all is
      // incomplete, not a failure, and also never blocks.
      const technical = Array.isArray(evidence?.technicalFindings)
        ? evidence.technicalFindings.length > 0
        : !accepted && evidence?.decision === "revise";
      if (technical && this.technicalRevisions < maxTechnicalRevisions) {
        this.technicalRevisions++;
        this.needsCorrection = true;
      } else {
        this.needsCorrection = false;
      }
      this.reviewFinished = !this.needsCorrection;
    }
    if (!result.success) return;

    if (name === "project_read_file") this.sourceReads++;
    if (name === "project_write_file") { this.wroteSource=true;this.needsCorrection=false; }
    if (name === "project_validate") {
      this.validated = true;
      if (typeof result.metadata?.dispatchId === "string") this.validationDispatch = result.metadata.dispatchId;
    }
    if (name === "project_publish") {
      this.currentPublished = true;
      this.delivered = true;
      this.reviewFinished = !this.options.reviewEnabled || this.reviews >= 3;
    }
  }
}
