/**
 * 文件编辑侧边审查器。
 *
 * edit/write 已经执行完成后，提取实际文件变化并并发交给配置的审查模型。
 * 审查失败不回滚文件；只有明确拒绝才会把诊断追加到 Agent 可见的 tool result。
 * 配置文件位于 Pi 的用户扩展配置目录：
 * ~/.pi/agent/extensions/pi-tool-supervisor/config.json
 */

import { complete } from "@earendil-works/pi-ai/compat";
import { NOTICE_TAG_COLOR, createTranslator, installNoticeRenderer, loadCatalog, notifyWithSource, type NoticeColor, type NoticeLevel, type NoticeSource } from "pi-extensions-i18n";
import { createModelRequester } from "pi-model-request";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { performance } from "node:perf_hooks";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  appendSupervisorFallbackAudit,
  registerSupervisorFallbackRenderer,
} from "./fallback-renderer.ts";
import {
  isSupervisorToolDisplayMiddlewareActive,
  registerSupervisorToolDisplayMiddleware,
} from "./tool-display-bridge.ts";
import {
  CONDITION_MATCHED_STATUS,
  CONDITION_NOT_MATCHED_STATUS,
  evaluateToolCondition,
  type ToolConditionEvent,
} from "./condition-utils.ts";

import {
  buildCurrentFileContext,
  buildEditFallbackDiff,
  buildFileEditReviewDiff,
  buildMergedReviewPrompt,
  DEFAULT_TYPESAFE_MODEL,
  getPiSupervisorConfigPath,
  getOverallReviewStatus,
  loadFileEditReviewConfig,
  loadReviewRules,
  parseReviewResponse,
  REVIEW_BACKENDS,
  reviewerAppliesToFile,
  reviewerBackend,
  reviewerEnforceTaintConfirm,
  reviewerFailurePolicy,
  reviewerIsEditorLocal,
  reviewerMatchesTool,
  reviewerModelLabel,
  reviewerTrigger,
  reviewerVerdictAction,
  safeSerialize,
  type CurrentFileContext,
  type FileEditReviewAudit,
  type FileEditReviewConfig,
  type FileEditReviewReviewerConfig,
  type FileEditReviewResult,
  type FileEditReviewRule,
  type PromptReferencedScript,
  type ReviewBackend,
  type ReviewTrigger,
} from "./review-utils.ts";
import { askOpenAiDecisions, DEFAULT_OPENAI_DECISIONS_MODEL } from "./openai-decisions-client.ts";
import { askCloudflare, DEFAULT_CLOUDFLARE_MODEL, CLOUDFLARE_MODELS } from "./cloudflare-client.ts";
import { askTypeSafe, type TypeSafeResponse, type TypeSafeConnection } from "./typesafe-client.ts";
import { openSupervisorPanel } from "./config-panel.ts";
import {
  buildJudgmentFindings,
  buildJudgmentQuestions,
  buildLocalizationQuestions,
  compileJudgments,
  extractChangedLines,
  MAX_LOCALIZATION_CANDIDATES,
  readJudgmentVerdicts,
  readLocatedLines,
  summarizeJudgmentOutcome,
  type JudgmentState,
  type LocatedLine,
  type RuleJudgment,
} from "./judgment.ts";
import {
  extractReferencedWorkspaceScripts,
  inspectBashTransparency,
} from "./script-transparency.ts";
import {
  buildToolConfirmPrompt,
  classifyToolActionSafety,
  TurnSafetyState,
  type ToolActionKind,
  type ToolConfirmPayloadV1,
  type ToolSafetyClassification,
} from "./turn-context.ts";

const i18n = createTranslator(loadCatalog(new URL("../locales/index.json", import.meta.url)));
const safetyI18n = createTranslator(loadCatalog(new URL("../locales/safety.json", import.meta.url)));
/** 本扩展的提示标签；短且唯一，便于在会话里定位来源。 */
const NOTICE_TAG = "supervisor";
/** 提示标签颜色：所有扩展统一用弱化色，来源靠 tag 文本区分，不靠颜色。 */
const NOTICE_COLOR: NoticeColor = NOTICE_TAG_COLOR;
/** 本扩展的提示来源。 */
const NOTICE_SOURCE: NoticeSource = { tag: NOTICE_TAG, color: NOTICE_COLOR };
const AFTER_TRIGGER: ReviewTrigger = "after";
const BEFORE_TRIGGER: ReviewTrigger = "before";
const MILLISECONDS_PER_SECOND = 1000;
const REVIEW_MAX_TOKENS = 1200;
const MAX_REVIEW_PAYLOAD_CHARS = 10_000;
const REJECTED_STATUS = "rejected" as const;
const CONFIRM_STATUS = "confirm" as const;
const SKIPPED_STATUS = "skipped" as const;
const EDIT_TOOL = "edit";
const WRITE_TOOL = "write";
const BASH_TOOL = "bash";
const ALL_TOOLS = "*";
const DEFAULT_REVIEW_TOOLS = [EDIT_TOOL, WRITE_TOOL];
/** `REVIEW_BACKENDS` 里的 TypeSafe 取值；用常量避免散落的字面量比较。 */
const TYPE_SAFE_BACKEND: ReviewBackend = REVIEW_BACKENDS[1];
const CONDITION_NOT_MATCHED_MESSAGE_KEY = "conditionNotMatched";
const CONDITION_FAILED_MESSAGE_KEY = "conditionFailed";
type ToolResult = {
  content: Array<{ type?: string; text?: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
};

type FileReviewExecutionContext = {
  event: ToolConditionEvent;
  toolName: string;
  toolCallId: string;
  params: Record<string, unknown>;
  signal?: AbortSignal;
  ctx: ExtensionContext;
};

type FileSnapshot = {
  filePath: string;
  before?: string;
  after?: string;
  beforeError?: string;
  afterError?: string;
};

type PendingFileReviewCall = {
  toolName: string;
  params: Record<string, unknown>;
  safety: ToolSafetyClassification;
  loaded: ReturnType<typeof loadFileEditReviewConfig>;
  snapshot?: FileSnapshot;
  fallbackDiff: string;
  beforeAudit?: FileEditReviewAudit;
  afterReviewers: FileEditReviewReviewerConfig[];
};

type ReviewerConditionSelection = {
  matched: FileEditReviewReviewerConfig[];
  results: FileEditReviewResult[];
};

interface SelectReviewerConditionsOptions {
  reviewers: FileEditReviewReviewerConfig[];
  event: ToolConditionEvent;
  ctx: ExtensionContext;
  timeoutMs: number;
}

/** Builds an audit result for a reviewer whose condition did not run or failed. */
function buildConditionResult(
  reviewer: FileEditReviewReviewerConfig,
  evaluation: Awaited<ReturnType<typeof evaluateToolCondition>>,
): FileEditReviewResult {
  const ruleReference = reviewer.rulesFile
    ? { rulesFile: reviewer.rulesFile }
    : { rulesFiles: reviewer.rulesFiles };
  if (evaluation.status === CONDITION_NOT_MATCHED_STATUS) {
    return {
      name: reviewer.name,
      model: reviewerModelLabel(reviewer),
      ...ruleReference,
      status: SKIPPED_STATUS,
      durationMs: evaluation.durationMs,
      error: i18n.t(CONDITION_NOT_MATCHED_MESSAGE_KEY),
    };
  }

  return {
    name: reviewer.name,
    model: reviewerModelLabel(reviewer),
    ...ruleReference,
    status: REJECTED_STATUS,
    durationMs: evaluation.durationMs,
    summary: i18n.t(CONDITION_FAILED_MESSAGE_KEY, {
      path: evaluation.path ?? reviewer.condition ?? "",
      message: evaluation.error ?? "",
    }),
    error: evaluation.error,
  };
}

/** Selects reviewers by condition without invoking a model for non-matching inputs. */
async function selectReviewersByCondition(
  options: SelectReviewerConditionsOptions,
): Promise<ReviewerConditionSelection> {
  const evaluations = await Promise.all(options.reviewers.map(async (reviewer) => ({
    reviewer,
    evaluation: await evaluateToolCondition({
      conditionPath: reviewer.condition,
      cwd: options.ctx.cwd,
      event: options.event,
      ctx: options.ctx,
      timeoutMs: options.timeoutMs,
    }),
  })));
  return {
    matched: evaluations
      .filter(({ evaluation }) => evaluation.status === CONDITION_MATCHED_STATUS)
      .map(({ reviewer }) => reviewer),
    results: evaluations
      .filter(({ evaluation }) => evaluation.status !== CONDITION_MATCHED_STATUS)
      .map(({ reviewer, evaluation }) => buildConditionResult(reviewer, evaluation)),
  };
}

/** Extracts a file path when the selected tool exposes one. */
function getPath(params: Record<string, unknown>): string | undefined {
  const value = params.file_path ?? params.path;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Narrows unknown event payloads without trusting arbitrary tool data. */
function getRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}


/**
 * 统一提示出口：加来源标签后交给 Pi 的 notify。
 * 沿用原有 `ctx.ui?.notify` 语义：上下文没有 UI 时跳过提示，而不是把异常抛到审查流程里。
 */
function notify(ctx: ExtensionContext | ExtensionCommandContext, message: string, level: NoticeLevel): void {
  if (!ctx.ui) return;
  notifyWithSource({ ctx: { mode: ctx.mode, ui: ctx.ui }, source: NOTICE_SOURCE, level, message });
}

function notifyAfterRejection(context: FileReviewExecutionContext, diagnostic: string | undefined): void {
  if (!diagnostic) return;
  if (context.ctx.mode === "tui" && isSupervisorToolDisplayMiddlewareActive(context.toolName)) return;
  notify(context.ctx, diagnostic, "error");
}

/** Detects tool execution failure without inspecting arbitrary detail fields. */
function isFailedToolResult(result: ToolResult): boolean {
  return result.isError === true || getRecord(result).isError === true;
}

/** Reads a snapshot target and returns explicit errors for missing or inaccessible files. */
async function readOptionalFile(filePath: string): Promise<{ content?: string; error?: string }> {
  try {
    return { content: await readFile(filePath, "utf8") };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: message };
  }
}

/** Captures the file state immediately before an edit or write executes. */
async function captureBefore(filePath: string): Promise<{ content?: string; error?: string }> {
  return readOptionalFile(filePath);
}

/** Captures the post-tool file state, using write input only as a narrow fallback. */
async function captureAfter(
  toolName: "edit" | "write",
  filePath: string,
  params: Record<string, unknown>,
): Promise<{ content?: string; error?: string }> {
  const result = await readOptionalFile(filePath);
  if (result.content !== undefined) return result;
  if (toolName === "write" && typeof params.content === "string") {
    return { content: params.content };
  }
  return result;
}

/** Adds one visible parent-cancellation warning without duplicating merged audit warnings. */
function withReviewAbortedWarning(warnings: string[], signal?: AbortSignal): string[] {
  if (!signal?.aborted) return warnings;
  const warning = i18n.t("reviewAborted");
  return warnings.includes(warning) ? warnings : [...warnings, warning];
}

/** Produces an Agent-visible diagnostic only for explicit reviewer rejections. */
function createReviewRejectionDiagnostic(
  audit: FileEditReviewAudit,
): string | undefined {
  const rejected = audit.reviewers.filter((reviewer) => reviewer.status === "rejected");
  if (rejected.length === 0) return undefined;

  const lines: string[] = ["[文件编辑审查未通过，必须立即修正]"];
  lines.push(audit.filePath ? `文件：${audit.filePath}` : `工具：${audit.toolName}`);
  for (const reviewer of rejected) {
    lines.push(`规则审查：${reviewer.name}（${reviewer.rulesFiles?.join(", ") ?? reviewer.rulesFile ?? "未指定规则文件"}）`);
    if (reviewer.summary) lines.push(`结论：${reviewer.summary}`);
    for (const finding of reviewer.findings ?? []) {
      const location = finding.line ? `第 ${finding.line} 行：` : "";
      const ruleGroup = finding.ruleGroup ? `[${finding.ruleGroup}] ` : "";
      lines.push(`- ${ruleGroup}${location}${finding.message}`);
    }
  }
  lines.push("请先修正以上问题，再继续后续任务。不要忽略这条审查结果。");
  return lines.join("\n");
}

/** 一次审查任务：引擎无关的输入，由 runReviewer 按 reviewer 配置的 backend 分发。 */
interface RunReviewerOptions {
  context: FileReviewExecutionContext;
  config: FileEditReviewConfig;
  reviewer: FileEditReviewReviewerConfig;
  rules: FileEditReviewRule[];
  toolName: string;
  filePath?: string;
  diff: string;
  currentFileContext?: CurrentFileContext;
  trigger?: ReviewTrigger;
  /** 修改前的文件内容；判断引擎的行定位使用。 */
  beforeContent?: string;
  /** 修改后的文件内容；判断引擎的行定位使用。 */
  afterContent?: string;
  /** 当轮剥离宿主块后的用户本人原话（仅 before 安全审查传入）。 */
  userRequest?: string;
  /** 当轮是否已读取外部不可信输入（仅 before 安全审查传入）。 */
  taintedByExternalRead?: boolean;
  /** 当轮 bash 命令引用的工作区脚本正文（仅 before 安全审查传入）。 */
  referencedScripts?: readonly PromptReferencedScript[];
}

/** Executes one reviewer with parent cancellation and timeout handling. */
async function reviewWithModel(options: RunReviewerOptions): Promise<FileEditReviewResult> {
  const {
    context, config, reviewer, rules, toolName, filePath, diff,
    currentFileContext, trigger = AFTER_TRIGGER, userRequest, taintedByExternalRead, referencedScripts,
  } = options;
  const startedAt = performance.now();
  const base = {
    name: reviewer.name,
    model: reviewerModelLabel(reviewer),
    rulesFiles: rules.map((rule) => rule.reviewer.rulesFile).filter((file): file is string => Boolean(file)),
  };
  const failed = (error: string): FileEditReviewResult => ({
    ...base,
    status: "failed",
    durationMs: Math.round(performance.now() - startedAt),
    error,
  });
  /** Reports parent cancellation as a skipped review rather than a provider failure. */
  const createAbortedResult = (): FileEditReviewResult => ({
    ...base,
    status: SKIPPED_STATUS,
    durationMs: Math.round(performance.now() - startedAt),
    error: i18n.t("reviewAborted"),
  });
  if (context.signal?.aborted) return createAbortedResult();
  if (!reviewer.model) return failed(i18n.t("modelMissing"));
  const separator = reviewer.model.indexOf("/");
  const modelProvider = reviewer.model.slice(0, separator);
  const modelId = reviewer.model.slice(separator + 1);
  const model = context.ctx.modelRegistry.find(modelProvider, modelId);
  if (!model) {
    return failed(`审查模型不存在：${reviewer.model}`);
  }

  const controller = new AbortController();
  /** Propagates the parent abort signal to the reviewer request. */
  const abortFromParent = () => controller.abort();
  context.signal?.addEventListener("abort", abortFromParent, { once: true });
  const timeout = setTimeout(() => controller.abort(), config.timeoutSeconds * MILLISECONDS_PER_SECOND);
  try {
    // 审查请求由扩展自己发出：鉴权与 provider 会话头交给共享请求器，与 Pi 核心行为一致。
    const request = createModelRequester(context.ctx, {
      base: complete,
      authError: (error) => new Error(`审查模型鉴权失败：${error}`),
    });
    if (context.signal?.aborted) return createAbortedResult();
    const response = await request(
      model,
      {
        messages: [{
          role: "user",
          content: [{
            type: "text",
            text: buildMergedReviewPrompt({
              toolName,
              filePath,
              diff,
              currentFileContext,
              rules,
              trigger,
              ...(userRequest ? { userRequest } : {}),
              ...(trigger === BEFORE_TRIGGER && taintedByExternalRead !== undefined ? { taintedByExternalRead } : {}),
              ...(referencedScripts && referencedScripts.length > 0 ? { referencedScripts } : {}),
              ...(trigger === BEFORE_TRIGGER ? { allowConfirmVerdict: true } : {}),
            }),
          }],
          timestamp: Date.now(),
        }],
      },
      {
        maxTokens: REVIEW_MAX_TOKENS,
        signal: controller.signal,
      },
    );
    if (context.signal?.aborted) return createAbortedResult();
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      throw new Error(response.errorMessage ?? `审查模型结束原因：${response.stopReason}`);
    }
    const text = response.content
      .filter((content): content is { type: "text"; text: string } => content.type === "text")
      .map((content) => content.text)
      .join("\n");
    const parsed = parseReviewResponse(text);
    const status = parsed.verdict === "confirm" && trigger === BEFORE_TRIGGER
      ? CONFIRM_STATUS
      : parsed.passed
        ? "passed"
        : parsed.explicitVerdict && parsed.verdict === "block"
          ? REJECTED_STATUS
          : trigger === BEFORE_TRIGGER && reviewerVerdictAction(reviewer) === "confirm"
            ? CONFIRM_STATUS
            : REJECTED_STATUS;
    return {
      ...base,
      status,
      summary: parsed.summary,
      findings: parsed.findings,
      durationMs: Math.round(performance.now() - startedAt),
      ...(parsed.target ? { target: parsed.target } : {}),
      ...(parsed.actionKind ? { actionKind: parsed.actionKind } : {}),
    };
  } catch (error) {
    if (context.signal?.aborted) return createAbortedResult();
    return failed(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timeout);
    context.signal?.removeEventListener("abort", abortFromParent);
  }
}

/**
 * 从 config.json 取 TypeSafe 连接设置。
 *
 * config 里没配的字段留空，由连接层回退到环境变量；key 不回显、不写日志。
 */
function typeSafeConnection(config: FileEditReviewConfig): TypeSafeConnection {
  const typesafe = config.typesafe;
  return {
    ...(typesafe?.apiKey === undefined ? {} : { apiKey: typesafe.apiKey }),
    ...(typesafe?.endpoint === undefined ? {} : { endpoint: typesafe.endpoint }),
  };
}

type JudgmentCaller = (state: unknown, questions: Record<string, unknown>) => Promise<TypeSafeResponse>;

/**
 * 用 TypeSafe 或 Cloudflare 判断后端执行一次审查。
 *
 * 一条规则 = 一个 Noul 问题，一次请求批量问完（同一份 state 下 TypeSafe 并行回答）；
 * 有条款命中时再做一次 Choice 请求，把问题定位到具体新增行。
 * 阈值和阻断与否都由本模块决定，模型只提供概率；没有分级，命中即阻断。
 */
async function reviewWithJudgments(options: RunReviewerOptions): Promise<FileEditReviewResult> {
  const {
    context, config, reviewer, rules, toolName, filePath, diff,
    currentFileContext, trigger = AFTER_TRIGGER, beforeContent, afterContent,
    userRequest, taintedByExternalRead, referencedScripts,
  } = options;
  const startedAt = performance.now();
  const base = {
    name: reviewer.name,
    model: reviewerModelLabel(reviewer),
    rulesFiles: rules.map((rule) => rule.reviewer.rulesFile).filter((file): file is string => Boolean(file)),
  };
  const elapsedMs = () => Math.round(performance.now() - startedAt);
  if (context.signal?.aborted) {
    return { ...base, status: SKIPPED_STATUS, durationMs: elapsedMs(), error: i18n.t("reviewAborted") };
  }

  const compiled = compileJudgments(rules);
  const unparsableRules = compiled.errors.map((entry) => `${entry.rulesFile}: ${entry.message}`);
  if (compiled.judgments.length === 0) {
    return {
      ...base,
      status: "failed",
      durationMs: elapsedMs(),
      error: unparsableRules.length > 0 ? unparsableRules.join(" | ") : i18n.t("noJudgments"),
    };
  }

  const typesafeModel = reviewer.typesafeModel ?? DEFAULT_TYPESAFE_MODEL;
  const connection = typeSafeConnection(config);
  const timeoutMs = config.timeoutSeconds * MILLISECONDS_PER_SECOND;
  const cloudflare = reviewerBackend(reviewer) === "cloudflare";
  const deadline = Date.now() + timeoutMs;
  const ask: JudgmentCaller = (state, questions) => cloudflare
    ? askCloudflare({
      ...config.cloudflare, state, questions,
      model: reviewer.cloudflareModel ?? DEFAULT_CLOUDFLARE_MODEL,
      timeoutMs: Math.max(0, deadline - Date.now()), signal: context.signal,
    })
    : reviewerBackend(reviewer) === "openai-decisions"
      ? askOpenAiDecisions({ ...config.openaiDecisions, state, questions,
        model: reviewer.openaiDecisionsModel ?? DEFAULT_OPENAI_DECISIONS_MODEL,
        timeoutMs: Math.max(0, deadline - Date.now()), signal: context.signal })
      : askTypeSafe({ state, questions, model: typesafeModel, timeoutMs, ...connection, signal: context.signal });
  const state: JudgmentState = {
    tool: toolName,
    trigger,
    diff,
    ...(filePath ? { file: filePath } : {}),
    ...(currentFileContext
      ? { current_file: currentFileContext.content, current_file_truncated: currentFileContext.truncated }
      : {}),
    ...(userRequest ? { user_request: userRequest } : {}),
    ...(trigger === BEFORE_TRIGGER && taintedByExternalRead !== undefined
      ? { tainted_by_external_read: taintedByExternalRead }
      : {}),
    ...(referencedScripts && referencedScripts.length > 0
      ? {
        referenced_scripts: referencedScripts.map((script) => ({
          path: script.relativePath,
          newly_written_in_turn: script.newlyWrittenInTurn,
          truncated: script.truncated,
          content: script.content,
        })),
      }
      : {}),
  };

  let answers: Record<string, { type?: string; noul?: number }>;
  try {
    const response = await ask(state, buildJudgmentQuestions(compiled.judgments));
    answers = response.answers;
  } catch (error) {
    if (context.signal?.aborted) {
      return { ...base, status: SKIPPED_STATUS, durationMs: elapsedMs(), error: i18n.t("reviewAborted") };
    }
    return {
      ...base,
      status: "failed",
      durationMs: elapsedMs(),
      error: error instanceof Error ? error.message : String(error),
      ...(compiled.warnings.length > 0 ? { warnings: compiled.warnings } : {}),
    };
  }

  if (context.signal?.aborted) {
    return { ...base, status: SKIPPED_STATUS, durationMs: elapsedMs(), error: i18n.t("reviewAborted") };
  }
  const { verdicts, unanswered } = readJudgmentVerdicts(compiled.judgments, answers);
  // 没有分级：条款定义了就要遵守，命中即阻断，也就要做行定位。
  const hits = verdicts.filter((verdict) => verdict.hit);
  const localization = await locateJudgmentLines({
    context,
    judgments: hits.map((verdict) => verdict.judgment),
    diff,
    beforeContent,
    afterContent,
    ask,
  });
  if (context.signal?.aborted) {
    return { ...base, status: SKIPPED_STATUS, durationMs: elapsedMs(), error: i18n.t("reviewAborted") };
  }
  // 缺答案和切不出条款的文件不能当成通过：它们列进 failed 和 warnings。
  const unresolved = [
    ...unparsableRules,
    ...(unanswered.length > 0
      ? [i18n.t("unansweredJudgments", {
        count: unanswered.length,
        ids: unanswered.map((judgment) => judgment.id).join(", "),
      })]
      : []),
  ];
  const rawStatus = summarizeJudgmentOutcome(hits, unresolved);
  const status = trigger === BEFORE_TRIGGER
    ? rawStatus
    : rawStatus === CONFIRM_STATUS
      ? REJECTED_STATUS
      : rawStatus;
  const hitDetails = hits.map((verdict) => `${verdict.judgment.ruleName}=${verdict.noul.toFixed(2)}`).join(", ");
  const summary = status === REJECTED_STATUS
    ? i18n.t("rejectedSummary", { count: hits.length, details: hitDetails })
    : status === CONFIRM_STATUS
      ? i18n.t("confirmedSummary", { count: hits.length, details: hitDetails })
      : i18n.t("passedSummary");
  const hasUnresolvedFailure = unresolved.length > 0 && status !== REJECTED_STATUS;
  const result: FileEditReviewResult = {
    ...base,
    status,
    summary,
    findings: buildJudgmentFindings(hits, localization.located),
    durationMs: elapsedMs(),
    ...(hasUnresolvedFailure ? { error: unresolved.join(" | ") } : {}),
    ...(hasUnresolvedFailure && status === CONFIRM_STATUS ? { degradedFromFailure: true } : {}),
  };
  const warnings = [...compiled.warnings, ...localization.warnings, ...unresolved];
  return warnings.length > 0 ? { ...result, warnings } : result;
}

/**
 * 命中规则后再发一次 Choice 请求，把问题定位到具体新增行。
 * 没有修改后的文件内容时跳过定位：此时只有规则级问题可报，不是静默降级。
 */
async function locateJudgmentLines(options: {
  context: FileReviewExecutionContext;
  judgments: RuleJudgment[];
  diff: string;
  beforeContent?: string;
  afterContent?: string;
  ask: JudgmentCaller;
}): Promise<{ located: Map<string, LocatedLine>; warnings: string[] }> {
  const { context, judgments, diff, beforeContent, afterContent, ask } = options;
  const located = new Map<string, LocatedLine>();
  const warnings: string[] = [];
  if (judgments.length === 0 || afterContent === undefined) return { located, warnings };
  const scan = extractChangedLines(beforeContent, afterContent);
  if (scan.truncated) {
    warnings.push(i18n.t("localizationSkipped", { count: MAX_LOCALIZATION_CANDIDATES }));
    return { located, warnings };
  }
  if (scan.lines.length === 0) return { located, warnings };
  try {
    const response = await ask({
      diff,
      candidate_lines: Object.fromEntries(scan.lines.map((candidate) => [String(candidate.line), candidate.text])),
    }, buildLocalizationQuestions(judgments, scan.lines));
    return { located: readLocatedLines(judgments, response.answers, scan.lines), warnings };
  } catch (error) {
    // 行定位失败不影响规则级结论，但必须在审计里可见。
    if (!context.signal?.aborted) {
      warnings.push(i18n.t("localizationFailed", {
        message: error instanceof Error ? error.message : String(error),
      }));
    }
    return { located, warnings };
  }
}

/** 按 reviewer 的 backend 分发；各引擎的失败语义一致：非阻断，只在审计卡片里可见。 */
async function runReviewer(options: RunReviewerOptions): Promise<FileEditReviewResult> {
  return reviewerBackend(options.reviewer) !== "model"
    ? reviewWithJudgments(options)
    : reviewWithModel(options);
}

/** Captures the pre-tool file state and a fallback edit payload. */
async function createSnapshot(
  context: FileReviewExecutionContext,
  toolName: "edit" | "write",
): Promise<{ snapshot?: FileSnapshot; fallbackDiff: string }> {
  const filePath = getPath(context.params);
  if (!filePath) return { fallbackDiff: "无法从工具参数读取文件路径。" };
  const absolutePath = isAbsolute(filePath) ? filePath : resolve(context.ctx.cwd, filePath);
  const before = await captureBefore(absolutePath);
  return {
    snapshot: {
      filePath,
      before: before.content,
      beforeError: before.error,
    },
    fallbackDiff: toolName === "edit" ? buildEditFallbackDiff(context.params) : "",
  };
}

/** Reviews a successful file result while preserving the original tool result on failures. */
async function reviewToolResult(options: {
  context: FileReviewExecutionContext;
  toolName: "edit" | "write";
  config: FileEditReviewConfig;
  configWarnings: string[];
  snapshot: FileSnapshot;
  fallbackDiff: string;
  result: ToolResult;
  afterReviewers?: FileEditReviewReviewerConfig[];
  beforeAudit?: FileEditReviewAudit;
}): Promise<ToolResult> {
  const { context, toolName, config, configWarnings, snapshot, fallbackDiff, result, afterReviewers, beforeAudit } = options;
  const configuredAfterReviewers = afterReviewers ?? config.reviewers.filter((reviewer) => reviewer.enabled !== false && reviewerTrigger(reviewer) === AFTER_TRIGGER && reviewerMatchesTool(reviewer, toolName));
  const beforeReviewers = beforeAudit?.reviewers ?? [];
  const startedAt = performance.now();
  if (context.signal?.aborted) {
    const reviewers = [...beforeReviewers];
    const audit: FileEditReviewAudit = {
      filePath: snapshot.filePath,
      toolName,
      status: reviewers.length > 0 ? getOverallReviewStatus(reviewers) : SKIPPED_STATUS,
      reviewers,
      durationMs: Math.round(performance.now() - startedAt),
      warnings: withReviewAbortedWarning(
        [...configWarnings, ...(beforeAudit?.warnings ?? [])],
        context.signal,
      ),
    };
    return { ...result, details: { ...(result.details ?? {}), fileEditReview: audit } };
  }
  const after = await captureAfter(
    toolName,
    isAbsolute(snapshot.filePath) ? snapshot.filePath : resolve(context.ctx.cwd, snapshot.filePath),
    context.params,
  );
  snapshot.after = after.content;
  snapshot.afterError = after.error;

  const auditBase = {
    filePath: snapshot.filePath,
    toolName,
    warnings: [...configWarnings],
  } satisfies Pick<FileEditReviewAudit, "filePath" | "toolName" | "warnings">;

  if (isFailedToolResult(result)) {
    const skippedAfter = configuredAfterReviewers.map((reviewer) => ({
      name: reviewer.name,
      model: reviewerModelLabel(reviewer),
      status: SKIPPED_STATUS,
      durationMs: 0,
      error: i18n.t("failedAfterReview"),
    }));
    const reviewers = [...beforeReviewers, ...skippedAfter];
    const audit: FileEditReviewAudit = {
      ...auditBase,
      status: getOverallReviewStatus(reviewers),
      trigger: AFTER_TRIGGER,
      reviewers,
      durationMs: Math.round(performance.now() - startedAt),
      warnings: [...configWarnings, ...(beforeAudit?.warnings ?? [])],
    };
    return { ...result, details: { ...(result.details ?? {}), fileEditReview: audit } };
  }

  const diff = buildFileEditReviewDiff(snapshot.filePath, snapshot.before, snapshot.after, fallbackDiff);
  if (!diff) {
    const reviewers = [...beforeReviewers];
    const audit: FileEditReviewAudit = {
      ...auditBase,
      status: reviewers.length > 0 ? getOverallReviewStatus(reviewers) : SKIPPED_STATUS,
      reviewers,
      durationMs: Math.round(performance.now() - startedAt),
      warnings: [...configWarnings, ...(beforeAudit?.warnings ?? []), i18n.t("unchangedFileSkipped")],
    };
    const diagnostic = createReviewRejectionDiagnostic(audit);
    notifyAfterRejection(context, diagnostic);
    return {
      ...result,
      details: { ...(result.details ?? {}), fileEditReview: audit },
      content: diagnostic ? [...result.content, { type: "text", text: diagnostic }] : result.content,
    };
  }

  const conditionSelection = await selectReviewersByCondition({
    reviewers: configuredAfterReviewers,
    event: context.event,
    ctx: context.ctx,
    timeoutMs: config.timeoutSeconds * MILLISECONDS_PER_SECOND,
  });
  const selectedReviewers = conditionSelection.matched;
  const conditionResults = conditionSelection.results;

  const currentFileContext = buildCurrentFileContext(snapshot.before, snapshot.after, config.maxFileContextChars);
  const reviewerGroups = selectedReviewers
    .map((reviewer) => {
      const loaded = loadReviewRules(reviewer, context.ctx.cwd, config.maxRuleLines);
      const applicableRules = loaded.rules.filter((rule) =>
        rule.reviewer.enabled !== false &&
        reviewerIsEditorLocal(rule.reviewer) &&
        reviewerAppliesToFile(rule.reviewer, snapshot.filePath),
      );
      return { reviewer, rules: applicableRules, errors: loaded.errors };
    });
  const applicableGroups = reviewerGroups.filter((group) => group.rules.length > 0 || group.errors.length > 0);
  const applicableErrors = applicableGroups.flatMap((group) => group.errors);
  if (applicableGroups.length === 0 && applicableErrors.length === 0) {
    const hasConditionRejection = conditionResults.some((reviewer) => reviewer.status === REJECTED_STATUS);
    if (!beforeAudit && !hasConditionRejection) return result;
    const reviewers = [...beforeReviewers, ...conditionResults];
    const audit: FileEditReviewAudit = {
      ...auditBase,
      status: getOverallReviewStatus(reviewers),
      trigger: AFTER_TRIGGER,
      reviewers,
      durationMs: Math.round(performance.now() - startedAt),
      warnings: [...configWarnings, ...(beforeAudit?.warnings ?? [])],
    };
    const diagnostic = createReviewRejectionDiagnostic(audit);
    notifyAfterRejection(context, diagnostic);
    return {
      ...result,
      details: { ...(result.details ?? {}), fileEditReview: audit },
      content: diagnostic ? [...result.content, { type: "text", text: diagnostic }] : result.content,
    };
  }
  const warnings = [
    ...configWarnings,
    ...(beforeAudit?.warnings ?? []),
    ...applicableGroups.flatMap((group) => group.rules.flatMap((rule) => rule.warning ? [rule.warning] : [])),
  ];
  const reviewResults = await Promise.all([
    ...conditionResults,
    ...applicableGroups.map((group) =>
      runReviewer({
        context,
        config,
        reviewer: group.reviewer,
        rules: group.rules,
        toolName,
        filePath: snapshot.filePath,
        diff,
        currentFileContext,
        beforeContent: snapshot.before,
        afterContent: snapshot.after,
      }),
    ),
    ...applicableErrors.map((error) => Promise.resolve(error)),
  ]);
  const auditWarnings = withReviewAbortedWarning(
    [...warnings, ...reviewResults.flatMap((result) => result.warnings ?? [])],
    context.signal,
  );
  const audit: FileEditReviewAudit = {
    ...auditBase,
    status: getOverallReviewStatus([...beforeReviewers, ...reviewResults]),
    trigger: AFTER_TRIGGER,
    reviewers: [...beforeReviewers, ...reviewResults],
    durationMs: Math.round(performance.now() - startedAt),
    warnings: auditWarnings,
  };
  const diagnostic = createReviewRejectionDiagnostic(audit);
  notifyAfterRejection(context, diagnostic);
  return {
    ...result,
    details: { ...(result.details ?? {}), fileEditReview: audit },
    content: diagnostic
      ? [...result.content, { type: "text", text: diagnostic }]
      : result.content,
  };
}

/** Builds a rejected before-audit for deterministic script transparency or symlink blocks. */
function buildOpaqueScriptRejectionAudit(options: {
  toolName: string;
  filePath?: string;
  message: string;
  durationMs: number;
  warnings: string[];
}): FileEditReviewAudit {
  const reviewerName = safetyI18n.t("opaqueReviewerName");
  return {
    status: REJECTED_STATUS,
    filePath: options.filePath,
    toolName: options.toolName,
    trigger: BEFORE_TRIGGER,
    reviewers: [{
      name: reviewerName,
      model: "static-ast",
      status: REJECTED_STATUS,
      summary: options.message,
      findings: [{ ruleGroup: reviewerName, message: options.message }],
      durationMs: options.durationMs,
    }],
    durationMs: options.durationMs,
    warnings: options.warnings,
  };
}

/** Applies before-stage failurePolicy (fail-closed) and external-read taint confirmation upgrades. */
function applyBeforeSafetyPolicies(options: {
  result: FileEditReviewResult;
  reviewer: FileEditReviewReviewerConfig;
  toolName: string;
  safety: ToolSafetyClassification;
  taintedByExternalRead: boolean;
}): FileEditReviewResult {
  const { result, reviewer, toolName, safety, taintedByExternalRead } = options;
  if (result.status === SKIPPED_STATUS || result.status === REJECTED_STATUS) return result;
  if (result.status === "failed") {
    const policy = reviewerFailurePolicy(reviewer);
    if (policy === "confirm") {
      const summary = safetyI18n.t("confirmDegradedNotice", { error: result.error ?? "unknown error" });
      const target = result.target ?? safety.concreteTarget;
      return {
        ...result,
        status: CONFIRM_STATUS,
        summary,
        degradedFromFailure: true,
        actionKind: result.actionKind ?? safety.actionKind,
        ...(target ? { target } : {}),
      };
    }
    if (policy === "block") {
      const reason = safetyI18n.t("failureBlockedReason", {
        toolName,
        error: result.error ?? "unknown error",
      });
      return {
        ...result,
        status: REJECTED_STATUS,
        blockedByFailurePolicy: true,
        summary: reason,
        findings: [...(result.findings ?? []), { ruleGroup: reviewer.name, message: reason }],
      };
    }
    return result;
  }
  if (
    result.status === "passed" &&
    reviewerEnforceTaintConfirm(reviewer) &&
    taintedByExternalRead &&
    safety.isExternalWrite
  ) {
    const target = result.target ?? safety.concreteTarget;
    return {
      ...result,
      status: CONFIRM_STATUS,
      summary: safetyI18n.t("confirmTaintUpgradeSummary"),
      actionKind: result.actionKind ?? safety.actionKind,
      ...(target ? { target } : {}),
    };
  }
  if (result.status === CONFIRM_STATUS) {
    if (result.degradedFromFailure && result.error) {
      const policy = reviewerFailurePolicy(reviewer);
      if (policy === "block") {
        const reason = safetyI18n.t("failureBlockedReason", {
          toolName,
          error: result.error,
        });
        return {
          ...result,
          status: REJECTED_STATUS,
          blockedByFailurePolicy: true,
          summary: reason,
          findings: [...(result.findings ?? []), { ruleGroup: reviewer.name, message: reason }],
        };
      }
      const target = result.target ?? safety.concreteTarget;
      return {
        ...result,
        degradedFromFailure: true,
        actionKind: result.actionKind ?? safety.actionKind,
        ...(target ? { target } : {}),
      };
    }
    const target = result.target ?? safety.concreteTarget;
    return {
      ...result,
      actionKind: result.actionKind ?? safety.actionKind,
      ...(target ? { target } : {}),
    };
  }
  return result;
}

/** Executes matching before reviewers and returns the visible audit used for blocking or confirmation. */
async function runBeforeReview(options: {
  context: FileReviewExecutionContext;
  loaded: ReturnType<typeof loadFileEditReviewConfig>;
  turnSafety: TurnSafetyState;
  safety: ToolSafetyClassification;
  filePath?: string;
  fallbackDiff: string;
}): Promise<FileEditReviewAudit | undefined> {
  const { context, loaded, turnSafety, safety, filePath, fallbackDiff } = options;
  const configuredReviewers = loaded.config.reviewers.filter((reviewer) =>
    reviewer.enabled !== false && reviewerTrigger(reviewer) === BEFORE_TRIGGER && reviewerMatchesTool(reviewer, context.toolName),
  );
  if (configuredReviewers.length === 0) return undefined;
  const startedAt = performance.now();

  let referencedScripts: PromptReferencedScript[] = [];
  if (context.toolName === BASH_TOOL && typeof context.params.command === "string") {
    const commandText = context.params.command;
    const transparency = inspectBashTransparency(commandText);
    if (!transparency.transparent) {
      return buildOpaqueScriptRejectionAudit({
        toolName: context.toolName,
        filePath,
        message: safetyI18n.t("opaqueScriptBlocked", {
          detail: transparency.detail ?? transparency.code ?? "opaque-script",
        }),
        durationMs: Math.round(performance.now() - startedAt),
        warnings: withReviewAbortedWarning([...loaded.warnings], context.signal),
      });
    }
    const extracted = extractReferencedWorkspaceScripts({
      command: commandText,
      cwd: context.ctx.cwd,
      newlyWrittenPaths: turnSafety.getNewlyWrittenPaths(),
    });
    if (extracted.blocked) {
      const key = extracted.blocked.code === "workspace-symlink-escape"
        ? "workspaceSymlinkBlocked"
        : extracted.blocked.code === "binary-script"
          ? "binaryScriptBlocked"
          : "opaqueScriptBlocked";
      return buildOpaqueScriptRejectionAudit({
        toolName: context.toolName,
        filePath,
        message: safetyI18n.t(key, { detail: extracted.blocked.detail }),
        durationMs: Math.round(performance.now() - startedAt),
        warnings: withReviewAbortedWarning([...loaded.warnings], context.signal),
      });
    }
    referencedScripts = extracted.scripts;
  }

  const conditionSelection = await selectReviewersByCondition({
    reviewers: configuredReviewers,
    event: context.event,
    ctx: context.ctx,
    timeoutMs: loaded.config.timeoutSeconds * MILLISECONDS_PER_SECOND,
  });
  const reviewers = conditionSelection.matched;
  const results: FileEditReviewResult[] = [...conditionSelection.results];
  if (reviewers.length === 0) {
    return {
      status: getOverallReviewStatus(results),
      filePath,
      toolName: context.toolName,
      trigger: BEFORE_TRIGGER,
      reviewers: results,
      durationMs: Math.round(performance.now() - startedAt),
      warnings: withReviewAbortedWarning([...loaded.warnings], context.signal),
    };
  }
  const isFileTool = context.toolName === EDIT_TOOL || context.toolName === WRITE_TOOL;
  const selectedFilePath = isFileTool ? getPath(context.params) : undefined;
  const serializedPayload = selectedFilePath
    ? { text: buildFileEditReviewDiff(selectedFilePath, undefined, typeof context.params.content === "string" ? context.params.content : undefined, fallbackDiff) }
    : safeSerialize(context.params, MAX_REVIEW_PAYLOAD_CHARS);
  const warnings = [...loaded.warnings];
  const userRequest = turnSafety.getUserRequest() || undefined;
  const taintedByExternalRead = turnSafety.isTaintedByExternalRead();
  // 逐个 reviewer 并发执行，但保持 results 的顺序与配置顺序一致。
  const perReviewer = await Promise.all(reviewers.map(async (reviewer) => {
    const loadedRules = loadReviewRules(reviewer, context.ctx.cwd, loaded.config.maxRuleLines);
    const rules = loadedRules.rules.filter((rule) => {
      if (rule.reviewer.enabled === false || !reviewerIsEditorLocal(rule.reviewer)) return false;
      return selectedFilePath
        ? reviewerAppliesToFile(rule.reviewer, selectedFilePath)
        : (rule.reviewer.filePatterns ?? []).length === 0;
    });
    const rawProduced: FileEditReviewResult[] = [...loadedRules.errors];
    if (rules.length > 0 && serializedPayload.error) {
      rawProduced.push({
        name: reviewer.name,
        model: reviewerModelLabel(reviewer),
        status: "failed",
        durationMs: 0,
        error: serializedPayload.error,
      });
    } else if (rules.length > 0) {
      rawProduced.push(await runReviewer({
        context,
        config: loaded.config,
        reviewer,
        rules,
        toolName: context.toolName,
        filePath: selectedFilePath,
        diff: serializedPayload.text ?? "",
        trigger: BEFORE_TRIGGER,
        // before 阶段只有 write 拿得到修改后的文件内容，edit 没有新文件可定位。
        afterContent: typeof context.params.content === "string" ? context.params.content : undefined,
        userRequest,
        taintedByExternalRead,
        referencedScripts,
      }));
    } else if (loadedRules.errors.length === 0) {
      rawProduced.push({
        name: reviewer.name,
        model: reviewerModelLabel(reviewer),
        status: "skipped",
        durationMs: 0,
        error: i18n.t("noApplicableRules"),
      });
    }
    const produced = rawProduced.map((result) => applyBeforeSafetyPolicies({
      result,
      reviewer,
      toolName: context.toolName,
      safety,
      taintedByExternalRead,
    }));
    return {
      produced,
      reviewerWarnings: [
        ...rules.flatMap((rule) => rule.warning ? [rule.warning] : []),
        ...produced.flatMap((result) => result.warnings ?? []),
      ],
    };
  }));
  for (const entry of perReviewer) {
    results.push(...entry.produced);
    warnings.push(...entry.reviewerWarnings);
  }
  const blockedByFailurePolicy = results.some((result) => result.blockedByFailurePolicy === true);
  return {
    status: getOverallReviewStatus(results),
    filePath,
    toolName: context.toolName,
    trigger: BEFORE_TRIGGER,
    reviewers: results,
    durationMs: Math.round(performance.now() - startedAt),
    warnings: withReviewAbortedWarning(warnings, context.signal),
    ...(blockedByFailurePolicy ? { blockedByFailurePolicy: true } : {}),
  };
}

/** Prepares snapshots, before audits, and after reviewer state for one tool call. */
async function prepareFileReviewCall(
  context: FileReviewExecutionContext,
  turnSafety: TurnSafetyState,
): Promise<PendingFileReviewCall> {
  const loaded = loadFileEditReviewConfig();
  const safety = classifyToolActionSafety({
    toolName: context.toolName,
    params: context.params,
    cwd: context.ctx.cwd,
  });
  const pending: PendingFileReviewCall = {
    toolName: context.toolName,
    params: { ...context.params },
    safety,
    loaded,
    fallbackDiff: "",
    afterReviewers: [],
  };
  if (!loaded.config.enabled) {
    if (loaded.warnings.length > 0) {
      notify(context.ctx, loaded.warnings.join(" | "), "warning");
    }
    return pending;
  }

  if (context.signal?.aborted) return pending;

  const isFileTool = context.toolName === EDIT_TOOL || context.toolName === WRITE_TOOL;
  const filePath = isFileTool ? getPath(context.params) : undefined;
  if (isFileTool && filePath && loaded.config.reviewers.some((reviewer) =>
    reviewer.enabled && reviewerMatchesTool(reviewer, context.toolName) && reviewerAppliesToFile(reviewer, filePath))) {
    const prepared = await createSnapshot(context, context.toolName as typeof EDIT_TOOL | typeof WRITE_TOOL);
    pending.snapshot = prepared.snapshot;
    pending.fallbackDiff = prepared.fallbackDiff;
  }
  pending.afterReviewers = loaded.config.reviewers.filter((reviewer) =>
    reviewer.enabled !== false && reviewerTrigger(reviewer) === AFTER_TRIGGER && reviewerMatchesTool(reviewer, context.toolName),
  );
  pending.beforeAudit = await runBeforeReview({
    context,
    loaded,
    turnSafety,
    safety,
    filePath,
    fallbackDiff: pending.fallbackDiff,
  });
  return pending;
}

/** Processes generic tool results with input/result review and before-audit merging. */
async function processGenericReviewResult(context: FileReviewExecutionContext, pending: PendingFileReviewCall, result: ToolResult): Promise<ToolResult> {
  if (pending.afterReviewers.length === 0 && !pending.beforeAudit) return result;
  const startedAt = performance.now();
  const configuredReviewers = pending.afterReviewers;
  const results: FileEditReviewResult[] = [];
  if (isFailedToolResult(result)) {
    results.push(...configuredReviewers.map((reviewer) => ({
      name: reviewer.name,
      model: reviewerModelLabel(reviewer),
      status: SKIPPED_STATUS,
      durationMs: 0,
      error: i18n.t("failedAfterReview"),
    })));
  } else {
    const conditionSelection = await selectReviewersByCondition({
      reviewers: configuredReviewers,
      event: context.event,
      ctx: context.ctx,
      timeoutMs: pending.loaded.config.timeoutSeconds * MILLISECONDS_PER_SECOND,
    });
    results.push(...conditionSelection.results);
    const reviewers = conditionSelection.matched;
    const serializedPayload = safeSerialize(
      { input: pending.params, result: { content: result.content, details: result.details, isError: result.isError } },
      MAX_REVIEW_PAYLOAD_CHARS,
    );
    for (const reviewer of reviewers) {
      const loadedRules = loadReviewRules(reviewer, context.ctx.cwd, pending.loaded.config.maxRuleLines);
      const rules = loadedRules.rules.filter((rule) => rule.reviewer.enabled !== false && reviewerIsEditorLocal(rule.reviewer) && (rule.reviewer.filePatterns ?? []).length === 0);
      results.push(...loadedRules.errors);
      if (rules.length > 0 && serializedPayload.error) {
        results.push({ name: reviewer.name, model: reviewerModelLabel(reviewer), status: "failed", durationMs: 0, error: serializedPayload.error });
      } else if (rules.length > 0) {
        results.push(await runReviewer({ context, config: pending.loaded.config, reviewer, rules, toolName: context.toolName, diff: serializedPayload.text ?? "", trigger: AFTER_TRIGGER }));
      } else if (loadedRules.errors.length === 0) {
        results.push({ name: reviewer.name, model: reviewerModelLabel(reviewer), status: "skipped", durationMs: 0, error: i18n.t("noApplicableGenericRules") });
      }
    }
  }
  const reviewersWithBefore = [...(pending.beforeAudit?.reviewers ?? []), ...results];
  const afterDurationMs = Math.round(performance.now() - startedAt);
  const warnings = withReviewAbortedWarning(
    [
      ...pending.loaded.warnings,
      ...(pending.beforeAudit?.warnings ?? []),
      ...results.flatMap((result) => result.warnings ?? []),
    ],
    context.signal,
  );
  const audit: FileEditReviewAudit = { status: getOverallReviewStatus(reviewersWithBefore), toolName: context.toolName, trigger: AFTER_TRIGGER, reviewers: reviewersWithBefore, durationMs: (pending.beforeAudit?.durationMs ?? 0) + afterDurationMs, warnings };
  const diagnostic = createReviewRejectionDiagnostic({ ...audit, filePath: context.toolName });
  notifyAfterRejection(context, diagnostic);
  return { ...result, details: { ...(result.details ?? {}), fileEditReview: audit }, content: diagnostic ? [...result.content, { type: "text", text: diagnostic }] : result.content };
}

/** Completes the file review lifecycle and applies the configured output bound. */
async function processFileReviewResult(
  context: FileReviewExecutionContext,
  pending: PendingFileReviewCall,
  result: ToolResult,
): Promise<ToolResult> {
  const { loaded } = pending;
  if (pending.beforeAudit && pending.beforeAudit.status === REJECTED_STATUS) {
    return { ...result, details: { ...(result.details ?? {}), fileEditReview: pending.beforeAudit } };
  }
  if (!pending.snapshot) return processGenericReviewResult(context, pending, result);
  return reviewToolResult({
    context,
    toolName: pending.toolName as typeof EDIT_TOOL | typeof WRITE_TOOL,
    config: loaded.config,
    configWarnings: loaded.warnings,
    snapshot: pending.snapshot,
    fallbackDiff: pending.fallbackDiff,
    result,
    afterReviewers: pending.afterReviewers,
    beforeAudit: pending.beforeAudit,
  });
}

/** 把配置写回 config.json，并在重新加载出现警告时显式提示（不静默降级）。 */
async function saveFileEditReviewConfig(
  ctx: ExtensionCommandContext,
  config: FileEditReviewConfig,
  configPath: string,
): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const saved = loadFileEditReviewConfig(configPath);
  if (saved.warnings.length > 0) {
    notify(ctx, i18n.t("savedWarnings", { warnings: saved.warnings.join(" ") }), "warning");
  }
}

/**
 * 新增 reviewer：依次问出名称、引擎、模型、规则文件，凑齐后返回配置对象。
 * 任一步取消或校验失败就返回 undefined，由调用方放弃这次新增。
 */
async function askNewReviewer(
  ctx: ExtensionCommandContext,
  reviewers: FileEditReviewReviewerConfig[],
): Promise<FileEditReviewReviewerConfig | undefined> {
  const name = (await ctx.ui.input(i18n.t("reviewerName"), `reviewer-${reviewers.length + 1}`))?.trim();
  if (!name) return undefined;
  const backend = await ctx.ui.select(i18n.t("backendInput"), [i18n.t("backendModel"), i18n.t("backendTypesafe"), i18n.t("backendCloudflare"), i18n.t("backendOpenAiDecisions")]);
  if (!backend) return undefined;
  if (backend === i18n.t("backendCloudflare")) {
    const model = await ctx.ui.select(i18n.t("cloudflareModelInput"), [...CLOUDFLARE_MODELS]);
    const cloudflareModel = CLOUDFLARE_MODELS.find((entry) => entry === model);
    if (!cloudflareModel) return undefined;
    const rulesFiles = await askRuleFiles(ctx);
    if (!rulesFiles) return undefined;
    return { name, backend: "cloudflare", cloudflareModel, rulesFiles, enabled: true,
      tools: [...DEFAULT_REVIEW_TOOLS], trigger: AFTER_TRIGGER };
  }
  if (backend === i18n.t("backendOpenAiDecisions")) {
    const model = await ctx.ui.input(i18n.t("openaiDecisionsModelInput"), DEFAULT_OPENAI_DECISIONS_MODEL);
    if (model === undefined) return undefined;
    const rulesFiles = await askRuleFiles(ctx);
    if (!rulesFiles) return undefined;
    return { name, backend: "openai-decisions", openaiDecisionsModel: model.trim() || DEFAULT_OPENAI_DECISIONS_MODEL,
      rulesFiles, enabled: true, tools: [...DEFAULT_REVIEW_TOOLS], trigger: AFTER_TRIGGER };
  }
  const isTypesafe = backend === i18n.t("backendTypesafe");
  if (isTypesafe) {
    const model = await ctx.ui.input(i18n.t("typesafeModelInput"), DEFAULT_TYPESAFE_MODEL);
    if (model === undefined) return undefined;
    const rulesFiles = await askRuleFiles(ctx);
    if (!rulesFiles) return undefined;
    return {
      name,
      backend: TYPE_SAFE_BACKEND,
      typesafeModel: model.trim() || DEFAULT_TYPESAFE_MODEL,
      rulesFiles,
      enabled: true,
      tools: [...DEFAULT_REVIEW_TOOLS],
      trigger: AFTER_TRIGGER,
    };
  }
  const model = (await ctx.ui.input(i18n.t("modelInput"), "llm-proxy/LOW"))?.trim();
  if (!model || !/^[^/\s]+\/[^/\s]+$/.test(model)) {
    if (model !== undefined) notify(ctx, i18n.t("modelInvalid"), "error");
    return undefined;
  }
  const rulesFiles = await askRuleFiles(ctx);
  if (!rulesFiles) return undefined;
  return { name, model, rulesFiles, enabled: true, tools: [...DEFAULT_REVIEW_TOOLS], trigger: AFTER_TRIGGER };
}

/** 向新增流程要规则文件列表；至少一项，取消或留空都返回 undefined。 */
async function askRuleFiles(ctx: ExtensionCommandContext): Promise<string[] | undefined> {
  const value = await ctx.ui.input(i18n.t("listInput"), "");
  if (value === undefined) return undefined;
  const items = value.split(",").map((item) => item.trim()).filter(Boolean);
  if (items.length === 0) {
    notify(ctx, i18n.t("listRequired"), "error");
    return undefined;
  }
  return items;
}

/**
 * 打开配置面板。
 *
 * 面板改一项就写盘一次，所以面板里改完就是运行期生效的配置，不需要 /reload。
 * 重新加载产生的警告照常提示，不静默吞掉。
 */
async function runReviewConfigPanel(ctx: ExtensionCommandContext, configPath: string): Promise<void> {
  /** 当前配置副本；面板读写都基于它，每次改动先同步更新它再排队写盘。 */
  let config = loadFileEditReviewConfig().config;
  /**
   * 写盘队列。
   *
   * SettingsList 的 onChange 是同步回调，无法 await，所以写盘按顺序排成一条链。
   * 内存里的 config 同步更新（面板下一次读到的就是最新值），磁盘写入按顺序跟上；
   * 面板关闭后等这条链清空，保证最后一次改动已经落盘（不静默丢改动）。
   */
  let pendingWrite: Promise<void> = Promise.resolve();
  /** 同步更新内存配置，排队写盘。 */
  const persist = (next: FileEditReviewConfig): Promise<void> => {
    config = next;
    pendingWrite = pendingWrite.then(() => saveFileEditReviewConfig(ctx, next, configPath));
    return pendingWrite;
  };
  const loaded = loadFileEditReviewConfig();
  if (loaded.warnings.length > 0) {
    notify(ctx, i18n.t("configWarnings", { warnings: loaded.warnings.join(" ") }), "warning");
  }

  await openSupervisorPanel(ctx, {
    getConfig: () => config,
    getModels: () => ctx.modelRegistry.getAvailable().map((model) => ({ provider: model.provider, model: model.id })),
    onChange: (next) => {
      void persist(next);
    },
    onAddReviewer: async (current) => {
      const reviewer = await askNewReviewer(ctx, current.reviewers);
      if (!reviewer) return undefined;
      await persist({ ...current, reviewers: [...current.reviewers, reviewer] });
      return reviewer;
    },
  });
  // 面板已关，但可能还有排队的写盘；等它们完成再返回。
  await pendingWrite;
}

function registerReviewConfigCommand(pi: ExtensionAPI): void {
  const command = {
    description: i18n.t("commandDescription"),
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (!ctx.hasUI) {
        notify(ctx, i18n.t("interactiveOnly"), "warning");
        return;
      }
      await runReviewConfigPanel(ctx, getPiSupervisorConfigPath());
    },
  };
  for (const name of ["config:tool-supervisor", "pi-tool-supervisor"] as const) {
    pi.registerCommand(name, command);
  }
}

/** Marks pending confirm entries as rejected when confirmation is denied or unavailable. */
function markConfirmAuditRejected(
  audit: FileEditReviewAudit,
  reason: string,
  degradedFromFailure: boolean,
): void {
  audit.status = REJECTED_STATUS;
  if (degradedFromFailure) audit.blockedByFailurePolicy = true;
  for (const reviewer of audit.reviewers) {
    if (reviewer.status === CONFIRM_STATUS) {
      reviewer.status = REJECTED_STATUS;
      reviewer.summary = reason;
      if (degradedFromFailure) reviewer.blockedByFailurePolicy = true;
    }
  }
}

/** Handles requester confirmation for before-review confirm verdicts with bounded same-turn caching. */
async function requestToolConfirmation(options: {
  pi: ExtensionAPI;
  toolCallId: string;
  toolName: string;
  ctx: ExtensionContext;
  pending: PendingFileReviewCall;
  turnSafety: TurnSafetyState;
}): Promise<{ block: true; reason: string } | undefined> {
  const { pi, toolCallId, toolName, ctx, pending, turnSafety } = options;
  const audit = pending.beforeAudit;
  if (!audit || audit.status !== CONFIRM_STATUS) return undefined;

  const confirmReviewers = audit.reviewers.filter((reviewer) => reviewer.status === CONFIRM_STATUS);
  const degradedFromFailure = confirmReviewers.some((reviewer) => reviewer.degradedFromFailure === true);
  const actionKind: ToolActionKind = confirmReviewers.some((reviewer) => reviewer.actionKind === "destructive")
    || pending.safety.actionKind === "destructive"
    ? "destructive"
    : "routine";
  // Bounded approval cache keys must rely strictly on deterministically extracted targets;
  // model-returned targets are display hints only and disable caching whenever they conflict.
  const deterministicTarget = pending.safety.concreteTarget?.trim() || undefined;
  const modelTargets = confirmReviewers
    .map((reviewer) => reviewer.target?.trim())
    .filter((value): value is string => Boolean(value));
  const hasModelTargetConflict = Boolean(deterministicTarget)
    && modelTargets.some((candidate) => candidate !== deterministicTarget);
  const cacheTarget = hasModelTargetConflict ? undefined : deterministicTarget;
  const displayTarget = deterministicTarget ?? modelTargets[0];
  const taintedByExternalRead = turnSafety.isTaintedByExternalRead();

  if (cacheTarget && turnSafety.hasBoundedApproval({ toolName, target: cacheTarget, actionKind, degradedFromFailure })) {
    return undefined;
  }

  if (!ctx.hasUI || !ctx.ui?.confirm || ctx.signal?.aborted) {
    const reason = safetyI18n.t("confirmUnavailableReason", { toolName });
    markConfirmAuditRejected(audit, reason, degradedFromFailure);
    notify(ctx, reason, "error");
    appendSupervisorFallbackAudit(pi, toolName, { fileEditReview: audit });
    return { block: true, reason };
  }

  const summaries = confirmReviewers
    .map((reviewer) => reviewer.summary?.trim())
    .filter((value): value is string => Boolean(value));
  const findingMessages = confirmReviewers
    .flatMap((reviewer) => reviewer.findings ?? [])
    .map((finding) => finding.message.trim())
    .filter(Boolean);
  const summary = summaries[0] ?? findingMessages[0] ?? safetyI18n.t("confirmTitle");
  const reason = [...new Set([...summaries, ...findingMessages])].join("；") || summary;

  const payload: ToolConfirmPayloadV1 = {
    version: 1,
    toolCallId,
    toolName,
    target: displayTarget ?? null,
    actionKind,
    summary,
    reason,
    taintedByExternalRead,
    degradedFromFailure,
  };
  const bodyLines = [safetyI18n.t("confirmBody", { toolName, reason })];
  if (displayTarget) bodyLines.push(safetyI18n.t("confirmTargetLine", { target: displayTarget }));
  if (actionKind === "destructive") bodyLines.push(safetyI18n.t("confirmDestructiveNotice"));
  if (taintedByExternalRead) bodyLines.push(safetyI18n.t("confirmTaintedNotice"));
  if (degradedFromFailure) {
    const degradedError = confirmReviewers.find((reviewer) => reviewer.degradedFromFailure)?.error ?? "unknown error";
    const degradedLine = safetyI18n.t("confirmDegradedNotice", { error: degradedError });
    if (!reason.includes(degradedLine)) bodyLines.push(degradedLine);
  }

  const prompt = buildToolConfirmPrompt(ctx.mode, payload, {
    title: safetyI18n.t("confirmTitle"),
    body: bodyLines.join("\n"),
  });

  let approved = false;
  try {
    approved = await ctx.ui.confirm(prompt.title, prompt.message, { signal: ctx.signal }) === true;
  } catch {
    approved = false;
  }
  if (ctx.signal?.aborted) approved = false;

  if (approved) {
    if (cacheTarget) {
      turnSafety.recordBoundedApproval({ toolName, target: cacheTarget, actionKind, degradedFromFailure });
    }
    return undefined;
  }

  const deniedReason = safetyI18n.t("confirmDeniedReason", { toolName });
  markConfirmAuditRejected(audit, deniedReason, degradedFromFailure);
  notify(ctx, deniedReason, "error");
  appendSupervisorFallbackAudit(pi, toolName, { fileEditReview: audit });
  return { block: true, reason: deniedReason };
}

export default function piSupervisorExtension(pi: ExtensionAPI) {
  // 提示画成会话区里的带底色消息块；渲染器在本包这个模块实例里注册一次。
  installNoticeRenderer(pi);
  const pendingCalls = new Map<string, PendingFileReviewCall>();
  const turnSafety = new TurnSafetyState();
  const disposeToolDisplayMiddleware = registerSupervisorToolDisplayMiddleware();
  registerSupervisorFallbackRenderer(pi);
  pi.on("before_agent_start", (event) => {
    turnSafety.beginTurn(event.prompt);
  });
  pi.on("input", (event) => {
    turnSafety.appendInput(event.text, event.streamingBehavior);
  });
  pi.on("session_start", () => {
    pendingCalls.clear();
    turnSafety.reset();
  });
  pi.on("tool_call", async (event, ctx) => {
    const context: FileReviewExecutionContext = {
      event,
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      params: event.input,
      signal: ctx.signal,
      ctx,
    };
    const pending = await prepareFileReviewCall(context, turnSafety);
    pendingCalls.set(event.toolCallId, pending);
    if (pending.beforeAudit?.status === REJECTED_STATUS) {
      const diagnostic = createReviewRejectionDiagnostic(pending.beforeAudit);
      if (diagnostic) notify(ctx, diagnostic, "error");
      pendingCalls.delete(event.toolCallId);
      appendSupervisorFallbackAudit(pi, event.toolName, { fileEditReview: pending.beforeAudit });
      return { block: true, reason: diagnostic ?? i18n.t("beforeReviewRejectedFallback", { toolName: event.toolName }) };
    }
    if (pending.beforeAudit?.status === CONFIRM_STATUS) {
      const blocked = await requestToolConfirmation({
        pi,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ctx,
        pending,
        turnSafety,
      });
      if (blocked) {
        pendingCalls.delete(event.toolCallId);
        return blocked;
      }
    }
  });
  pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
    const pending = pendingCalls.get(event.toolCallId);
    if (typeof event.toolName === "string" && typeof ctx?.cwd === "string") {
      const params = pending?.params ?? getRecord(event.input);
      const safety = pending?.safety ?? classifyToolActionSafety({
        toolName: event.toolName,
        params,
        cwd: ctx.cwd,
      });
      if (!event.isError && (event.toolName === EDIT_TOOL || event.toolName === WRITE_TOOL)) {
        const writtenPath = getPath(params);
        if (writtenPath) turnSafety.recordWorkspaceWrite(writtenPath, ctx.cwd);
      }
      if (safety.isExternalRead) {
        turnSafety.recordExternalRead(safety.concreteTarget ?? event.toolName);
      }
    }
    if (!pending) return;
    pendingCalls.delete(event.toolCallId);
    const result = await processFileReviewResult(
      {
        event,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        params: pending.params,
        signal: ctx.signal,
        ctx,
      },
      pending,
      {
        content: event.content,
        details: event.details as Record<string, unknown> | undefined,
        isError: event.isError,
      },
    );
    if (!isSupervisorToolDisplayMiddlewareActive(event.toolName)) {
      appendSupervisorFallbackAudit(pi, event.toolName, result.details);
    }
    return {
      ...(result.content === event.content ? {} : { content: result.content as ToolResultEvent["content"] }),
      details: result.details,
      isError: result.isError,
    };
  });
  pi.on("agent_end", () => {
    pendingCalls.clear();
    turnSafety.reset();
  });
  pi.on("session_shutdown", () => {
    pendingCalls.clear();
    turnSafety.reset();
    disposeToolDisplayMiddleware();
  });
  registerReviewConfigCommand(pi);
}
