import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadCatalog } from "pi-extensions-i18n";
import registerSubagentDone, {
  LAST_NORMAL_TEXT_MAX_CHARS,
  SQUASH_NUDGE_EXCERPT_MAX_CHARS,
  SQUASH_NUDGE_INLINE_MAX_CHARS,
  buildSquashNudgeExcerpt,
  captureLastNormalText,
  clearLastNormalTextFile,
  findLastAssistantEntryId,
  lastNormalTextFilePath,
  resolveSquashNudgeSelection,
  shouldRunNudgeInbox,
  shouldScheduleAgentEndNudge,
  writeLastNormalTextFile,
} from "../pi-extension/subagents/subagent-done.ts";
import {
  childNudgeFilePath,
  readChildNudgeFile,
  writeChildNudgeFile,
} from "../pi-extension/subagents/waiting-watchdog.ts";

const SQUASH_COMPLETED_EVENT = "pi-session-tools:squash-completed";

function tempSessionFile(prefix = "subagent-nudge"): { dir: string; sessionFile: string } {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  return { dir, sessionFile: join(dir, "session.jsonl") };
}

/** 正常 stop 的 assistant 消息，带文本块。 */
function normalStop(text: string): Record<string, unknown> {
  return {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text }],
  };
}

type EventHandler = (event: unknown, ctx: unknown) => void;
type BusHandler = (data: unknown) => void;
type EventRegistry = {
  handlers: Map<string, EventHandler>;
  on(event: string, handler: EventHandler): void;
  events: {
    on(channel: string, handler: BusHandler): () => void;
    emit(channel: string, data: unknown): void;
  };
};
type NudgeFixture = {
  api: { events: EventRegistry["events"] };
  ctx: {
    sessionManager: {
      getSessionId(): string;
      getLeafId(): string;
      getBranch(): Array<{ id: string; type: string; message?: { role: string } }>;
    };
    ui: { setWidget(): void };
    isIdle(): boolean;
    hasPendingMessages(): boolean;
    shutdown(): void;
  };
  handlers: Map<string, EventHandler>;
  registeredTools: unknown[];
  sentUserMessages: string[];
  branch: Array<{ id: string; type: string; message?: { role: string } }>;
  setIdle(isIdle: boolean): void;
  setPending(hasPendingMessages: boolean): void;
};

function createEventRegistry(): EventRegistry {
  const handlers = new Map<string, EventHandler>();
  const busHandlers = new Map<string, BusHandler[]>();
  return {
    handlers,
    on(event: string, handler: EventHandler): void {
      handlers.set(event, handler);
    },
    events: {
      on(channel: string, handler: BusHandler): () => void {
        const channelHandlers = busHandlers.get(channel) ?? [];
        channelHandlers.push(handler);
        busHandlers.set(channel, channelHandlers);
        return () => undefined;
      },
      emit(channel: string, data: unknown): void {
        for (const handler of busHandlers.get(channel) ?? []) handler(data);
      },
    },
  };
}

function createNudgeFixture(): NudgeFixture {
  const registry = createEventRegistry();
  const sentUserMessages: string[] = [];
  const registeredTools: unknown[] = [];
  let isIdle = true;
  let hasPendingMessages = false;
  // 压缩事件之后可能追加 notice；叶子判定必须基于分支内容而不是单一 leaf 相等。
  const branch: Array<{ id: string; type: string; message?: { role: string } }> = [
    { id: "squash-1", type: "custom_message" },
  ];
  const ctx = {
    sessionManager: {
      getSessionId: () => "session-1",
      getLeafId: () => branch[branch.length - 1]?.id ?? "",
      getBranch: () => branch,
    },
    ui: { setWidget() {} },
    isIdle: () => isIdle,
    hasPendingMessages: () => hasPendingMessages,
    shutdown(): void {},
  };
  const api = {
    ...registry,
    registerTool(tool: unknown): void { registeredTools.push(tool); },
    registerShortcut(): void {},
    getAllTools(): unknown[] { return []; },
    sendUserMessage(message: string): void { sentUserMessages.push(message); },
  };
  registerSubagentDone(api as unknown as ExtensionAPI);
  registry.handlers.get("session_start")?.({}, ctx);
  return {
    api,
    ctx,
    handlers: registry.handlers,
    registeredTools,
    sentUserMessages,
    branch,
    setIdle(value: boolean): void { isIdle = value; },
    setPending(value: boolean): void { hasPendingMessages = value; },
  };
}

function applyEnv(values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function withEnv(values: Record<string, string | undefined>, run: () => void): void {
  const saved = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  ) as Record<string, string | undefined>;
  try {
    applyEnv(values);
    run();
  } finally {
    applyEnv(saved);
  }
}

async function withEnvAsync<T>(
  values: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const saved = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  ) as Record<string, string | undefined>;
  try {
    applyEnv(values);
    return await run();
  } finally {
    applyEnv(saved);
  }
}

function emitSquashCompleted(
  fixture: NudgeFixture,
  overrides: Record<string, unknown> = {},
): void {
  fixture.api.events.emit(SQUASH_COMPLETED_EVENT, {
    sessionId: "session-1",
    leafId: "squash-1",
    continuation: "next-user",
    ...overrides,
  });
}

test("completion nudge runs after the agent stops normally", () => {
  assert.equal(
    shouldScheduleAgentEndNudge([{ role: "assistant", stopReason: "stop" }]),
    true,
  );
});

test("completion nudge ignores provider errors", () => {
  assert.equal(
    shouldScheduleAgentEndNudge([{ role: "assistant", stopReason: "error" }]),
    false,
  );
});

test("completion nudge ignores user aborts", () => {
  assert.equal(
    shouldScheduleAgentEndNudge([{ role: "assistant", stopReason: "aborted" }]),
    false,
  );
});

test("completion nudge ignores output-limit stops", () => {
  assert.equal(
    shouldScheduleAgentEndNudge([{ role: "assistant", stopReason: "length" }]),
    false,
  );
});

test("successful next-user squash emits one autonomous completion nudge", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  withEnv({ PI_SUBAGENT_INTERACTIVE: "0", PI_SUBAGENT_NUDGE_DELAY_MS: "1000" }, () => {
    const fixture = createNudgeFixture();
    emitSquashCompleted(fixture);
    emitSquashCompleted(fixture);
    t.mock.timers.tick(1000);
    assert.equal(fixture.sentUserMessages.length, 1);
    assert.match(fixture.sentUserMessages[0] ?? "", /subagent_done/);
  });
});

test("squash completion nudge keeps mode and activity safety boundaries", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  withEnv({ PI_SUBAGENT_INTERACTIVE: "1", PI_SUBAGENT_NUDGE_DELAY_MS: "1000" }, () => {
    const interactive = createNudgeFixture();
    emitSquashCompleted(interactive);
    t.mock.timers.tick(1000);
    assert.equal(interactive.sentUserMessages.length, 0);
  });

  withEnv({ PI_SUBAGENT_INTERACTIVE: "0", PI_SUBAGENT_NUDGE_DELAY_MS: "1000" }, () => {
    const fixture = createNudgeFixture();
    emitSquashCompleted(fixture, { continuation: "auto" });
    fixture.handlers.get("input")?.({ source: "extension" }, fixture.ctx);
    emitSquashCompleted(fixture);
    t.mock.timers.tick(1000);
    assert.equal(fixture.sentUserMessages.length, 0);
  });

  withEnv({ PI_SUBAGENT_INTERACTIVE: "0", PI_SUBAGENT_NUDGE_DELAY_MS: "1000" }, () => {
    const busy = createNudgeFixture();
    busy.setIdle(false);
    emitSquashCompleted(busy);
    const queued = createNudgeFixture();
    queued.setPending(true);
    emitSquashCompleted(queued);
    t.mock.timers.tick(1000);
    assert.equal(busy.sentUserMessages.length + queued.sentUserMessages.length, 0);
  });

  // 旧父端不传 PI_SUBAGENT_INTERACTIVE：保守视为交互式，不补偿。
  withEnv({ PI_SUBAGENT_INTERACTIVE: undefined, PI_SUBAGENT_NUDGE_DELAY_MS: "1000" }, () => {
    const legacy = createNudgeFixture();
    emitSquashCompleted(legacy);
    t.mock.timers.tick(1000);
    assert.equal(legacy.sentUserMessages.length, 0);
  });
});

test("captures the last normal assistant text without excerpting normal answers", () => {
  const text = captureLastNormalText([
    { role: "user", content: "任务" },
    {
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "第一段" },
        { type: "thinking", thinking: "内部推理" },
        { type: "text", text: "第三段" },
      ],
    },
  ]);
  assert.equal(text, "第一段\n第三段");

  assert.equal(captureLastNormalText(undefined), null);
  assert.equal(captureLastNormalText([{ role: "user", content: "只有用户" }]), null);
  // 最后一条 assistant 只有工具调用时没有可复用文本，提醒应回退到旧文案。
  assert.equal(
    captureLastNormalText([
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "旧结论" }] },
      { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "调用工具中" }] },
    ]),
    null,
  );
  // 中断、报错轮里的文本不是结论，不能当节选。
  assert.equal(
    captureLastNormalText([
      { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "被打断" }] },
    ]),
    null,
  );

  // 事故现场的 8851 字属于正常长度：必须完整保留，不能提前截断。
  const incident = "结".repeat(8851);
  assert.ok(8851 > 2000 && 8851 <= SQUASH_NUDGE_INLINE_MAX_CHARS);
  assert.equal(
    captureLastNormalText([
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: incident }] },
    ]),
    incident,
  );

  // 硬上限只防异常长文本撑爆内存；上限以内不截断。
  const long = "长".repeat(LAST_NORMAL_TEXT_MAX_CHARS + 500);
  const captured = captureLastNormalText([
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: long }] },
  ]);
  assert.ok(captured);
  assert.ok(captured.length <= LAST_NORMAL_TEXT_MAX_CHARS);
  assert.ok(captured.endsWith("…"));
  assert.equal(captured.slice(0, -1), "长".repeat(LAST_NORMAL_TEXT_MAX_CHARS - 1));
});

test("squash reminder survives a notice that advances the leaf", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  withEnv({ PI_SUBAGENT_INTERACTIVE: "0", PI_SUBAGENT_NUDGE_DELAY_MS: "1000" }, () => {
    const fixture = createNudgeFixture();
    emitSquashCompleted(fixture);
    fixture.branch.push({ id: "notice-1", type: "custom_message" });
    t.mock.timers.tick(1000);
    assert.equal(fixture.sentUserMessages.length, 1);
  });
});

test("squash reminder expires when a conversation entry follows the event", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  withEnv({ PI_SUBAGENT_INTERACTIVE: "0", PI_SUBAGENT_NUDGE_DELAY_MS: "1000" }, () => {
    const fixture = createNudgeFixture();
    emitSquashCompleted(fixture);
    fixture.branch.push({ id: "user-2", type: "message", message: { role: "user" } });
    t.mock.timers.tick(1000);
    assert.equal(fixture.sentUserMessages.length, 0);
  });

  withEnv({ PI_SUBAGENT_INTERACTIVE: "0", PI_SUBAGENT_NUDGE_DELAY_MS: "1000" }, () => {
    const fixture = createNudgeFixture();
    emitSquashCompleted(fixture);
    // 事件 leaf 已不在当前分支上：保守视为过期。
    fixture.branch.length = 0;
    fixture.branch.push({ id: "other-leaf", type: "custom_message" });
    t.mock.timers.tick(1000);
    assert.equal(fixture.sentUserMessages.length, 0);
  });
});

test("squash reminder reuses the last normal text but never auto-delivers it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { dir, sessionFile } = tempSessionFile();
  try {
    withEnv(
      {
        PI_SUBAGENT_INTERACTIVE: "0",
        PI_SUBAGENT_NUDGE_DELAY_MS: "1000",
        PI_SUBAGENT_SESSION: sessionFile,
      },
      () => {
        const fixture = createNudgeFixture();
        fixture.handlers.get("agent_end")?.(
          { messages: [normalStop("已经完成的最后结论")] },
          fixture.ctx,
        );
        emitSquashCompleted(fixture);
        t.mock.timers.tick(1000);
        assert.equal(fixture.sentUserMessages.length, 1);
        assert.match(fixture.sentUserMessages[0] ?? "", /已经完成的最后结论/);
        assert.match(fixture.sentUserMessages[0] ?? "", /subagent_done/);
        // 不自动交付：没有 .exit 上报文件，子 Agent 仍需自己确认。
        assert.equal(existsSync(`${sessionFile}.exit`), false);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("child nudge inbox injects once while idle and skips while busy", (t) => {  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { dir, sessionFile } = tempSessionFile();
  try {
    withEnv(
      {
        PI_SUBAGENT_INTERACTIVE: "0",
        PI_SUBAGENT_NUDGE_DELAY_MS: "100000",
        PI_SUBAGENT_NUDGE_INBOX_INTERVAL_MS: "500",
        PI_SUBAGENT_SESSION: sessionFile,
      },
      () => {
        const fixture = createNudgeFixture();
        fixture.handlers.get("agent_end")?.({ messages: [normalStop("done")] }, fixture.ctx);
        fixture.setIdle(false);
        assert.equal(
          writeChildNudgeFile(sessionFile, {
            id: "sub-1",
            milestone: "30s",
            text: "nudge-30",
            createdAt: 30_000,
          }),
          true,
        );
        t.mock.timers.tick(500);
        assert.deepEqual(fixture.sentUserMessages, []);
        assert.ok(readChildNudgeFile(sessionFile));

        fixture.setIdle(true);
        t.mock.timers.tick(500);
        assert.deepEqual(fixture.sentUserMessages, ["nudge-30"]);
        assert.equal(readChildNudgeFile(sessionFile), null);
        t.mock.timers.tick(500);
        assert.deepEqual(fixture.sentUserMessages, ["nudge-30"]);

        fixture.handlers.get("session_shutdown")?.({ reason: "test" }, fixture.ctx);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interactive children never consume the nudge inbox", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { dir, sessionFile } = tempSessionFile();
  try {
    withEnv(
      {
        PI_SUBAGENT_INTERACTIVE: "1",
        PI_SUBAGENT_NUDGE_DELAY_MS: "100000",
        PI_SUBAGENT_NUDGE_INBOX_INTERVAL_MS: "500",
        PI_SUBAGENT_SESSION: sessionFile,
      },
      () => {
        const fixture = createNudgeFixture();
        fixture.handlers.get("agent_end")?.({ messages: [normalStop("done")] }, fixture.ctx);
        writeChildNudgeFile(sessionFile, {
          id: "sub-1",
          milestone: "60s",
          text: "nudge-60",
          createdAt: 60_000,
        });
        t.mock.timers.tick(2000);
        assert.deepEqual(fixture.sentUserMessages, []);
        assert.ok(readChildNudgeFile(sessionFile));
        fixture.handlers.get("session_shutdown")?.({ reason: "test" }, fixture.ctx);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a completed child never receives a late squash reminder", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { dir, sessionFile } = tempSessionFile();
  try {
    await withEnvAsync(
      {
        PI_SUBAGENT_INTERACTIVE: "0",
        PI_SUBAGENT_NUDGE_DELAY_MS: "1000",
        PI_SUBAGENT_SESSION: sessionFile,
        // 调用方（workflow 子 Agent）环境里可能带 schema；带上它会让 subagent_done
        // 走校验失败分支而不置 doneCalled，测试就不再验证“已上报后不提醒”。
        PI_SUBAGENT_STRUCTURED_OUTPUT_SCHEMA: undefined,
      },
      async () => {
        const fixture = createNudgeFixture();
        emitSquashCompleted(fixture);
        const doneTool = fixture.registeredTools.find(
          (tool) => (tool as { name?: string }).name === "subagent_done",
        ) as {
          execute: (
            id: string,
            params: Record<string, unknown>,
            signal: undefined,
            onUpdate: undefined,
            ctx: unknown,
          ) => Promise<unknown>;
        };
        await doneTool.execute("call-1", {}, undefined, undefined, fixture.ctx);
        t.mock.timers.tick(1000);
        assert.deepEqual(fixture.sentUserMessages, []);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nudge inbox polling follows model-ended turns, not errors or aborts", (t) => {
  assert.equal(shouldRunNudgeInbox([{ role: "assistant", stopReason: "stop" }]), true);
  // session_squash 以终止工具结束当前轮；压缩事件在随后的 agent_settled 才到达。
  assert.equal(shouldRunNudgeInbox([{ role: "assistant", stopReason: "toolUse" }]), true);
  assert.equal(shouldRunNudgeInbox([{ role: "assistant", stopReason: "aborted" }]), false);
  assert.equal(shouldRunNudgeInbox([{ role: "assistant", stopReason: "error" }]), false);
  assert.equal(shouldRunNudgeInbox(undefined), false);

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { dir, sessionFile } = tempSessionFile();
  try {
    withEnv(
      {
        PI_SUBAGENT_INTERACTIVE: "0",
        PI_SUBAGENT_NUDGE_DELAY_MS: "100000",
        PI_SUBAGENT_NUDGE_INBOX_INTERVAL_MS: "500",
        PI_SUBAGENT_SESSION: sessionFile,
      },
      () => {
        const fixture = createNudgeFixture();
        fixture.handlers.get("agent_end")?.(
          { messages: [{ role: "assistant", stopReason: "toolUse" }] },
          fixture.ctx,
        );
        writeChildNudgeFile(sessionFile, {
          id: "sub-1",
          milestone: "30s",
          text: "nudge-after-squash",
          createdAt: 30_000,
        });
        t.mock.timers.tick(500);
        assert.deepEqual(fixture.sentUserMessages, ["nudge-after-squash"]);
        fixture.handlers.get("session_shutdown")?.({ reason: "test" }, fixture.ctx);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("squash nudge inlines normal-length text and excerpts only oversized text", () => {
  // 事故现场：8851 字的最后回答必须整段随提醒复用，不能只留前 2000 字。
  const incident = "结".repeat(8851);
  const inline = resolveSquashNudgeSelection({ text: incident, retrievalFile: "/tmp/child.jsonl.last-normal-text.md" });
  assert.equal(inline.messageKey, "squashCompletionNudgeWithText");
  assert.equal(inline.params?.excerpt, incident);

  assert.deepEqual(
    resolveSquashNudgeSelection({ text: null, retrievalFile: "/tmp/child.jsonl.last-normal-text.md" }),
    { messageKey: "squashCompletionNudge" },
  );

  // 超长：提醒只带节选 + 总字数 + 只读原文路径，完整内容按需读取。
  const long = "长".repeat(SQUASH_NUDGE_INLINE_MAX_CHARS + 1);
  const excerpted = resolveSquashNudgeSelection({ text: long, retrievalFile: "/tmp/child.jsonl.last-normal-text.md" });
  assert.equal(excerpted.messageKey, "squashCompletionNudgeWithExcerpt");
  assert.equal(excerpted.params?.totalChars, long.length);
  assert.equal(excerpted.params?.path, "/tmp/child.jsonl.last-normal-text.md");
  const excerpt = String(excerpted.params?.excerpt);
  assert.ok(excerpt.length <= SQUASH_NUDGE_EXCERPT_MAX_CHARS);
  assert.ok(excerpt.endsWith("…"));
  assert.equal(excerpt, buildSquashNudgeExcerpt(long));

  // 没有会话文件就无法按需取回，宁可内联全文也不能丢结论。
  const noPath = resolveSquashNudgeSelection({ text: long });
  assert.equal(noPath.messageKey, "squashCompletionNudgeWithText");
  assert.equal(noPath.params?.excerpt, long);
});

test("last normal text sidecar round-trips provenance and clears idempotently", () => {
  const { dir, sessionFile } = tempSessionFile("last-normal-text");
  const file = lastNormalTextFilePath(sessionFile);
  try {
    assert.equal(file, `${sessionFile}.last-normal-text.md`);
    assert.equal(
      writeLastNormalTextFile(file, "完整原文", { sessionId: "session-1", entryId: "assistant-9", capturedAt: 0 }),
      true,
    );
    const raw = readFileSync(file, "utf8");
    assert.match(raw, /session=session-1/);
    assert.match(raw, /entry=assistant-9/);
    assert.match(raw, /chars=4/);
    assert.ok(raw.includes("完整原文"));

    clearLastNormalTextFile(file);
    assert.equal(existsSync(file), false);
    // 重复删除不抛错。
    clearLastNormalTextFile(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the last assistant entry id is read from the branch for provenance", () => {
  assert.equal(
    findLastAssistantEntryId([
      { id: "u1", type: "message", message: { role: "user" } },
      { id: "a1", type: "message", message: { role: "assistant" } },
      { id: "notice-1", type: "custom_message" },
    ]),
    "a1",
  );
  assert.equal(findLastAssistantEntryId(undefined), null);
  assert.equal(findLastAssistantEntryId([]), null);
});

test("an 8851-char answer reaches the compacted child in full and is never auto-delivered", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { dir, sessionFile } = tempSessionFile("squash-full-text");
  try {
    withEnv(
      {
        PI_SUBAGENT_INTERACTIVE: "0",
        PI_SUBAGENT_NUDGE_DELAY_MS: "1000",
        PI_SUBAGENT_SESSION: sessionFile,
      },
      () => {
        const fixture = createNudgeFixture();
        const fullText = `结论开头。\n${"细节段落。".repeat(1768)}\n仍然需要复用的收尾结论。`;
        assert.ok(fullText.length > 8851, `expected a realistic long answer, got ${fullText.length}`);

        fixture.handlers.get("agent_end")?.({ messages: [normalStop(fullText)] }, fixture.ctx);
        emitSquashCompleted(fixture);
        t.mock.timers.tick(1000);

        assert.equal(fixture.sentUserMessages.length, 1);
        const message = fixture.sentUserMessages[0] ?? "";
        // 全文而不是前 2000 字：开头和收尾都在提醒里。
        assert.ok(message.includes(fullText), message);
        assert.ok(message.includes("仍然需要复用的收尾结论。"));
        // 内联全文时不需要额外落盘，也没有自动交付。
        assert.equal(existsSync(lastNormalTextFilePath(sessionFile)), false);
        assert.equal(existsSync(`${sessionFile}.exit`), false);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an oversized answer is excerpted with an on-demand read-only file, then cleaned up", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { dir, sessionFile } = tempSessionFile("squash-oversized-text");
  try {
    withEnv(
      {
        PI_SUBAGENT_INTERACTIVE: "0",
        PI_SUBAGENT_NUDGE_DELAY_MS: "1000",
        PI_SUBAGENT_SESSION: sessionFile,
      },
      () => {
        const fixture = createNudgeFixture();
        // 真实会话里最后一条 assistant 消息已经是分支上的条目（在压缩事件之前）：文件头据此写定位线索。
        fixture.branch.unshift({ id: "assistant-7", type: "message", message: { role: "assistant" } });
        const fullText = `开头记号\n${"长".repeat(SQUASH_NUDGE_INLINE_MAX_CHARS + 500)}\n末尾唯一标记-TAIL-9F3`;
        fixture.handlers.get("agent_end")?.({ messages: [normalStop(fullText)] }, fixture.ctx);
        emitSquashCompleted(fixture);
        t.mock.timers.tick(1000);

        assert.equal(fixture.sentUserMessages.length, 1);
        const message = fixture.sentUserMessages[0] ?? "";
        const path = lastNormalTextFilePath(sessionFile);
        // 提醒不塞整段超长原文，但给出总字数与只读原文路径。
        assert.ok(!message.includes("末尾唯一标记-TAIL-9F3"));
        assert.ok(message.includes(path), message);
        assert.ok(message.includes(String(fullText.length)));
        assert.match(message, /read/);

        // 完整原文只在按需读取的文件里，且不写 .exit 自动上报。
        const raw = readFileSync(path, "utf8");
        assert.ok(raw.includes("末尾唯一标记-TAIL-9F3"));
        assert.ok(raw.includes("开头记号"));
        assert.match(raw, /entry=assistant-7/);
        assert.equal(existsSync(`${sessionFile}.exit`), false);

        // session 结束就清掉原文，避免旧任务串进下一次 resume。
        fixture.handlers.get("session_shutdown")?.({ reason: "test" }, fixture.ctx);
        assert.equal(existsSync(path), false);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session start removes a previous task's readable text before a new run", () => {
  const { dir, sessionFile } = tempSessionFile("stale-text");
  const path = lastNormalTextFilePath(sessionFile);
  try {
    writeLastNormalTextFile(path, "上一个任务的结论", { sessionId: "old-session" });
    assert.equal(existsSync(path), true);
    withEnv({ PI_SUBAGENT_INTERACTIVE: "0", PI_SUBAGENT_SESSION: sessionFile }, () => {
      createNudgeFixture();
    });
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manual input records takeover, drops queued nudges, and extension input does not", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { dir, sessionFile } = tempSessionFile("takeover");
  const activityFile = join(dir, "child.activity.json");
  const events = [
    { source: "extension", expected: undefined },
    { source: "interactive", expected: true },
  ] as const;
  try {
    for (const scenario of events) {
      withEnv(
        {
          PI_SUBAGENT_INTERACTIVE: "0",
          PI_SUBAGENT_NUDGE_DELAY_MS: "100000",
          PI_SUBAGENT_NUDGE_INBOX_INTERVAL_MS: "500",
          PI_SUBAGENT_SESSION: sessionFile,
          PI_SUBAGENT_ACTIVITY_FILE: activityFile,
          PI_SUBAGENT_ID: "sub-1",
        },
        () => {
          const fixture = createNudgeFixture();
          fixture.handlers.get("agent_start")?.({}, fixture.ctx);
          fixture.handlers.get("input")?.({ source: scenario.source }, fixture.ctx);
          const activity = JSON.parse(readFileSync(activityFile, "utf8")) as { hasUserTakeover?: boolean };
          assert.equal(activity.hasUserTakeover, scenario.expected, scenario.source);

          if (scenario.source === "interactive") {
            // 真人接管：已写入的催办被清掉，之后的催办也不再注入。
            writeChildNudgeFile(sessionFile, {
              id: "sub-1",
              milestone: "30s",
              text: "nudge-30",
              createdAt: 30_000,
            });
            fixture.handlers.get("input")?.({ source: "interactive" }, fixture.ctx);
            assert.equal(readChildNudgeFile(sessionFile), null);
            writeChildNudgeFile(sessionFile, {
              id: "sub-1",
              milestone: "60s",
              text: "nudge-60",
              createdAt: 60_000,
            });
            t.mock.timers.tick(2000);
            assert.deepEqual(fixture.sentUserMessages, []);
          }
        },
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every squash nudge variant has non-empty zh-CN and en-US copy", () => {
  const catalog = loadCatalog(new URL("../locales/index.json", import.meta.url));
  for (const key of [
    "squashCompletionNudge",
    "squashCompletionNudgeWithText",
    "squashCompletionNudgeWithExcerpt",
  ]) {
    assert.ok(catalog[key], `missing locale key ${key}`);
    assert.ok(catalog[key]?.["zh-CN"].trim().length > 0, `${key} zh-CN must not be empty`);
    assert.ok(catalog[key]?.["en-US"].trim().length > 0, `${key} en-US must not be empty`);
  }
  const excerptCopy = catalog.squashCompletionNudgeWithExcerpt;
  assert.match(excerptCopy?.["zh-CN"] ?? "", /\{excerpt\}/);
  assert.match(excerptCopy?.["zh-CN"] ?? "", /\{path\}/);
  assert.match(excerptCopy?.["en-US"] ?? "", /\{totalChars\}/);
});
