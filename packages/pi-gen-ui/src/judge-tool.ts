import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Spec } from "@json-render/core";
import { Type } from "typebox";
import { resolveComposition, type CompositionAvailability } from "./compose.ts";
import type { JsonRenderConfig } from "./config.ts";
import { i18n } from "./i18n.ts";
import { judgeUi, type JudgeRequirementVerdict } from "./judge.ts";
import { TYPESAFE_ENDPOINT } from "./typesafe.ts";

const judgeUiSchema = Type.Object({
  requirements: Type.Array(Type.String(), {
    description: "Requirements the UI must satisfy; each becomes one noul probability.",
  }),
  artifact: Type.Optional(
    Type.String({ description: "Rendered screen or spec text to judge; used when spec is omitted." }),
  ),
  spec: Type.Optional(Type.Any({ description: "json-render spec to render to text and judge." })),
  model: Type.Optional(
    Type.String({ description: "Decision model id; defaults to the escalation model or configured model." }),
  ),
});

/** Structured result of one judge_ui call. */
export interface JudgeUiDetails {
  verdicts?: JudgeRequirementVerdict[];
  allSatisfied?: boolean;
  model?: string;
  inputTokens?: number;
  error?: string;
}

/** Options for the judge tool factory. */
export interface JudgeUiToolOptions {
  getConfig(): JsonRenderConfig;
  getAvailability(): CompositionAvailability;
}

/** Build the `judge_ui` tool, sharing the composition transport and key. */
export function createJudgeUiTool(
  options: JudgeUiToolOptions,
): ToolDefinition<typeof judgeUiSchema, JudgeUiDetails> {
  return defineTool({
    name: "judge_ui",
    label: "Judge UI",
    description: i18n.t("judgeToolDescription"),
    promptSnippet: i18n.t("judgeToolSnippet"),
    promptGuidelines: [i18n.t("judgeGuideline")],
    parameters: judgeUiSchema,

    async execute(_toolCallId, params, signal): Promise<{
      content: { type: "text"; text: string }[];
      details: JudgeUiDetails;
    }> {
      const config = options.getConfig();
      if (!config.enabled) return { content: [{ type: "text", text: i18n.t("toolDisabled") }], details: { error: i18n.t("toolDisabled") } };
      const availability = options.getAvailability();
      if (!availability.available) {
        const text = availability.reason === "disabled"
          ? i18n.t("composeDisabled")
          : availability.reason === "unsupportedCore"
            ? i18n.t("composeUnsupportedCore")
            : i18n.t("composeMissingKey", { provider: config.composition.provider });
        return { content: [{ type: "text", text }], details: { error: text } };
      }
      if (!Array.isArray(params.requirements) || params.requirements.length === 0) {
        const text = i18n.t("judgeNoRequirements");
        return { content: [{ type: "text", text }], details: { error: text } };
      }
      const resolved = resolveComposition({ config });
      if (!resolved) {
        const text = i18n.t("composeMissingKey", { provider: config.composition.provider });
        return { content: [{ type: "text", text }], details: { error: text } };
      }
      if (resolved.provider !== "typesafe") {
        const text = i18n.t("judgeUnsupportedProvider");
        return { content: [{ type: "text", text }], details: { error: text } };
      }
      if (!params.artifact?.trim() && !params.spec) {
        const text = i18n.t("judgeMissingInput");
        return { content: [{ type: "text", text }], details: { error: text } };
      }
      const model = params.model?.trim() || resolved.escalateModel || resolved.model;
      try {
        const outcome = await judgeUi({
          requirements: params.requirements,
          ...(params.artifact === undefined ? {} : { artifact: params.artifact }),
          ...(params.spec === undefined ? {} : { spec: params.spec as Spec }),
          apiKey: resolved.apiKey,
          model,
          endpoint: resolved.endpoint ?? TYPESAFE_ENDPOINT,
          timeoutMs: config.composition.timeoutMs,
          ...(signal === undefined ? {} : { signal }),
        });
        const satisfied = outcome.requirements.filter((verdict) => verdict.satisfied).length;
        const lines = [
          i18n.t("judgeSummary", {
            model: outcome.model,
            satisfied,
            total: outcome.requirements.length,
          }),
          ...outcome.requirements.map(
            (verdict) => `${verdict.satisfied ? "✓" : "✗"} ${verdict.requirement} (p=${verdict.probability.toFixed(2)})`,
          ),
        ];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            verdicts: outcome.requirements,
            allSatisfied: outcome.allSatisfied,
            model: outcome.model,
            inputTokens: outcome.inputTokens,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const text = i18n.t("judgeFailed", { error: message });
        return { content: [{ type: "text", text }], details: { error: text, model } };
      }
    },

    renderCall(args, theme) {
      const count = Array.isArray(args.requirements) ? args.requirements.length : 0;
      return new Text(`${theme.fg("toolTitle", theme.bold("judge_ui"))} ${theme.fg("dim", `${count} requirements`)}`, 0, 0);
    },
  });
}
