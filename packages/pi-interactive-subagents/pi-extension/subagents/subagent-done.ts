/**
 * Extension loaded into sub-agents.
 * - Shows agent identity + available tools as a styled widget above the editor (toggle with Ctrl+J)
 * - Provides a `subagent_done` tool for autonomous agents to self-terminate
 * - Nudges any agent that forgets to call subagent_done after generating
 * - Respects PI_DENY_TOOLS for its own tools: a denied tool is not registered,
 *   `caller_ping` included; `subagent_done` is never denied.
 *
 * auto-exit 历史背景：
 *   早期设计中 PI_SUBAGENT_AUTO_EXIT=1 会让 agent_end 短路退出 — agent 正常结束
 *   turn 时直接写 { type: "done" } 到 .exit sidecar，绕过 subagent_done 工具。
 *   这与 workflow 系统启用 PI_SUBAGENT_STRUCTURED_OUTPUT_SCHEMA 冲突：LLM 即使
 *   决定不调 subagent_done 也会被短路退出，workflow 永远拿不到 structuredOutput
 *   → "Subagent finished without calling structured_output"。
 *   现在不论 autoExit env 如何，agent 都必须主动调用 subagent_done 或 caller_ping
 *   才能结束。如果 agent 不调，会被 nudge 提醒。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import Ajv from "ajv";
import { createTranslator, loadCatalog } from "pi-extensions-i18n";
import { createSubagentActivityRecorder } from "./activity.ts";
import {
  clearChildNudgeFile,
  readChildNudgeFile,
} from "./waiting-watchdog.ts";

const i18n = createTranslator(loadCatalog(new URL("../../locales/index.json", import.meta.url)));
const ASSISTANT_ROLE = "assistant";
const USER_ROLE = "user";
const TEXT_BLOCK_TYPE = "text";
const NORMAL_STOP_REASON = "stop";
const TOOL_USE_STOP_REASON = "toolUse";
const ABORTED_STOP_REASON = "aborted";
const SQUASH_COMPLETED_EVENT = "pi-session-tools:squash-completed";
/**
 * 最后正常文本的硬上限。
 *
 * 事故现场：子 Agent 的最后回答有 8851 字，按 2000 字截断等于让压缩后的子 Agent 失去
 * 大半结论，只能重跑任务。所以这里只防异常长文本撑爆进程内存，不作为提醒里的可用长度。
 */
export const LAST_NORMAL_TEXT_MAX_CHARS = 60_000;
/** 提醒里可以直接内联的长度：正常长度的结论（事故现场 8851 字）必须完整复用。 */
export const SQUASH_NUDGE_INLINE_MAX_CHARS = 12_000;
/** 超过内联上限时，提醒里保留的节选长度；完整原文另存只读文件供按需读取。 */
export const SQUASH_NUDGE_EXCERPT_MAX_CHARS = 2_000;
const TRUNCATION_MARKER = "…";
const LAST_NORMAL_TEXT_FILE_SUFFIX = ".last-normal-text.md";

type SquashCompletedEvent = {
  sessionId: string;
  leafId: string;
  continuation: "auto" | "next-user";
};

/** 只接受 session-tools 公共事件的完整、可验证载荷。 */
function isSquashCompletedEvent(value: unknown): value is SquashCompletedEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<SquashCompletedEvent>;
  return typeof event.sessionId === "string"
    && typeof event.leafId === "string"
    && (event.continuation === "auto" || event.continuation === "next-user");
}

/** Treat input as manual takeover only after the first agent run has started. */
export function shouldMarkUserTookOver(agentStarted: boolean): boolean {
  return agentStarted;
}

/** Return true only when the latest assistant message ended by the model stopping normally. */
export function shouldScheduleAgentEndNudge(
  messages: readonly { role?: string; stopReason?: string }[] | undefined,
): boolean {
  if (!messages) return false;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === ASSISTANT_ROLE) {
      return message.stopReason === NORMAL_STOP_REASON;
    }
  }

  return false;
}

/**
 * 子端催促文件轮询是否应该运行。
 *
 * `stop` 与 `toolUse` 都是“模型自己结束了本轮”：后者涵盖 `session_squash` 的终止工具，
 * 压缩事件恰好在这一轮之后的 `agent_settled` 里到达，子 Agent 也是停在这一轮后的 waiting。
 * 提供方错误、用户中断和输出上限不开启轮询，避免在异常状态下被父端催一次。
 */
export function shouldRunNudgeInbox(
  messages: readonly { role?: string; stopReason?: string }[] | undefined,
): boolean {
  if (!messages) return false;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== ASSISTANT_ROLE) continue;
    return message.stopReason === NORMAL_STOP_REASON || message.stopReason === TOOL_USE_STOP_REASON;
  }

  return false;
}

/** 从内容块里抽取纯文本；工具调用、思考块和空文本都不参与。 */
function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type !== TEXT_BLOCK_TYPE || typeof candidate.text !== "string") continue;
    const text = candidate.text.trim();
    if (text) parts.push(text);
  }
  return parts.join("\n").trim();
}

/**
 * 取最后一条正常 stop 的 assistant 文本，作为压缩后确认复用的原文。
 *
 * 只做有界缓存（`LAST_NORMAL_TEXT_MAX_CHARS`），不做提醒级别的截断：提醒是内联全文还是
 * 节选，交给 `resolveSquashNudgeSelection` 按长度决定。不写 `.exit`、不替子 Agent 上报：
 * 是否结束仍由子 Agent 自己决定。最后一条 assistant 不是正常 stop，或没有任何文本
 * （例如只有工具调用）时返回 null，让提醒回退到不含正文的旧文案。
 */
export function captureLastNormalText(
  messages: readonly { role?: string; stopReason?: string; content?: unknown }[] | undefined,
): string | null {
  if (!messages) return null;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== ASSISTANT_ROLE) continue;
    // 只有模型自己正常结束的文本才适合复用；中断、报错、工具调用轮的文本不是结论。
    if (message.stopReason !== NORMAL_STOP_REASON) return null;
    const text = extractMessageText(message.content);
    if (!text) return null;
    return text.length <= LAST_NORMAL_TEXT_MAX_CHARS
      ? text
      : `${text.slice(0, LAST_NORMAL_TEXT_MAX_CHARS - 1).trimEnd()}${TRUNCATION_MARKER}`;
  }

  return null;
}

/** 可投递的提醒文案：普通 agent_end 提醒 + 三种压缩补偿形态。 */
type NudgeMessageKey = "agentEndNudge" | SquashNudgeSelection["messageKey"];

/** 压缩后提醒的文案选择：不含正文、内联全文、或节选 + 只读原文路径。 */
export type SquashNudgeSelection = {
  messageKey:
    | "squashCompletionNudge"
    | "squashCompletionNudgeWithText"
    | "squashCompletionNudgeWithExcerpt";
  params?: Record<string, string | number>;
};

/** 超过内联上限时取前段节选并标出省略，提醒里不再塞完整原文。 */
export function buildSquashNudgeExcerpt(text: string): string {
  if (text.length <= SQUASH_NUDGE_EXCERPT_MAX_CHARS) return text;
  return `${text.slice(0, SQUASH_NUDGE_EXCERPT_MAX_CHARS - 1).trimEnd()}${TRUNCATION_MARKER}`;
}

/**
 * 决定压缩补偿提醒携带多少最后正常文本。
 *
 * - 没有文本 → 旧文案（不冒充结论）。
 * - 正常长度（≤ `SQUASH_NUDGE_INLINE_MAX_CHARS`）→ 内联全文，压缩后的子 Agent 可以直接
 *   复述/确认，不需要重新跑任务。
 * - 超长且有可写路径 → 内联节选 + 只读原文路径，完整内容按需读取。
 * - 超长但没有会话文件路径（无法提供按需读取）→ 退回内联全文，宁可长一点也不丢内容。
 */
export function resolveSquashNudgeSelection(params: {
  text: string | null;
  retrievalFile?: string;
}): SquashNudgeSelection {
  const { text, retrievalFile } = params;
  if (!text) return { messageKey: "squashCompletionNudge" };
  if (text.length <= SQUASH_NUDGE_INLINE_MAX_CHARS || !retrievalFile) {
    return { messageKey: "squashCompletionNudgeWithText", params: { excerpt: text } };
  }
  return {
    messageKey: "squashCompletionNudgeWithExcerpt",
    params: {
      excerpt: buildSquashNudgeExcerpt(text),
      totalChars: text.length,
      path: retrievalFile,
    },
  };
}

/** 完整原文的只读落点：按会话文件派生，随会话生灭，不进入 LLM 上下文。 */
export function lastNormalTextFilePath(sessionFile: string): string {
  return `${sessionFile}${LAST_NORMAL_TEXT_FILE_SUFFIX}`;
}

/**
 * 原子写入完整原文（临时文件 + rename），供压缩后的子 Agent 按需读取。
 *
 * 文件只在“超长 + 有路径”时生成：它是可选读取源，不是交付物，也不写 `.exit`。
 * 写失败返回 false，调用方退回内联全文，避免悄悄丢内容。
 */
export function writeLastNormalTextFile(
  file: string,
  text: string,
  meta: { sessionId?: string; entryId?: string | null; capturedAt?: number },
): boolean {
  const header = [
    "<!-- subagent 正常 stop 的最后文本 · 只读参考，未自动上报 -->",
    `<!-- session=${meta.sessionId ?? "unknown"} entry=${meta.entryId ?? "unknown"} chars=${text.length} captured=${new Date(meta.capturedAt ?? Date.now()).toISOString()} -->`,
    "",
  ].join("\n");
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${header}${text}\n`, "utf8");
    renameSync(temporary, file);
    return true;
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // 临时文件可能没创建；清理失败不影响调用方。
    }
    process.stderr.write(
      `[subagent-done] 原文写入失败 file=${file} err=${error instanceof Error ? error.message : String(error)}\n`,
    );
    return false;
  }
}

/** 删除上一轮留下的原文文件，避免旧任务内容串进新任务。 */
export function clearLastNormalTextFile(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // 文件不存在或不可写：清理是尽力而为。
  }
}

/** 分支条目的最小形状，只依赖公共 session 分支 API 的字段。 */
type SessionBranchEntryLike = {
  id?: string;
  type?: string;
  message?: { role?: string };
};

/**
 * 判断压缩事件之后是否出现了新的对话条目。
 *
 * 压缩事件后追加的 notice/状态条目会推进 leaf，但它们不进入 LLM 上下文、也不代表
 * 子 Agent 有新活动，所以不能把合法提醒判成过期。一旦出现 user/assistant 消息，或事件
 * 的 leaf 已不在当前分支上，就认为这次压缩事件过期。
 */
export function hasNewConversationAfterLeaf(
  branch: readonly SessionBranchEntryLike[],
  leafId: string,
): boolean {
  const index = branch.findIndex((entry) => entry.id === leafId);
  if (index < 0) return true;

  for (let i = index + 1; i < branch.length; i++) {
    const entry = branch[i];
    if (entry?.type !== "message") continue;
    const role = entry.message?.role;
    if (role === USER_ROLE || role === ASSISTANT_ROLE) return true;
  }

  return false;
}

/**
 * 找到最后一条 assistant 对话条目的 id，作为原文文件的定位线索。
 *
 * 只读分支，不改会话；拿不到就返回 null，文件头写 unknown，不影响提醒。
 */
export function findLastAssistantEntryId(
  branch: readonly SessionBranchEntryLike[] | undefined,
): string | null {
  if (!Array.isArray(branch)) return null;

  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type !== "message" || entry.message?.role !== ASSISTANT_ROLE) continue;
    return typeof entry.id === "string" && entry.id.length > 0 ? entry.id : null;
  }

  return null;
}

/** Preserve the former auto-exit decision for callers that still use this helper. */
export function shouldAutoExitOnAgentEnd(
  _userTookOver: boolean,
  messages: readonly { role?: string; stopReason?: string }[] | undefined,
): boolean {
  if (messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role === ASSISTANT_ROLE) {
        return message.stopReason !== ABORTED_STOP_REASON;
      }
    }
  }

  return true;
}

/** Parse the comma-separated denied-tool setting and discard blank entries. */
export function parseDeniedTools(rawValue: string | undefined): string[] {
  return (rawValue ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

export default function (pi: ExtensionAPI) {
  let toolNames: string[] = [];
  let expanded = false;

  // Read subagent identity from env vars (set by parent orchestrator)
  const subagentName = process.env.PI_SUBAGENT_NAME ?? "";
  const subagentAgent = process.env.PI_SUBAGENT_AGENT ?? "";
  // 父 session 通过 PI_DENY_TOOLS 指定的禁用工具。必须在模块加载时读一次：注册
  // 工具发生在加载期，之后设置 env 不会影响已注册的工具。
  // subagent_done 是完成上报的唯一出口，永不禁用。
  const deniedTools = new Set(parseDeniedTools(process.env.PI_DENY_TOOLS));
  const denied = [...deniedTools];
  const autoExit = process.env.PI_SUBAGENT_AUTO_EXIT === "1";
  // 仅信任父端显式传入的实际模式；兼容旧父端时保守视为交互会话，不补偿提醒。
  const isAutonomous = process.env.PI_SUBAGENT_INTERACTIVE === "0";
  const recorder = createSubagentActivityRecorder({
    runningChildId: process.env.PI_SUBAGENT_ID,
    activityFile: process.env.PI_SUBAGENT_ACTIVITY_FILE,
  });

  // ── Agent completion nudge configuration ──
  /** Delay (ms) before sending a nudge after agent_end. Configurable via env var. */
  const NUDGE_DELAY_MS = Math.max(
    1000,
    parseInt(process.env.PI_SUBAGENT_NUDGE_DELAY_MS ?? "5000", 10) || 5000,
  );
  /** Set to "1" to disable the nudge entirely. */
  const NUDGE_DISABLED = process.env.PI_SUBAGENT_NUDGE_DISABLE === "1";

  let doneCalled = false;
  let userInputAfterAgentEnd = false;
  let isAgentAborted = false;
  let isAgentActive = false;
  let activityGeneration = 0;
  let activeSessionContext: ExtensionContext | null = null;
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  let nudgeInboxTimer: ReturnType<typeof setInterval> | null = null;
  /** 最后一次正常 stop 的 assistant 文本；只用于压缩后确认，从不自动交付。 */
  let lastNormalText: string | null = null;
  /** 该文本在子会话里的条目 id，写进只读原文文件头做定位线索。 */
  let lastNormalTextEntryId: string | null = null;
  const handledSquashEvents = new Set<string>();

  /** Cancel and forget the pending completion reminder, if any. */
  function clearNudgeTimer(): void {
    if (nudgeTimer !== null) {
      clearTimeout(nudgeTimer);
      nudgeTimer = null;
    }
  }

  /** 新输入、运行或结束会使已排队的提醒候选失效。 */
  function invalidateNudge(): void {
    activityGeneration += 1;
    clearNudgeTimer();
  }

  /** 压缩事件到达时重新确认仍是同一空闲 session，且事件 leaf 之后没有新对话。 */
  function isCurrentSquashEvent(event: SquashCompletedEvent, generation: number): boolean {
    const sessionManager = activeSessionContext?.sessionManager;
    const branch = sessionManager?.getBranch();
    return generation === activityGeneration
      && !doneCalled
      && !userInputAfterAgentEnd
      && !userTookOver
      && !isAgentAborted
      && !isAgentActive
      && activeSessionContext?.isIdle() === true
      && activeSessionContext.hasPendingMessages() === false
      && sessionManager?.getSessionId() === event.sessionId
      && Array.isArray(branch)
      && !hasNewConversationAfterLeaf(branch, event.leafId);
  }

  /**
   * 在当前 idle 状态保持到延迟结束时才发送提醒，避免旧 session 的队列泄漏到新活动。
   * 每次调用替换旧 timer，保留正常 stop 的既有单次提醒语义。
   */
  function scheduleAgentEndNudge(
    selection: { messageKey: NudgeMessageKey; params?: Record<string, string | number> } = { messageKey: "agentEndNudge" },
    stillEligible: () => boolean = () => !doneCalled && !userInputAfterAgentEnd,
  ): void {
    clearNudgeTimer();
    // 不论 autoExit 是否启用，都必须 nudge — autoExit 已被移除，
    // agent 正常结束 turn 后只能靠主动调用 subagent_done 才能真正退出。
    if (NUDGE_DISABLED || doneCalled || !stillEligible()) return;

    nudgeTimer = setTimeout(() => {
      nudgeTimer = null;
      if (!stillEligible()) return;

      pi.sendUserMessage(
        i18n.t(selection.messageKey, selection.params),
        { deliverAs: "followUp" },
      );
    }, NUDGE_DELAY_MS);
  }

  /**
   * 组装压缩补偿提醒的正文选择。
   *
   * 只决定“提醒里带多少”，从不写 `.exit`、从不替子 Agent 上报：完整原文最多另存一个
   * 只读文件，是否复用、是否结束都由子 Agent 自己决定。
   */
  function buildSquashNudgeSelection(): SquashNudgeSelection {
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    const retrievalFile = sessionFile ? lastNormalTextFilePath(sessionFile) : undefined;
    const selection = resolveSquashNudgeSelection({ text: lastNormalText, retrievalFile });
    if (selection.messageKey !== "squashCompletionNudgeWithExcerpt" || !retrievalFile || !lastNormalText) {
      return selection;
    }

    const isWritten = writeLastNormalTextFile(retrievalFile, lastNormalText, {
      sessionId: activeSessionContext?.sessionManager.getSessionId(),
      entryId: lastNormalTextEntryId,
    });
    // 写不了原文就不要只给节选，否则压缩后的子 Agent 没法确认剩下的结论。
    return isWritten
      ? selection
      : { messageKey: "squashCompletionNudgeWithText", params: { excerpt: lastNormalText } };
  }

  /**
   * 消费 `pi-session-tools:squash-completed` 并排队一次压缩后完成提醒（仅自主子 Agent 的
   * 成功 `next-user` 压缩）。
   *
   * 顺序要求（隐式跨包契约）：事件必须在子会话 `agent_end` **之后**到达。生产者在
   * `agent_settled` 回调里发出（`session-tail-compaction.ts`），此时 `isAgentActive` 已为 false；
   * 若上游把 emit 前移到压缩工具的 `execute` 内，`isCurrentSquashEvent` 会因 `isAgentActive`
   * 静默拒绝且不重试（没有队列重放）。`test/squash-done-integration.test.ts` 用真实生产者
   * 锁定了当前顺序，改上游时序时该用例会失败。
   */
  function scheduleSquashCompletionNudge(event: SquashCompletedEvent): void {
    if (event.continuation !== "next-user" || !isAutonomous || NUDGE_DISABLED) return;

    const eventKey = `${event.sessionId}:${event.leafId}:${event.continuation}`;
    if (handledSquashEvents.has(eventKey)) return;

    const generation = activityGeneration;
    if (!isCurrentSquashEvent(event, generation)) return;

    handledSquashEvents.add(eventKey);
    // 新事件通过 clearNudgeTimer 覆盖旧候选，并在 handledSquashEvents 里去重自己的 key，
    // 因此连续两次压缩只会提醒最新一次。
    scheduleAgentEndNudge(
      buildSquashNudgeSelection(),
      () => isCurrentSquashEvent(event, generation),
    );
  }

  /** 子端催促文件轮询间隔；测试可用环境变量缩短。 */
  function getNudgeInboxIntervalMs(): number {
    const parsed = Number.parseInt(process.env.PI_SUBAGENT_NUDGE_INBOX_INTERVAL_MS ?? "2000", 10);
    return Number.isFinite(parsed) && parsed >= 200 ? parsed : 2000;
  }

  /** 子端只在自主、空闲、未上报、未接管时消费催促文件。 */
  function canConsumeChildNudge(): boolean {
    return isAutonomous
      && !NUDGE_DISABLED
      && !doneCalled
      && !userTookOver
      && !isAgentAborted
      && !isAgentActive
      && activeSessionContext?.isIdle() === true
      && activeSessionContext.hasPendingMessages() === false;
  }

  /** 注入一条催促并把文件删掉；注入失败不能反复刷屏。 */
  function pollChildNudgeInbox(): void {
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    if (!sessionFile || !canConsumeChildNudge()) return;

    const payload = readChildNudgeFile(sessionFile);
    if (!payload) return;

    clearChildNudgeFile(sessionFile);
    pi.sendUserMessage(payload.text, { deliverAs: "followUp" });
  }

  function stopNudgeInboxPolling(): void {
    if (nudgeInboxTimer !== null) {
      clearInterval(nudgeInboxTimer);
      nudgeInboxTimer = null;
    }
  }

  /** 正常 stop 后开启轮询；父端只在 waiting 期间写文件，空闲时轮询开销可忽略。 */
  function startNudgeInboxPolling(): void {
    if (!isAutonomous || NUDGE_DISABLED || nudgeInboxTimer !== null) return;
    nudgeInboxTimer = setInterval(pollChildNudgeInbox, getNudgeInboxIntervalMs());
    const timer = nudgeInboxTimer as unknown as { unref?: () => void };
    if (typeof timer.unref === "function") timer.unref();
  }

  /** Render the subagent identity and tool availability widget. */
  function renderWidget(ctx: Pick<ExtensionContext, "ui">): void {
    ctx.ui.setWidget(
      "subagent-tools",
      (_tui, theme) => {
        const box = new Box(1, 0, (text: string) => theme.bg("toolSuccessBg", text));

        const label = subagentAgent || subagentName;
        const agentTag = label ? theme.bold(theme.fg("accent", `[${label}]`)) : "";

        if (expanded) {
          // Expanded: full tool list + denied
          const countInfo = theme.fg("dim", ` — ${toolNames.length} available`);
          const hint = theme.fg("muted", "  (Ctrl+J to collapse)");

          const toolList = toolNames
            .map((name: string) => theme.fg("dim", name))
            .join(theme.fg("muted", ", "));

          let deniedLine = "";
          if (denied.length > 0) {
            const deniedList = denied
              .map((name: string) => theme.fg("error", name))
              .join(theme.fg("muted", ", "));
            deniedLine = "\n" + theme.fg("muted", "denied: ") + deniedList;
          }

          const content = new Text(
            `${agentTag}${countInfo}${hint}\n${toolList}${deniedLine}`,
            0,
            0,
          );
          box.addChild(content);
        } else {
          // Collapsed: one-line summary
          const countInfo = theme.fg("dim", ` — ${toolNames.length} tools`);
          const deniedInfo =
            denied.length > 0
              ? theme.fg("dim", " · ") + theme.fg("error", `${denied.length} denied`)
              : "";
          const hint = theme.fg("muted", "  (Ctrl+J to expand)");

          const content = new Text(`${agentTag}${countInfo}${deniedInfo}${hint}`, 0, 0);
          box.addChild(content);
        }

        return box;
      },
      { placement: "aboveEditor" },
    );
  }

  let userTookOver = false;
  let agentStarted = false;

  /** 人工接管后不再需要父端催办：删掉可能已写入的催促文件并停掉轮询。 */
  function markManualTakeover(): void {
    userTookOver = true;
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    if (sessionFile) clearChildNudgeFile(sessionFile);
    stopNudgeInboxPolling();
  }

  // Show widget + status bar on session start
  pi.on("session_start", (_event, ctx) => {
    recorder.sessionStart();
    doneCalled = false;
    userInputAfterAgentEnd = false;
    isAgentAborted = false;
    isAgentActive = false;
    userTookOver = false;
    lastNormalText = null;
    lastNormalTextEntryId = null;
    activeSessionContext = ctx;
    handledSquashEvents.clear();
    stopNudgeInboxPolling();
    invalidateNudge();
    // 上一次 session 留下的原文只读文件不能串进新任务。
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    if (sessionFile) clearLastNormalTextFile(lastNormalTextFilePath(sessionFile));
    const tools = pi.getAllTools();
    toolNames = tools.map((t) => t.name).sort();

    renderWidget(ctx);
  });

  pi.on("input", (event): void => {
    // 任意输入都是新活动，保留普通 stop 原有的取消提醒语义。
    userInputAfterAgentEnd = true;
    invalidateNudge();
    // extension 输入（压缩提示、父端注入）不是人工，不能把补偿提醒误判成用户已接手；
    // 只有真实人工输入才写进活动文件，让父端停止等待催办。
    const isManualInput = event.source !== "extension";
    if (!isManualInput || !shouldMarkUserTookOver(agentStarted)) {
      recorder.input(false);
      return;
    }
    recorder.input(true);
    markManualTakeover();
  });

  pi.on("before_agent_start", () => {
    recorder.beforeAgentStart();
    // Agent is about to generate — clear any pending nudge; the AI is active.
    isAgentActive = true;
    invalidateNudge();
  });

  pi.on("agent_start", () => {
    agentStarted = true;
    recorder.agentStart();
    // Agent has started a new generation cycle — clear any pending nudge.
    isAgentActive = true;
    isAgentAborted = false;
    userInputAfterAgentEnd = false;
    // 不清理 lastNormalText：压缩通常发生在“正常 stop → 提示那一轮调 session_squash”的
    // 下一轮里，此时清掉就会丢失本来要随压缩提醒复用的最后正常文本。
    stopNudgeInboxPolling();
    invalidateNudge();
  });

  pi.on("agent_end", (event, ctx) => {
    isAgentActive = false;
    isAgentAborted = !shouldScheduleAgentEndNudge(event.messages)
      && event.messages?.some((message) =>
        message.role === ASSISTANT_ROLE && message.stopReason === ABORTED_STOP_REASON
      ) === true;
    activeSessionContext = ctx;
    // auto-exit 已彻底移除：agent 必须主动调用 subagent_done 工具才能结束 session。
    // 之前的 autoExit 短路会在 agent 正常结束 turn 时直接写 { type: "done" } 到
    // .exit 文件，绕过 subagent_done 工具。这会让 workflow 系统（启用
    // PI_SUBAGENT_STRUCTURED_OUTPUT_SCHEMA 时）拿到 undefined 的 structuredOutput
    // → "Subagent finished without calling structured_output"。
    // 现在不论 autoExit env 如何，都不自动退出 — 只能靠 agent 自己调
    // subagent_done（或 caller_ping）。如果 agent 不调，下面会有 nudge 提醒。
    recorder.agentEndWaiting();

    // Only a normal model stop means the agent itself chose to finish.
    // Provider errors and user aborts must stay quiet.
    if (shouldScheduleAgentEndNudge(event.messages)) {
      // 先缓存原文：压缩事件可能在 agent_settled 里才到达，到那时只剩快照。
      lastNormalText = captureLastNormalText(event.messages);
      lastNormalTextEntryId = findLastAssistantEntryId(ctx.sessionManager?.getBranch());
      scheduleAgentEndNudge();
    } else {
      clearNudgeTimer();
    }

    // `session_squash` 会以终止工具结束当前轮（stopReason=toolUse），压缩事件在随后的
    // agent_settled 才到达。此时子 Agent 同样停在 waiting，也需要能被父端催办，所以轮询
    // 跟随“模型自己结束了本轮”而不是只跟随正常 stop。
    if (shouldRunNudgeInbox(event.messages) && !isAgentAborted) {
      startNudgeInboxPolling();
    } else {
      stopNudgeInboxPolling();
    }
  });

  pi.on("agent_settled", (event): void => {
    if ((event as { aborted?: unknown }).aborted !== true) return;
    isAgentAborted = true;
    invalidateNudge();
  });

  pi.on("turn_start", (event) => {
    recorder.turnStart((event as any).turnIndex);
  });

  pi.on("turn_end", (event) => {
    recorder.turnEnd((event as any).turnIndex);
  });

  pi.on("before_provider_request", () => {
    recorder.beforeProviderRequest();
  });

  pi.on("after_provider_response", () => {
    recorder.afterProviderResponse();
  });

  pi.on("message_update", (event) => {
    recorder.messageUpdate((event as any).assistantMessageEvent?.type);
  });

  pi.on("tool_execution_start", (event) => {
    recorder.toolExecutionStart((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_call", (event) => {
    recorder.toolCall((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_execution_update", (event) => {
    recorder.toolExecutionUpdate((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_result", (event) => {
    recorder.toolResult((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("tool_execution_end", (event) => {
    recorder.toolExecutionEnd((event as any).toolCallId, (event as any).toolName);
  });

  pi.on("session_shutdown", (event) => {
    isAgentActive = false;
    activeSessionContext = null;
    lastNormalText = null;
    lastNormalTextEntryId = null;
    stopNudgeInboxPolling();
    const sessionFile = process.env.PI_SUBAGENT_SESSION;
    // 只读原文文件只服务于“压缩后按需确认”，session 结束后不再保留。
    if (sessionFile) clearLastNormalTextFile(lastNormalTextFilePath(sessionFile));
    invalidateNudge();
    recorder.sessionShutdown((event as any).reason);
  });

  pi.events.on(SQUASH_COMPLETED_EVENT, (data): void => {
    if (isSquashCompletedEvent(data)) scheduleSquashCompletionNudge(data);
  });

  // Toggle expand/collapse with Ctrl+J
  pi.registerShortcut("ctrl+j", {
    description: "Toggle subagent tools widget",
    handler: (ctx) => {
      expanded = !expanded;
      renderWidget(ctx);
    },
  });

  // caller_ping 被禁用时不注册：它只会退出 session，被禁用时应留给 subagent_done。
  if (!deniedTools.has("caller_ping"))
    pi.registerTool({
      name: "caller_ping",
      label: "Caller Ping",
    description:
      "Send a help request to the parent agent and exit this session. " +
      "The parent will be notified with your message and can resume this session with a response. " +
      "Use when you're stuck, need clarification, or need the parent to take action.",
      parameters: Type.Object({
        message: Type.String({ description: "What you need help with" }),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const sessionFile = process.env.PI_SUBAGENT_SESSION;
        if (!sessionFile) {
          throw new Error(
            "caller_ping is only available in subagent contexts. " +
              "PI_SUBAGENT_SESSION environment variable is not set.",
          );
        }

        doneCalled = true;
        invalidateNudge();
        recorder.callerPing();
        const exitData = {
          type: "ping" as const,
          name: process.env.PI_SUBAGENT_NAME ?? "subagent",
          message: params.message,
        };
        try {
          writeFileSync(`${sessionFile}.exit`, JSON.stringify(exitData));
        } catch (writeErr: any) {
          process.stderr.write(
            `[subagent-done] caller_ping: .exit 写入失败 file=${sessionFile}.exit err=${writeErr?.message ?? String(writeErr)}\n`,
          );
        }

        ctx.shutdown();
        return {
          content: [{ type: "text", text: "Ping sent. Session will exit and parent will be notified." }],
          details: {},
        };
      },
    });

  // ── subagent_done ──
  // When PI_SUBAGENT_STRUCTURED_OUTPUT_SCHEMA is set, the `result` parameter
  // is required and ajv-validated against the JSON Schema before writing to
  // the .exit sidecar. Otherwise `result` is optional — the subagent's last
  // assistant message is used as the summary.
  (() => {
    let structuredOutputSchema: object | null = null;
    try {
      const raw = process.env.PI_SUBAGENT_STRUCTURED_OUTPUT_SCHEMA;
      if (raw) structuredOutputSchema = JSON.parse(raw);
    } catch {
      // Schema parse failure — result will be optional.
    }

    const hasSchema = !!structuredOutputSchema;
    let validate: ReturnType<Ajv["compile"]> | null = null;
    if (hasSchema) {
      const ajv = new Ajv({ allErrors: true });
      validate = ajv.compile(structuredOutputSchema!);
    }

    // result 的类型直接用真实 schema（Type.Unsafe 透传 JSON Schema），让 AI 看到
    // 完整的 properties/required。旧实现用空 Type.Object 占位 + 把 schema 藏在
    // description 文本里，导致 AI 不知道要把字段包进 result，直接放到顶层参数。
    const resultParam = hasSchema
      ? Type.Unsafe({
          ...(structuredOutputSchema as object),
          description:
            `Required structured result. Must match this JSON Schema:\n` +
            JSON.stringify(structuredOutputSchema, null, 2),
        })
      : Type.Optional(
          Type.Any({
            description:
              "Optional structured result for the parent session. Pass your structured output here.",
          }),
        );

    const descriptionBase =
      "Call this tool when you have completed your task. " +
      "It will close this session and return your results to the main session.";
    const description = hasSchema
      ? `${descriptionBase} You MUST pass your final output as the \`result\` argument — it will be validated against a JSON Schema. If validation fails you will see the errors and can retry.`
      : `${descriptionBase} Your LAST assistant message before calling this becomes the summary returned to the caller.`;

    pi.registerTool({
      name: "subagent_done",
      label: "Subagent Done",
      description,
      parameters: Type.Object({ result: resultParam }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const sessionFile = process.env.PI_SUBAGENT_SESSION;

        // Validate structured result if schema is active
        if (hasSchema) {
          if (!params.result) {
            return {
              content: [
                {
                  type: "text",
                  text: "Validation failed — `result` is required for this task. Pass your structured output as the `result` argument.",
                },
              ],
              details: { error: "validation_failed", errors: [{ message: "result is required" }] },
            };
          }
          if (validate && !validate(params.result)) {
            const errors = (validate.errors ?? [])
              .map((e) => `  - ${e.instancePath || "/"}: ${e.message}`)
              .join("\n");
            return {
              content: [
                {
                  type: "text",
                  text: `Validation failed — your \`result\` does not match the required schema:\n${errors}\n\nFix your arguments and call subagent_done again.`,
                },
              ],
              details: { error: "validation_failed", errors: validate.errors },
            };
          }
        }

        doneCalled = true;
        invalidateNudge();
        recorder.subagentDone();

        if (sessionFile) {
          const exitFile = `${sessionFile}.exit`;
          try {
            if (params.result) {
              writeFileSync(exitFile, JSON.stringify({ type: "structured_output", value: params.result }));
            } else {
              writeFileSync(exitFile, JSON.stringify({ type: "done" }));
            }
          } catch (writeErr: any) {
            process.stderr.write(
              `[subagent-done] subagent_done: .exit 写入失败 file=${exitFile} err=${writeErr?.message ?? String(writeErr)}\n`,
            );
          }
        }

        ctx.shutdown();
        return {
          content: [{ type: "text", text: "Shutting down subagent session." }],
          details: params.result ?? {},
        };
      },
    });
  })();
}
