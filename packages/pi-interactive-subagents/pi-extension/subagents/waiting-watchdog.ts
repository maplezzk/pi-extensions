/**
 * 等待期催办：父端计时、子端消费。
 *
 * 事故背景：子 Agent 在 `next-user` 压缩后停在 waiting 状态，父端只把 `stalled`
 * 当成需要唤醒的异常，`waiting` 永远不会升级，于是父端 2 小时没有任何感知。
 *
 * 设计（见 docs/adr/0001-subagent-waiting-nudge-channel.md）：
 *   - 父端按连续 waiting 时长升级：30 秒、60 秒各写一次 sidecar 催促文件，90 秒唤醒父会话
 *     并把 widget 标成 `blocked`。
 *   - 子端在自主、空闲、未上报、未接管时读取 sidecar，作为 `followUp` 用户消息注入一次后删除。
 *     之所以不用 mux 打字/新起 resume 进程：前者在 headless 下是空操作、在 mux 下会与子端
 *     自身输入竞争且没有投递确认；后者会与运行中的子会话冲突。
 *   - sidecar 是可选契约：旧父端不写、旧子端不读都不会产生副作用。
 */
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createTranslator, loadCatalog } from "pi-extensions-i18n";

const i18n = createTranslator(loadCatalog(new URL("../../locales/index.json", import.meta.url)));

/** 第一次催办子 Agent 的等待阈值。 */
export const WAITING_NUDGE_FIRST_MS = 30_000;
/** 第二次催办子 Agent 的等待阈值。 */
export const WAITING_NUDGE_SECOND_MS = 60_000;
/** 唤醒父会话并标记阻塞的等待阈值。 */
export const WAITING_BLOCKED_MS = 90_000;

export const CHILD_NUDGE_FILE_SUFFIX = ".nudge";
export const CHILD_NUDGE_MILESTONES = ["30s", "60s"] as const;

export type WaitingMilestone = "30s" | "60s" | "90s";
export type ChildNudgeMilestone = (typeof CHILD_NUDGE_MILESTONES)[number];

export interface WaitingWatchdogState {
  /** 当前等待期标识；变化即视为新的等待期。 */
  episodeKey: string;
  /** 本次等待期的起点，父端活动快照给出的 `waitingSince`。 */
  waitingSinceMs: number;
  /** 本次等待期已经触发过的里程碑。 */
  firedMilestones: ReadonlySet<WaitingMilestone>;
}

export type WaitingEscalationAction =
  | { kind: "child-nudge"; milestone: ChildNudgeMilestone }
  | {
      kind: "parent-blocked";
      milestone: "90s";
      /** 同一 tick 跨过、没来得及发出的子端催办；父端阻塞时补写一次 sidecar。 */
      skippedChildMilestone?: ChildNudgeMilestone;
    };

export interface ChildNudgePayload {
  id: string;
  milestone: ChildNudgeMilestone;
  text: string;
  createdAt: number;
}

const MILESTONES: readonly { milestone: WaitingMilestone; thresholdMs: number }[] = [
  { milestone: "30s", thresholdMs: WAITING_NUDGE_FIRST_MS },
  { milestone: "60s", thresholdMs: WAITING_NUDGE_SECOND_MS },
  { milestone: "90s", thresholdMs: WAITING_BLOCKED_MS },
];

/**
 * 计算下一个等待里程碑动作。
 *
 * 每个等待期每个里程碑至多触发一次：`episodeKey` 或 `waitingSinceMs` 变化都会重置。
 * 如果一次 tick 跨过了多个未触发的里程碑（定时器被挂起、主线程长时间占用），只发出
 * 最高的那个动作并把更低的里程碑记为已触发 — 否则会在同一秒里连发两条子端催促和一条
 * 父端阻塞提醒，正是"避免忙时打扰"要排除的形态。被跳过的子端里程碑随 `parent-blocked`
 * 动作携带（不单独成动作），由调用方在唤醒父端时补写一次 sidecar。
 */
export function resolveWaitingEscalation(params: {
  now: number;
  episodeKey: string;
  waitingSinceMs: number | null | undefined;
  previous: WaitingWatchdogState | null | undefined;
}): { nextState: WaitingWatchdogState | null; actions: WaitingEscalationAction[] } {
  const { now, episodeKey, waitingSinceMs, previous } = params;
  if (waitingSinceMs == null || !Number.isFinite(waitingSinceMs)) {
    return { nextState: null, actions: [] };
  }

  const sameEpisode = previous != null
    && previous.episodeKey === episodeKey
    && previous.waitingSinceMs === waitingSinceMs;
  const firedMilestones = new Set<WaitingMilestone>(sameEpisode ? previous.firedMilestones : []);
  const baseState: WaitingWatchdogState = { episodeKey, waitingSinceMs, firedMilestones };

  const elapsedMs = Math.max(0, now - waitingSinceMs);
  const pending = MILESTONES.filter((entry) => elapsedMs >= entry.thresholdMs && !firedMilestones.has(entry.milestone));
  if (pending.length === 0) return { nextState: baseState, actions: [] };

  const highest = pending[pending.length - 1];
  for (const entry of pending) firedMilestones.add(entry.milestone);

  // 被跳过的子端里程碑只需要一个：`60s` 比 `30s` 更接近当前等待时长。
  const skippedChildMilestones = pending
    .map((entry) => entry.milestone)
    .filter((milestone): milestone is ChildNudgeMilestone => milestone === "30s" || milestone === "60s");

  const action: WaitingEscalationAction = highest.milestone === "90s"
    ? {
        kind: "parent-blocked",
        milestone: "90s",
        ...(skippedChildMilestones.length > 0
          ? { skippedChildMilestone: skippedChildMilestones[skippedChildMilestones.length - 1] }
          : {}),
      }
    : { kind: "child-nudge", milestone: highest.milestone };

  return { nextState: baseState, actions: [action] };
}

/** 子端催促正文。父端用自己的 locale 组装，子端只负责注入。 */
export function buildChildNudgeText(milestone: ChildNudgeMilestone, name: string): string {
  return i18n.t(milestone === "30s" ? "waitingNudgeFirst" : "waitingNudgeSecond", { name });
}

export function childNudgeFilePath(sessionFile: string): string {
  return `${sessionFile}${CHILD_NUDGE_FILE_SUFFIX}`;
}

function isChildNudgePayload(value: unknown): value is ChildNudgePayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Partial<ChildNudgePayload>;
  return typeof payload.id === "string"
    && payload.id.length > 0
    && typeof payload.milestone === "string"
    && (CHILD_NUDGE_MILESTONES as readonly string[]).includes(payload.milestone)
    && typeof payload.text === "string"
    && payload.text.trim().length > 0
    && typeof payload.createdAt === "number"
    && Number.isFinite(payload.createdAt);
}

/**
 * 原子写入催促文件：先写同目录临时文件再 rename，避免子端读到半个 JSON。
 * 写失败只记 stderr，返回 false — 父端不能因为催办失败而中断观测。
 */
export function writeChildNudgeFile(sessionFile: string, payload: ChildNudgePayload): boolean {
  const target = childNudgeFilePath(sessionFile);
  const temporary = join(dirname(target), `.${process.pid}-${payload.createdAt}-${payload.milestone}.nudge.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(payload), "utf8");
    renameSync(temporary, target);
    return true;
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // 临时文件可能根本没创建；清理失败不影响调用方。
    }
    process.stderr.write(
      `[waiting-watchdog] 催促文件写入失败 file=${target} err=${error instanceof Error ? error.message : String(error)}\n`,
    );
    return false;
  }
}

/** 读取并校验催促文件；缺失、脏 JSON 或字段不完整一律视为没有催促。 */
export function readChildNudgeFile(sessionFile: string): ChildNudgePayload | null {
  try {
    const raw = readFileSync(childNudgeFilePath(sessionFile), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isChildNudgePayload(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 消费后删除催促文件；删除失败不抛错，最多导致下一轮读到同一条并再次校验。 */
export function clearChildNudgeFile(sessionFile: string): void {
  try {
    unlinkSync(childNudgeFilePath(sessionFile));
  } catch {
    // 文件已不存在或不可写：交给下一轮 poll 处理。
  }
}
