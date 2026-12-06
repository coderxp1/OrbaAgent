# Orba landing page model benchmark

Use one independent project per candidate and per brief. Pin the Orba release, worker image, browser build, model IDs, asset checksums and scoring rubric before the first run. Use the same signed project tools, local font library, dependency policy, screenshot sizes and per-run budget. Keep a separate, unchanged production route for normal customer traffic.

## Candidates

- IONOS GPT-OSS 120B `openai/gpt-oss-120b`. Record the resolved model and account usage. Compare implementation with references distilled into the same textual brief supplied to all candidates. Use the existing IONOS Mistral Small vision route for the shared correction pass.
- Claude Sonnet 5.5 `claude-sonnet-5-5` and Claude Opus 5.5 `claude-opus-5-5`. Test with a first-party Anthropic API workspace and scoped server-side key after approval. Verify access via Models API, then test Messages API tool calls and screenshot input before the paid benchmark. Log returned model, usage and request ID on every phase. Add a separate image-input round so any benefit from direct reference vision is visible.

## Briefs and assets

1. Build a premium site for an independent dog-walking business with original professional photography, distinctive typography, responsive composition and a frontend booking demonstration.
2. Build a dark landing page for a developer product. Use the restraint of the Vercel references as a direction for contrast, typography and visual hierarchy. Create an original brand and hero. Give users a working example flow.

Use user-approved references only. Freeze the same local images, licensed fonts and copy facts per brief. Keep image generation out of the comparison run by providing identical campaign assets. Time any separate image generation round independently.

## Evidence and scoring

Capture 1440 × 1000 and 390 × 844 before and after one correction. Capture 768 × 1000 for responsive diagnostics. Blind the screenshots to provider and randomize order. Have people score each item from 1 to 5 with a concrete reason.

| Criterion | Weight | Evidence |
| --- | ---: | --- |
| First-screen impact | 30% | Headline, main action, image or product focal point, contrast and mobile reading order |
| Brand coherence | 15% | Palette, voice, imagery and composition feel connected throughout |
| Typography | 15% | Distinct hierarchy, intentional line breaks, verified local fonts |
| Photography or product imagery | 15% | Art direction, placement, crop, credibility and assets at mobile and desktop |
| Responsive composition | 10% | Readable, intentional layout at all three widths |
| Function and accessibility | 15% | Menu, keyboard, main action and demo flow, with browser measurements |

Record source and ZIP hashes, screenshot paths, build ID, review findings, actual incoming and outgoing tokens, elapsed time and provider charges. Include failed attempts and artifacts in the results. Keep normal preview eligibility independent of design scores.

## Cost estimate before activation

At 100,000 input and 25,000 output tokens per completed website, estimated first-party inference is $0.45 for Sonnet and $0.90 for Opus. A budget of 250,000 input and 50,000 output tokens is $1.00 and $2.00 respectively at base rates. Estimates exclude the shared worker, image generation and other billed features. Use provider-reported usage and current prices for actual costs.

Provider sources

- [Claude models and IDs](https://platform.claude.com/docs/en/models/overview)
- [Claude Messages API](https://platform.claude.com/docs/en/api/messages/create)
- [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing)
