import { validateSpec, type Spec } from "@json-render/core";
import { i18n } from "./i18n.ts";
import { piCatalog } from "./pi-catalog.ts";
import { stripAnsi } from "./ansi.ts";
import { SpecView } from "./view.ts";

/** A requirement counts as satisfied at or above this probability. */
export const JUDGE_SATISFIED_THRESHOLD = 0.7;

/** One requirement verdict from the decision model. */
export interface JudgeRequirementVerdict {
  requirement: string;
  probability: number;
  satisfied: boolean;
}

/** Result of judging a UI against a list of requirements. */
export interface JudgeOutcome {
  model: string;
  requirements: JudgeRequirementVerdict[];
  allSatisfied: boolean;
  inputTokens: number;
}

/** Options for one judgement request. */
export interface JudgeOptions {
  /** Rendered screen/spec text; used when no spec is supplied. */
  artifact?: string;
  /** Spec to render to text before judging. */
  spec?: unknown;
  /** Requirements the UI must satisfy. */
  requirements: readonly string[];
  apiKey: string;
  model: string;
  endpoint: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof globalThis.fetch;
}

/** Render a spec to plain text suitable for judging. */
export function renderSpecForJudge(spec: unknown, width = 80): string {
  const invalid = () => new Error(i18n.t("judgeInvalidSpec"));
  let text: string;
  try {
    const parsed = piCatalog.validate(spec);
    if (!parsed.success || !parsed.data) throw invalid();
    // Optional bindings such as slots are inferred as unknown by the Pi catalog.
    const panel = parsed.data as Spec;
    if (!validateSpec(panel).valid) throw invalid();
    text = new SpecView({ spec: panel }).render(width).map(stripAnsi).join("\n").trim();
  } catch {
    // Bad bindings can also fail during rendering. Never send partial UI text.
    throw invalid();
  }
  if (!text) throw invalid();
  return text;
}

/** Choose the artifact text from an explicit artifact or a rendered spec. */
function resolveArtifact(options: JudgeOptions): string {
  if (options.spec !== undefined) return renderSpecForJudge(options.spec);
  const artifact = options.artifact?.trim();
  if (artifact) return artifact;
  throw new Error("Provide either artifact text or a spec to judge.");
}

/** Call the Decisions API with `noul` questions and turn them into verdicts. */
export async function judgeUi(options: JudgeOptions): Promise<JudgeOutcome> {
  if (options.requirements.length === 0) throw new Error("No requirements to judge.");
  const artifact = resolveArtifact(options);
  const questions = Object.fromEntries(
    options.requirements.map((requirement, index) => [
      `req_${index}`,
      { type: "noul", instructions: `Does this UI satisfy the requirement: ${requirement}` },
    ]),
  );
  const timeout = AbortSignal.timeout(Math.max(1, options.timeoutMs ?? 10000));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const response = await fetchImpl(options.endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: options.model, state: { ui: artifact }, questions }),
    signal,
    cache: "no-store",
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim().slice(0, 300);
    throw new Error(`Decision request failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}.`);
  }
  const raw = (await response.json().catch(() => null)) as {
    model?: unknown;
    answers?: Record<string, { type?: unknown; noul?: unknown; probability?: unknown; confidence?: unknown }>;
    usage?: { input_tokens?: unknown };
  } | null;
  if (!raw || typeof raw !== "object" || !raw.answers || typeof raw.answers !== "object") {
    throw new Error("Decision API returned no answers object.");
  }
  const requirements = options.requirements.map((requirement, index) => {
    const answer = raw.answers?.[`req_${index}`];
    const probability = answer && typeof answer === "object"
      ? (typeof answer.noul === "number" ? answer.noul : typeof answer.probability === "number" ? answer.probability : undefined)
      : undefined;
    if (typeof probability !== "number" || !Number.isFinite(probability)) {
      throw new Error(`Decision API returned no probability for requirement "${requirement}".`);
    }
    return { requirement, probability, satisfied: probability >= JUDGE_SATISFIED_THRESHOLD };
  });
  return {
    model: typeof raw.model === "string" && raw.model ? raw.model : options.model,
    requirements,
    allSatisfied: requirements.every((verdict) => verdict.satisfied),
    inputTokens: typeof raw.usage?.input_tokens === "number" ? raw.usage.input_tokens : 0,
  };
}
