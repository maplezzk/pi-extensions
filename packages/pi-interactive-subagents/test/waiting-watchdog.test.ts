import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStatusState,
  classifyStatus,
  markWaitingBlocked,
  observeStatus,
  type StatusSnapshot,
  type SubagentStatusState,
} from "../pi-extension/subagents/status.ts";
import { __test__ } from "../pi-extension/subagents/index.ts";
import {
  WAITING_BLOCKED_MS,
  WAITING_NUDGE_FIRST_MS,
  WAITING_NUDGE_SECOND_MS,
  buildChildNudgeText,
  childNudgeFilePath,
  clearChildNudgeFile,
  readChildNudgeFile,
  resolveWaitingEscalation,
  writeChildNudgeFile,
} from "../pi-extension/subagents/waiting-watchdog.ts";

const { advanceWaitingWatchdog, applyWaitingAction, formatWidgetRightLabel } = __test__;
function tempSessionFile(): { dir: string; sessionFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "waiting-watchdog-"));
  return { dir, sessionFile: join(dir, "child.jsonl") };
}

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const saved = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  ) as Record<string, string | undefined>;
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

type WatchdogFixture = {
  id: string;
  name: string;
  sessionFile: string;
  cli?: string;
  interactive: boolean;
  statusState: SubagentStatusState;
  waitingWatchdog?: unknown;
};

/** 用真实的 status 观测/分类搭出一个 waiting 中的子 Agent。 */
function createWatchdogFixture(params: {
  sessionFile: string;
  interactive?: boolean;
  cli?: string;
  sequence?: number;
  waitingSinceMs?: number;
}): { running: WatchdogFixture; snapshot: StatusSnapshot } {
  const waitingSinceMs = params.waitingSinceMs ?? 0;
  let state = createStatusState({ source: "pi", startTimeMs: 0 });
  state = observeStatus(state, {
    snapshot: "present",
    updatedAt: waitingSinceMs,
    sequence: params.sequence ?? 1,
    phase: "waiting",
    waitingSince: waitingSinceMs,
    latestEvent: "agent_end",
  }, waitingSinceMs);

  const running: WatchdogFixture = {
    id: "sub-1",
    name: "Worker",
    sessionFile: params.sessionFile,
    cli: params.cli,
    interactive: params.interactive ?? false,
    statusState: state,
  };
  return { running, snapshot: classifyStatus(state, waitingSinceMs) };
}

function createFakePi(): { sent: Array<{ message: any; options?: any }>; sendMessage: any } {
  const sent: Array<{ message: any; options?: any }> = [];
  return {
    sent,
    sendMessage(message: any, options?: any): void {
      sent.push({ message, options });
    },
  };
}

test("waiting watchdog escalates at 30, 60 and 90 seconds exactly once", () => {
  const episode = { episodeKey: "episode-1", waitingSinceMs: 0 };

  let state = resolveWaitingEscalation({ now: WAITING_NUDGE_FIRST_MS - 1, previous: null, ...episode });
  assert.deepEqual(state.actions, []);

  state = resolveWaitingEscalation({ now: WAITING_NUDGE_FIRST_MS, previous: state.nextState, ...episode });
  assert.deepEqual(state.actions, [{ kind: "child-nudge", milestone: "30s" }]);

  const repeated = resolveWaitingEscalation({ now: WAITING_NUDGE_FIRST_MS + 500, previous: state.nextState, ...episode });
  assert.deepEqual(repeated.actions, []);

  state = resolveWaitingEscalation({ now: WAITING_NUDGE_SECOND_MS, previous: repeated.nextState, ...episode });
  assert.deepEqual(state.actions, [{ kind: "child-nudge", milestone: "60s" }]);

  state = resolveWaitingEscalation({ now: WAITING_BLOCKED_MS, previous: state.nextState, ...episode });
  assert.deepEqual(state.actions, [{ kind: "parent-blocked", milestone: "90s" }]);

  const afterBlocked = resolveWaitingEscalation({ now: WAITING_BLOCKED_MS + 5_000, previous: state.nextState, ...episode });
  assert.deepEqual(afterBlocked.actions, []);
});

test("waiting watchdog resets on a new episode or a moved waiting start", () => {
  const first = resolveWaitingEscalation({ now: 30_000, episodeKey: "episode-1", waitingSinceMs: 0, previous: null });
  assert.equal(first.actions.length, 1);

  const newEpisode = resolveWaitingEscalation({
    now: 30_000,
    episodeKey: "episode-2",
    waitingSinceMs: 0,
    previous: first.nextState,
  });
  assert.deepEqual(newEpisode.actions, [{ kind: "child-nudge", milestone: "30s" }]);

  const movedStart = resolveWaitingEscalation({
    now: 30_000,
    episodeKey: "episode-1",
    waitingSinceMs: 10_000,
    previous: first.nextState,
  });
  assert.deepEqual(movedStart.actions, []);
  assert.equal(movedStart.nextState?.waitingSinceMs, 10_000);

  const cleared = resolveWaitingEscalation({
    now: 30_000,
    episodeKey: "episode-1",
    waitingSinceMs: null,
    previous: first.nextState,
  });
  assert.deepEqual(cleared, { nextState: null, actions: [] });
});

test("waiting watchdog emits only the highest milestone when ticks jump", () => {
  const jumped = resolveWaitingEscalation({ now: 95_000, episodeKey: "episode-1", waitingSinceMs: 0, previous: null });
  // 跨过 30/60 秒时只发一条父端唤醒，并把被跳过的子端里程碑带上，由调用方补写 sidecar。
  assert.deepEqual(jumped.actions, [
    { kind: "parent-blocked", milestone: "90s", skippedChildMilestone: "60s" },
  ]);
  assert.ok(jumped.nextState?.firedMilestones.has("30s"));
  assert.ok(jumped.nextState?.firedMilestones.has("60s"));
  assert.ok(jumped.nextState?.firedMilestones.has("90s"));

  const split = resolveWaitingEscalation({ now: 95_000, episodeKey: "episode-1", waitingSinceMs: 0, previous: null });
  const afterFirst = resolveWaitingEscalation({ now: 100_000, episodeKey: "episode-1", waitingSinceMs: 0, previous: split.nextState });
  assert.deepEqual(afterFirst.actions, [], "a jumped tick must not replay the missed milestones");

  // 只有 90 秒未触发时（30/60 秒已按时发过）不应重复补写子端催办。
  const onCadence = resolveWaitingEscalation({ now: 90_000, episodeKey: "episode-1", waitingSinceMs: 0, previous: null });
  assert.deepEqual(onCadence.actions, [
    { kind: "parent-blocked", milestone: "90s", skippedChildMilestone: "60s" },
  ]);
  const firedEarly = resolveWaitingEscalation({ now: 30_000, episodeKey: "episode-1", waitingSinceMs: 0, previous: null });
  const firedMid = resolveWaitingEscalation({ now: 60_000, episodeKey: "episode-1", waitingSinceMs: 0, previous: firedEarly.nextState });
  const parentOnly = resolveWaitingEscalation({ now: 90_000, episodeKey: "episode-1", waitingSinceMs: 0, previous: firedMid.nextState });
  assert.deepEqual(parentOnly.actions, [{ kind: "parent-blocked", milestone: "90s" }]);
});

test("child nudge text is bilingual and names the child", () => {
  withEnv({ PI_EXTENSIONS_LOCALE: "en-US" }, () => {
    const text = buildChildNudgeText("30s", "Worker");
    assert.match(text, /Worker/);
    assert.match(text, /30 seconds/);
    assert.match(text, /subagent_done/);
    assert.match(text, /caller_ping/);
    assert.match(buildChildNudgeText("60s", "Worker"), /60 seconds/);
  });
  withEnv({ PI_EXTENSIONS_LOCALE: "zh-CN" }, () => {
    const text = buildChildNudgeText("60s", "Worker");
    assert.match(text, /Worker/);
    assert.match(text, /60 秒/);
    assert.match(text, /subagent_done/);
  });
});

test("child nudge sidecar round-trips, rejects dirty payloads and clears", () => {
  const { dir, sessionFile } = tempSessionFile();
  try {
    const payload = { id: "sub-1", milestone: "30s" as const, text: "催办", createdAt: 30_000 };
    assert.equal(writeChildNudgeFile(sessionFile, payload), true);
    assert.deepEqual(readChildNudgeFile(sessionFile), payload);
    // 原子写入不留下临时文件。
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      [],
    );

    writeFileSync(childNudgeFilePath(sessionFile), "{not json", "utf8");
    assert.equal(readChildNudgeFile(sessionFile), null);

    writeFileSync(childNudgeFilePath(sessionFile), JSON.stringify({ id: "", milestone: "30s", text: "", createdAt: 0 }), "utf8");
    assert.equal(readChildNudgeFile(sessionFile), null);

    writeFileSync(
      childNudgeFilePath(sessionFile),
      JSON.stringify({ id: "sub-1", milestone: "90s", text: "x", createdAt: 1 }),
      "utf8",
    );
    assert.equal(readChildNudgeFile(sessionFile), null);

    clearChildNudgeFile(sessionFile);
    assert.equal(readChildNudgeFile(sessionFile), null);
    assert.equal(existsSync(childNudgeFilePath(sessionFile)), false);
    // 重复删除不抛错。
    clearChildNudgeFile(sessionFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waiting watchdog skips interactive, claude and session-less children", () => {
  const { dir, sessionFile } = tempSessionFile();
  try {
    for (const override of [
      { interactive: true },
      { cli: "claude" },
      { sessionFile: "" },
    ]) {
      const base = createWatchdogFixture({ sessionFile });
      const running = { ...base.running, ...override } as any;
      const actions = advanceWaitingWatchdog(running, base.snapshot, WAITING_NUDGE_FIRST_MS);
      assert.deepEqual(actions, []);
      assert.equal(running.waitingWatchdog, undefined);
    }

    const active = createWatchdogFixture({ sessionFile });
    let activeState = createStatusState({ source: "pi", startTimeMs: 0 });
    activeState = observeStatus(activeState, {
      snapshot: "present",
      updatedAt: 1_000,
      sequence: 2,
      phase: "active",
      active: true,
    }, 1_000);
    const activeRunning = { ...active.running, statusState: activeState } as any;
    assert.deepEqual(
      advanceWaitingWatchdog(activeRunning, classifyStatus(activeState, 40_000), 40_000),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waiting watchdog writes the sidecar at 30s and wakes the parent at 90s", () => {
  const { dir, sessionFile } = tempSessionFile();
  try {
    withEnv({ PI_EXTENSIONS_LOCALE: "en-US" }, () => {
      const { running, snapshot } = createWatchdogFixture({ sessionFile });
      const pi = createFakePi();

      assert.deepEqual(advanceWaitingWatchdog(running as any, snapshot, 29_000), []);
      assert.equal(existsSync(childNudgeFilePath(sessionFile)), false);

      const firstActions = advanceWaitingWatchdog(running as any, snapshot, WAITING_NUDGE_FIRST_MS);
      assert.deepEqual(firstActions, [{ kind: "child-nudge", milestone: "30s" }]);
      applyWaitingAction(pi as any, running as any, firstActions[0]!, snapshot, WAITING_NUDGE_FIRST_MS);
      const written = readChildNudgeFile(sessionFile);
      assert.equal(written?.milestone, "30s");
      assert.equal(written?.id, "sub-1");
      assert.match(written?.text ?? "", /Worker/);
      assert.deepEqual(pi.sent, []);

      const secondActions = advanceWaitingWatchdog(running as any, snapshot, WAITING_NUDGE_SECOND_MS);
      assert.deepEqual(secondActions, [{ kind: "child-nudge", milestone: "60s" }]);
      applyWaitingAction(pi as any, running as any, secondActions[0]!, snapshot, WAITING_NUDGE_SECOND_MS);
      assert.equal(readChildNudgeFile(sessionFile)?.milestone, "60s");
      assert.deepEqual(pi.sent, []);

      const blockedActions = advanceWaitingWatchdog(running as any, snapshot, WAITING_BLOCKED_MS);
      assert.deepEqual(blockedActions, [{ kind: "parent-blocked", milestone: "90s" }]);
      applyWaitingAction(pi as any, running as any, blockedActions[0]!, snapshot, WAITING_BLOCKED_MS);

      assert.equal(pi.sent.length, 1);
      assert.equal(pi.sent[0].message.customType, "subagent_waiting_blocked");
      assert.match(pi.sent[0].message.content, /Worker/);
      assert.deepEqual(pi.sent[0].options, { deliverAs: "followUp", triggerTurn: true });
      assert.equal(running.statusState.blockedSinceMs, WAITING_BLOCKED_MS);
      assert.match(
        formatWidgetRightLabel(classifyStatus(running.statusState, WAITING_BLOCKED_MS)),
        /waiting.*· blocked/,
      );

      // 重复 tick 不重复动作。
      assert.deepEqual(advanceWaitingWatchdog(running as any, snapshot, WAITING_BLOCKED_MS + 1_000), []);
      assert.equal(pi.sent.length, 1);

      // 新活动（sequence 前进）清空 watchdog 与 blocked 标签。
      const resumed: WatchdogFixture = { ...running };
      resumed.statusState = observeStatus(running.statusState, {
        snapshot: "present",
        updatedAt: WAITING_BLOCKED_MS + 2_000,
        sequence: 2,
        phase: "waiting",
        waitingSince: WAITING_BLOCKED_MS + 2_000,
      }, WAITING_BLOCKED_MS + 2_000);
      assert.equal(resumed.statusState.blockedSinceMs, null);
      // 新等待期从 92s 开始，再等 30 秒才到第一个里程碑。
      const nextActions = advanceWaitingWatchdog(
        resumed as any,
        classifyStatus(resumed.statusState, WAITING_BLOCKED_MS + 32_000),
        WAITING_BLOCKED_MS + 32_000,
      );
      assert.deepEqual(nextActions, [{ kind: "child-nudge", milestone: "30s" }]);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markWaitingBlocked only labels an ongoing wait", () => {
  let state = createStatusState({ source: "pi", startTimeMs: 0 });
  assert.equal(markWaitingBlocked(state, 1_000).blockedSinceMs, null);

  state = observeStatus(state, {
    snapshot: "present",
    updatedAt: 0,
    sequence: 1,
    phase: "waiting",
    waitingSince: 0,
  }, 0);
  const blocked = markWaitingBlocked(state, 90_000);
  assert.equal(blocked.blockedSinceMs, 90_000);
  assert.equal(classifyStatus(blocked, 90_000).statusLabel, "blocked");
  assert.equal(classifyStatus(blocked, 90_000).kind, "waiting");
  // 重复标记保留第一次的时间。
  assert.equal(markWaitingBlocked(blocked, 95_000).blockedSinceMs, 90_000);

  const resumed = observeStatus(blocked, {
    snapshot: "present",
    updatedAt: 100_000,
    sequence: 2,
    phase: "active",
    active: true,
  }, 100_000);
  assert.equal(resumed.blockedSinceMs, null);
  assert.equal(classifyStatus(resumed, 101_000).kind, "active");
});

test("sidecar text never carries the parent's session data", () => {
  const { dir, sessionFile } = tempSessionFile();
  try {
    writeChildNudgeFile(sessionFile, {
      id: "sub-1",
      milestone: "30s",
      text: buildChildNudgeText("30s", "Worker"),
      createdAt: 1,
    });
    const raw = readFileSync(childNudgeFilePath(sessionFile), "utf8");
    assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["createdAt", "id", "milestone", "text"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 写一份真实的子端活动快照，让 `observeRunningSubagent` 走真实读取路径。 */
function writeWaitingActivityFile(
  activityFile: string,
  params: { waitingSince: number; sequence?: number; hasUserTakeover?: boolean },
): void {
  writeFileSync(
    activityFile,
    `${JSON.stringify({
      version: 1,
      runningChildId: "sub-1",
      createdAt: params.waitingSince,
      updatedAt: params.waitingSince,
      sequence: params.sequence ?? 1,
      latestEvent: "agent_end",
      phase: "waiting",
      agentActive: false,
      turnActive: false,
      providerActive: false,
      toolActive: false,
      waitingSince: params.waitingSince,
      ...(params.hasUserTakeover === undefined ? {} : { hasUserTakeover: params.hasUserTakeover }),
    })}\n`,
    "utf8",
  );
}

function createRunningFixture(sessionFile: string, activityFile: string, startTimeMs: number) {
  return {
    id: "sub-1",
    name: "Worker",
    task: "",
    surface: "surface-1",
    startTime: startTimeMs,
    sessionFile,
    activityFile,
    cli: "pi",
    interactive: false,
    statusState: createStatusState({ source: "pi", startTimeMs }),
  };
}

test("status refresh tick drives the real watchdog, sidecar and widget refresh", () => {
  const { dir, sessionFile } = tempSessionFile();
  const activityFile = join(dir, "child.activity.json");
  const testApi = __test__ as any;
  try {
    withEnv({ PI_EXTENSIONS_LOCALE: "en-US" }, () => {
      const widgetCalls: unknown[] = [];
      testApi.setLatestCtxForTest({
        hasUI: true,
        ui: { setWidget: (_key: string, value: unknown) => widgetCalls.push(value) },
      });

      const waitingSince = Date.now();
      writeWaitingActivityFile(activityFile, { waitingSince });
      const running = createRunningFixture(sessionFile, activityFile, waitingSince - 120_000);
      testApi.runningSubagents.set(running.id, running);
      const pi = createFakePi();

      // 真实 tick 30 秒：读活动快照 → 判 waiting → 写 sidecar → 重绘 widget。
      testApi.runStatusRefreshTick(pi as any, waitingSince + 29_000);
      assert.equal(existsSync(childNudgeFilePath(sessionFile)), false);
      assert.equal(testApi.runStatusRefreshTick(pi as any, waitingSince + 30_000), true);
      assert.equal(readChildNudgeFile(sessionFile)?.milestone, "30s");
      assert.ok(widgetCalls.length > 0, "a watchdog action must redraw the widget");

      // 同一等待期重复 tick 不重复动作、也不白重绘。
      assert.equal(testApi.runStatusRefreshTick(pi as any, waitingSince + 31_000), false);
      assert.deepEqual(pi.sent, []);

      // 60 秒写第二次 sidecar；90 秒父端 followUp + blocked 标签。
      assert.equal(testApi.runStatusRefreshTick(pi as any, waitingSince + 60_000), true);
      assert.equal(readChildNudgeFile(sessionFile)?.milestone, "60s");
      assert.equal(testApi.runStatusRefreshTick(pi as any, waitingSince + 90_000), true);
      assert.equal(pi.sent.length, 1);
      assert.equal(pi.sent[0].message.customType, "subagent_waiting_blocked");
      assert.deepEqual(pi.sent[0].options, { deliverAs: "followUp", triggerTurn: true });
      assert.equal(running.statusState.blockedSinceMs, waitingSince + 90_000);
      assert.match(
        formatWidgetRightLabel(classifyStatus(running.statusState, waitingSince + 90_000)),
        /blocked/,
      );
    });
  } finally {
    testApi.runningSubagents.delete("sub-1");
    testApi.setLatestCtxForTest(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status refresh interval starts once, ticks the watchdog and stops when idle", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { dir, sessionFile } = tempSessionFile();
  const activityFile = join(dir, "child.activity.json");
  const testApi = __test__ as any;
  try {
    withEnv({ PI_EXTENSIONS_LOCALE: "en-US" }, () => {
      const waitingSince = Date.now() - 30_000;
      writeWaitingActivityFile(activityFile, { waitingSince });
      const running = createRunningFixture(sessionFile, activityFile, waitingSince - 60_000);
      testApi.runningSubagents.set(running.id, running);
      const pi = createFakePi();

      testApi.startStatusRefresh(pi as any);
      testApi.startStatusRefresh(pi as any); // 第二次必须是空操作，不是第二个定时器
      t.mock.timers.tick(1000);
      assert.equal(readChildNudgeFile(sessionFile)?.milestone, "30s");

      // 子 Agent 结束：空表后定时器自行停止。
      testApi.runningSubagents.delete(running.id);
      t.mock.timers.tick(1000);
      // 换一个已经等够 65 秒的 fixture：定时器若还在，这里会立刻写 60 秒那条。
      writeWaitingActivityFile(activityFile, { waitingSince: Date.now() - 65_000, sequence: 2 });
      testApi.runningSubagents.set(
        running.id,
        createRunningFixture(sessionFile, activityFile, Date.now() - 125_000),
      );
      t.mock.timers.tick(3000);
      assert.equal(readChildNudgeFile(sessionFile)?.milestone, "30s", "the stopped interval must not tick again");
    });
  } finally {
    testApi.stopStatusRefresh();
    testApi.runningSubagents.delete("sub-1");
    rmSync(dir, { recursive: true, force: true });
  }
});

function createStalledFixture(sessionFile: string, activityFile: string): ReturnType<typeof createRunningFixture> {
  const running = createRunningFixture(sessionFile, activityFile, 0);
  // 持续读不到快照并且已经超过 stalled 阈值：会真的产生一条 stalled 播报。
  return {
    ...running,
    statusState: {
      ...running.statusState,
      snapshotState: "missing" as const,
      firstObservationAtMs: 0,
      snapshotProblemSinceMs: 0,
      currentKind: "running" as const,
    },
  };
}

test("removing a running child clears an unconsumed nudge sidecar", () => {
  const { dir, sessionFile } = tempSessionFile();
  const testApi = __test__ as any;
  try {
    writeChildNudgeFile(sessionFile, {
      id: "sub-1",
      milestone: "60s",
      text: buildChildNudgeText("60s", "Worker"),
      createdAt: 60_000,
    });
    const running = createRunningFixture(sessionFile, join(dir, "child.activity.json"), 0);
    testApi.runningSubagents.set(running.id, running);

    testApi.forgetRunningSubagent(running);

    assert.equal(testApi.runningSubagents.has(running.id), false);
    assert.equal(existsSync(childNudgeFilePath(sessionFile)), false, "a resume must not replay the old nudge");
  } finally {
    testApi.runningSubagents.delete("sub-1");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disabled status display keeps waiting supervision and drops only status broadcasts", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { dir, sessionFile } = tempSessionFile();
  const activityFile = join(dir, "child.activity.json");
  const testApi = __test__ as any;
  const disabled = { enabled: false, lineLimit: 4 };
  const enabled = { enabled: true, lineLimit: 4 };
  try {
    withEnv({ PI_EXTENSIONS_LOCALE: "en-US" }, () => {
      // 是否轮询看的是“有没有需要保护的自主子 Agent”，不是显示开关。
      assert.equal(testApi.shouldStartStatusRefresh(disabled, []), false);
      assert.equal(
        testApi.shouldStartStatusRefresh(disabled, [{ interactive: true, cli: "pi", sessionFile }]),
        false,
      );
      assert.equal(
        testApi.shouldStartStatusRefresh(disabled, [{ interactive: false, cli: "claude", sessionFile }]),
        false,
      );
      assert.equal(
        testApi.shouldStartStatusRefresh(disabled, [{ interactive: false, cli: "pi", sessionFile }]),
        true,
      );
      assert.equal(testApi.shouldStartStatusRefresh(enabled, []), true);

      // 显示关闭：interval 仍然为自主子 Agent 跑起来并写 30 秒催办 sidecar。
      const waitingSince = Date.now() - 30_000;
      writeWaitingActivityFile(activityFile, { waitingSince });
      const running = createRunningFixture(sessionFile, activityFile, waitingSince - 60_000);
      testApi.runningSubagents.set(running.id, running);
      const pi = createFakePi();
      testApi.startStatusRefresh(pi as any, disabled);
      testApi.startStatusRefresh(pi as any, disabled);
      t.mock.timers.tick(1000);
      assert.equal(readChildNudgeFile(sessionFile)?.milestone, "30s");
      assert.deepEqual(pi.sent, [], "disabled display must not send status broadcasts");
      testApi.stopStatusRefresh();
      testApi.runningSubagents.delete(running.id);
    });
  } finally {
    testApi.stopStatusRefresh();
    testApi.runningSubagents.delete("sub-1");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disabled status display still wakes the parent at 90s but sends no stalled broadcast", () => {
  const { dir, sessionFile } = tempSessionFile();
  const activityFile = join(dir, "child.activity.json");
  const stalledSession = join(dir, "stalled.jsonl");
  const testApi = __test__ as any;
  const disabled = { enabled: false, lineLimit: 4 };
  const enabled = { enabled: true, lineLimit: 4 };
  const waitingSince = 1_000;
  const wakeAt = waitingSince + WAITING_BLOCKED_MS;
  try {
    withEnv({ PI_EXTENSIONS_LOCALE: "en-US" }, () => {
      // 对照组：显示开启时，stalled 播报与 90 秒唤醒各一条。
      writeWaitingActivityFile(activityFile, { waitingSince });
      const enabledWaiting = createRunningFixture(sessionFile, activityFile, 0);
      const enabledStalled = createStalledFixture(stalledSession, join(dir, "missing-a.json"));
      testApi.runningSubagents.set(enabledWaiting.id, enabledWaiting);
      testApi.runningSubagents.set("sub-2", { ...enabledStalled, id: "sub-2" });
      const enabledPi = createFakePi();
      testApi.runStatusRefreshTick(enabledPi as any, wakeAt, enabled);
      assert.equal(
        enabledPi.sent.filter((entry) => entry.message.customType === "subagent_status").length,
        1,
      );
      assert.equal(
        enabledPi.sent.filter((entry) => entry.message.customType === "subagent_waiting_blocked").length,
        1,
      );
      testApi.runningSubagents.clear();
      clearChildNudgeFile(sessionFile);

      // 显示关闭：普通状态播报静音，但 90 秒父端唤醒必须照常发生。
      writeWaitingActivityFile(activityFile, { waitingSince });
      const disabledWaiting = createRunningFixture(sessionFile, activityFile, 0);
      const disabledStalled = createStalledFixture(stalledSession, join(dir, "missing-b.json"));
      testApi.runningSubagents.set(disabledWaiting.id, disabledWaiting);
      testApi.runningSubagents.set("sub-2", { ...disabledStalled, id: "sub-2" });
      const disabledPi = createFakePi();
      testApi.runStatusRefreshTick(disabledPi as any, wakeAt, disabled);
      assert.equal(
        disabledPi.sent.filter((entry) => entry.message.customType === "subagent_status").length,
        0,
        "status broadcasts belong to the disabled display",
      );
      const blocked = disabledPi.sent.filter(
        (entry) => entry.message.customType === "subagent_waiting_blocked",
      );
      assert.equal(blocked.length, 1, "the 90s wake-up is protection, not display");
      assert.deepEqual(blocked[0]?.options, { deliverAs: "followUp", triggerTurn: true });
      assert.equal(disabledWaiting.statusState.blockedSinceMs, wakeAt);
    });
  } finally {
    testApi.stopStatusRefresh();
    testApi.runningSubagents.clear();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a real takeover stops parent nudges and blocked reports", () => {
  const { dir, sessionFile } = tempSessionFile();
  const activityFile = join(dir, "child.activity.json");
  const testApi = __test__ as any;
  const waitingSince = 1_000;
  try {
    withEnv({ PI_EXTENSIONS_LOCALE: "en-US" }, () => {
      writeWaitingActivityFile(activityFile, { waitingSince });
      const running = createRunningFixture(sessionFile, activityFile, 0);
      testApi.runningSubagents.set(running.id, running);
      const pi = createFakePi();

      // 30 秒已经写过一条催办。
      testApi.runStatusRefreshTick(pi as any, waitingSince + 30_000);
      assert.equal(readChildNudgeFile(sessionFile)?.milestone, "30s");

      // 真人在子 pane 里输入：活动快照带 hasUserTakeover，sequence 前进。
      writeWaitingActivityFile(activityFile, {
        waitingSince: waitingSince + 31_000,
        sequence: 2,
        hasUserTakeover: true,
      });
      testApi.runStatusRefreshTick(pi as any, waitingSince + 95_000);

      assert.deepEqual(pi.sent, [], "no blocked wake-up for a human-driven child");
      assert.equal(
        existsSync(childNudgeFilePath(sessionFile)),
        false,
        "an unconsumed nudge must not survive a takeover",
      );
      assert.equal(running.waitingWatchdog, undefined);
      assert.equal(running.statusState.blockedSinceMs, null);
      assert.equal(classifyStatus(running.statusState, waitingSince + 95_000).statusLabel, null);

      // 接管后持续等待也不再重计里程碑。
      writeWaitingActivityFile(activityFile, {
        waitingSince: waitingSince + 96_000,
        sequence: 3,
        hasUserTakeover: true,
      });
      testApi.runStatusRefreshTick(pi as any, waitingSince + 200_000);
      assert.deepEqual(pi.sent, []);
      assert.equal(existsSync(childNudgeFilePath(sessionFile)), false);
    });
  } finally {
    testApi.stopStatusRefresh();
    testApi.runningSubagents.delete("sub-1");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a takeover keeps waiting status but never shows or records blocked", () => {
  let state = createStatusState({ source: "pi", startTimeMs: 0 });
  state = observeStatus(state, {
    snapshot: "present",
    updatedAt: 0,
    sequence: 1,
    phase: "waiting",
    waitingSince: 0,
  }, 0);
  const blocked = markWaitingBlocked(state, 90_000);
  assert.equal(blocked.blockedSinceMs, 90_000);

  const takenOver = observeStatus(blocked, {
    snapshot: "present",
    updatedAt: 91_000,
    sequence: 2,
    phase: "waiting",
    waitingSince: 91_000,
    hasUserTakeover: true,
  }, 91_000);
  assert.equal(takenOver.hasUserTakeover, true);
  assert.equal(markWaitingBlocked(takenOver, 200_000).blockedSinceMs, null);
  const snapshot = classifyStatus(takenOver, 200_000);
  assert.equal(snapshot.kind, "waiting");
  assert.equal(snapshot.statusLabel, null);
  assert.equal(takenOver.hasUserTakeover, true, "takeover stays sticky for the session");
});
