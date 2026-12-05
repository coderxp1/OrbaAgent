import type { ToolExecutionResult } from "@orbaagent/shared";

const desktopWidths = [390, 768, 1440];
const authoringTools = new Set(["project_write_file", "project_run_command", "project_generate_image"]);

export class ProjectSkillWorkflow {
  private wroteSource = false;
  private readSource = false;
  private imageReady = false;
  private validated = false;
  private validationDispatch?: string;
  private reviewed = false;
  private reviews = 0;
  private requiresCorrection = false;

  constructor(
    private readonly options: {existingProject: boolean; requireVisualReview: boolean; requirePhotography: boolean},
  ) {}

  get reviewLimitReached() { return this.reviews >= 3 && !this.reviewed; }

  get nextEvidenceTool() {
    if (!this.options.requireVisualReview) return;
    if (this.allows("project_publish")) return "project_publish";
    if (this.allows("project_visual_review")) return "project_visual_review";
  }

  allows(name: string) {
    if (!this.wroteSource) {
      return name === "project_write_file" || (name === "project_read_file" && this.options.existingProject && !this.readSource);
    }
    if (name === "project_publish") {
      return this.validated && (!this.options.requireVisualReview || this.reviewed);
    }
    if (name === "project_visual_review") {
      return this.options.requireVisualReview && !!this.validationDispatch && !this.reviewed && !this.reviewLimitReached;
    }
    if (this.requiresCorrection) return name === "project_write_file" || name === "project_read_file" || name === "project_generate_image";
    if (name === "project_validate" && this.options.requirePhotography && !this.imageReady) return false;
    if (this.validationDispatch && this.options.requireVisualReview) return false;
    if (this.validated && !this.options.requireVisualReview) return false;
    return !this.reviewed;
  }

  observe(name: string, result: ToolExecutionResult) {
    // An unsuccessful write or command can still change files.
    if (authoringTools.has(name) || name === "project_validate") {
      this.validated = false;
      this.validationDispatch = undefined;
      this.reviewed = false;
    }
    if (name === "project_visual_review") {
      this.reviews++;
      if (result.metadata?.decision === "revise") {
        this.requiresCorrection = true;
        this.validated = false;
        this.validationDispatch = undefined;
      }
    }
    if (!result.success) return;

    if (name === "project_read_file") this.readSource = true;
    if (name === "project_write_file") {this.wroteSource = true;this.requiresCorrection = false;}
    if (name === "project_generate_image") this.imageReady = true;
    if (name === "project_validate") {
      this.validated = true;
      const dispatch = result.metadata?.dispatchId;
      if (typeof dispatch === "string") this.validationDispatch = dispatch;
    }

    if (name === "project_visual_review") {
      const evidence = result.metadata;
      const widths = evidence?.viewportWidths;
      this.reviewed = !!this.validationDispatch && evidence?.dispatchId === this.validationDispatch &&
        evidence?.decision === "accepted" && typeof evidence?.upstreamModel === "string" &&
        evidence.upstreamModel.length > 0 && Array.isArray(widths) &&
        desktopWidths.every(width => widths.includes(width));
    }
  }
}
