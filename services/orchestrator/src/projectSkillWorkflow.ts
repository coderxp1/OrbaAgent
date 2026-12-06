import type { ToolExecutionResult } from "@orbaagent/shared";

const viewportWidths = [390, 768, 1440];
const authoringTools = new Set(["project_write_file", "project_run_command", "project_generate_image", "project_import_font"]);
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
    if (name === "project_specialist_proposal") return !this.specialistAttempted && !this.wroteSource && !this.validated;
    if (name === "project_publish") return this.validated && !this.currentPublished;
    if (name === "project_visual_review") return this.nextEvidenceTool === name;
    if (this.nextEvidenceTool || this.complete) return false;
    if (!this.wroteSource) return name === "project_write_file" ||
      (this.options.existingProject &&
        (name === "project_validate" || (name === "project_read_file" && this.sourceReads < 3)));
    if (name === "project_generate_image" && this.imageFailures >= 2) return false;
    if (this.needsCorrection) return name === "project_write_file" || name === "project_read_file" || name === "project_generate_image" || name === "project_import_font";
    return !this.validated;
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
