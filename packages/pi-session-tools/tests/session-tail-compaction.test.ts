import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertToLlm, type ExtensionAPI, type SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  SESSION_SQUASH_FORCE_TYPE,
  SESSION_SQUASH_HINT_TYPE,
  SESSION_SQUASH_TYPE,
} from "../src/session-tail-compaction-utils.ts";

type RegisteredTool = {
  name: string;
  description: string;
  promptGuidelines?: string[];
  parameters: {
    required?: string[];
    properties?: Record<string, unknown>;
  };
  execute: (
    toolCallId: string,
    params: {
      from: number;
      summary: string;
      continuation?: "auto" | "next-user";
    },
    signal: undefined,
    onUpdate: undefined,
    context: unknown,
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    isError: boolean;
    terminate?: boolean;
  }>;
};

type EventHandler = (
  event: {
    toolName?: string;
    messages?: Array<{ role?: string; stopReason?: string }>;
  },
  context: unknown,
) => unknown | Promise<unknown>;

type RegisteredCommand = {
  handler: (args: string, context: unknown) => Promise<void>;
};

type SquashMessage = {
  customType?: string;
  content?: string;
  details?: Record<string, unknown>;
};

function isSquashMessage(message: unknown): message is SquashMessage {
  return !!message
    && typeof message === "object"
    && (message as { customType?: string }).customType === SESSION_SQUASH_TYPE;
}

const VALID_HANDOFF_SUMMARY = [
  "# Handoff: test",
  "## Timeline of user and agent work",
  "- User: 提出需要继续核对的任务。",
  "- Agent: 完成当前阶段的验证。",
  "## Current focus",
  "objective：继续核对当前状态；准确停点：等待下一步。",
  "### Background and problem origin",
  "此前存在需要纠正的方向。",
  "## Errors and resolutions",
  "已记录并停止错误方向。",
  "## Code and artifact state",
  "无新的代码改动。",
  "## Environment and repository state",
  "工作区状态已核对。",
  "## Completed work and decisions",
  "已完成当前阶段。",
  "## Active issues and next actions",
  "等待下一步。",
  "## Important context and boundaries",
  "不扩大任务范围。",
  "## Suggested skills",
  "None observed.",
].join("\n");

/** 验证强制门禁、稳定的压缩锚点和两种接续模式。 */
test("强制模式限制工具，并按 continuation 控制压缩后接续", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-session-tools-force-"));
  const configDir = join(agentDir, "extensions", "pi-session-tools");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({ forceSquashContextThreshold: 0.5 }),
    "utf8",
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
    rmSync(agentDir, { recursive: true, force: true });
  });
  const moduleUrl = new URL("../src/session-tail-compaction.ts", import.meta.url);
  moduleUrl.searchParams.set("force-test", "enabled");
  const { default: sessionTailCompaction } = await import(moduleUrl.href);

  const tools: RegisteredTool[] = [];
  const commands = new Map<string, RegisteredCommand>();
  const handlers = new Map<string, EventHandler>();
  const sentMessages: Array<{ message: unknown; options: unknown }> = [];
  const emittedEvents: Array<{ channel: string; data: unknown }> = [];
  let nextSquashEntryId = 1;
  let activeTools = ["read", "bash", "session_log", "session_squash"];
  const pi = {
    /** 收集扩展注册的工具定义，供测试直接调用。 */
    registerTool(tool: RegisteredTool) {
      tools.push(tool);
    },
    /** 收集配置命令，验证 force off 会立即退出强制状态。 */
    registerCommand(name: string, command: RegisteredCommand) {
      commands.set(name, command);
    },
    /** 保存生命周期处理器，供测试模拟 turn_end、tool_call 和 agent_settled。 */
    on(eventName: string, handler: EventHandler) {
      handlers.set(eventName, handler);
    },
    appendEntry() {},
    /** 返回当前活动工具快照。 */
    getActiveTools() {
      return [...activeTools];
    },
    /** 模拟 Pi 切换活动工具集合。 */
    setActiveTools(toolNames: string[]) {
      activeTools = [...toolNames];
    },
    /** 记录扩展发送的强制任务和压缩摘要消息。 */
    sendMessage(message: unknown, options: unknown) {
      sentMessages.push({ message, options });
      if (isSquashMessage(message) && options && (options as { triggerTurn?: boolean }).triggerTurn === false) {
        branch.push({
          type: "custom_message",
          id: `squash-${nextSquashEntryId++}`,
          parentId: "a1",
          timestamp: "2026-01-01T00:00:02.000Z",
          customType: SESSION_SQUASH_TYPE,
          content: message.content ?? "",
          display: true,
          details: message.details ?? {},
        });
      }
    },
    events: {
      emit(channel: string, data: unknown): void {
        emittedEvents.push({ channel, data });
      },
      on(): () => void {
        return () => undefined;
      },
    },
  } as unknown as ExtensionAPI;

  sessionTailCompaction(pi);

  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["session_log", "session_squash"],
  );
  const squashTool = tools.find((tool) => tool.name === "session_squash");
  assert.ok(squashTool);
  assert.deepEqual(squashTool.parameters.required, [
    "from",
    "summary",
    "continuation",
  ]);
  assert.ok(squashTool.parameters.properties?.continuation);
  assert.ok(
    squashTool.promptGuidelines?.some((guideline) =>
      /自由格式|any non-empty format/.test(guideline)
    ),
  );
  assert.ok(
    squashTool.promptGuidelines?.every((guideline) =>
      guideline.includes("session_squash")
    ),
  );
  assert.ok(
    squashTool.promptGuidelines?.some((guideline) =>
      guideline.includes("next-user")
    ),
  );

  const branch: SessionEntry[] = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: "已完成任务", timestamp: 1 },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "read",
            arguments: { path: "/tmp/context.ts" },
          },
        ],
        api: "test",
        provider: "test",
        model: "test",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          },
        },
        stopReason: "stop",
        timestamp: 2,
      },
    },
  ];
  const branchTargets: string[] = [];
  const notifications: string[] = [];
  let abortCount = 0;
  let shouldFailBranch = false;
  const sessionManager = {
    getBranch: () => branch,
    getSessionId: () => "session-1",
    getLeafId: () => branch[branch.length - 1]?.id ?? "",
    /** 记录折叠时选择的分支起点。 */
    branch(entryId: string) {
      branchTargets.push(entryId);
      if (shouldFailBranch) throw new Error("branch failed");
    },
    buildContextEntries: () => branch,
  };
  const context = {
    sessionManager,
    model: { contextWindow: 2000 },
    hasUI: true,
    getContextUsage: () => ({
      tokens: 1234,
      contextWindow: 4000,
      percent: 30.85,
    }),
    /** 记录工具批结束后的强制中止。 */
    abort() {
      abortCount += 1;
    },
    ui: {
      /** 记录折叠完成通知；带来源标签的文本原样收集。 */
      notify(text: string) {
        notifications.push(text);
      },
    },
  };

  const turnEnd = handlers.get("turn_end");
  const toolCall = handlers.get("tool_call");
  const agentEnd = handlers.get("agent_end");
  const settled = handlers.get("agent_settled");
  assert.ok(turnEnd);
  assert.ok(toolCall);
  assert.ok(agentEnd);
  assert.ok(settled);

  await turnEnd({}, context);
  assert.equal(abortCount, 1);
  assert.deepEqual(activeTools, ["session_log", "session_squash"]);
  const blockedCall = await toolCall({ toolName: "bash" }, context) as {
    block: boolean;
    terminate: boolean;
    reason: string;
  };
  assert.equal(blockedCall.block, true);
  assert.equal(blockedCall.terminate, true);
  assert.match(blockedCall.reason, /bash/);

  const configCommand = commands.get("config:session-tools");
  assert.ok(configCommand);
  await configCommand.handler("force off", context);
  assert.deepEqual(activeTools, ["read", "bash", "session_log", "session_squash"]);
  await settled({}, context);
  assert.equal(sentMessages.length, 0);

  await configCommand.handler("1k", context);
  await agentEnd(
    { messages: [{ role: "assistant", stopReason: "stop" }] },
    context,
  );
  await settled({}, context);
  const hintMessage = sentMessages.find(({ message }) =>
    (message as { customType?: string }).customType === SESSION_SQUASH_HINT_TYPE
  )?.message as { content: Array<{ type: "text"; text: string }> } | undefined;
  assert.ok(hintMessage);
  assert.match(hintMessage.content[0]?.text ?? "", /1\.2k \/ 4k/);
  assert.match(hintMessage.content[0]?.text ?? "", /30\.9%/);

  await configCommand.handler("force 90%", context);
  await turnEnd({}, context);
  assert.equal(abortCount, 1);
  assert.deepEqual(activeTools, ["read", "bash", "session_log", "session_squash"]);

  await configCommand.handler("force 0", context);
  await turnEnd({}, context);
  assert.equal(abortCount, 2);
  assert.deepEqual(activeTools, ["session_log", "session_squash"]);
  await configCommand.handler("force off", context);

  await configCommand.handler("force 0.5", context);
  const persistedConfig: unknown = JSON.parse(
    readFileSync(join(configDir, "config.json"), "utf8"),
  );
  assert.ok(persistedConfig && typeof persistedConfig === "object");
  assert.equal(
    (persistedConfig as { forceSquashContextThreshold?: number })
      .forceSquashContextThreshold,
    0.5,
  );
  await turnEnd({}, context);
  assert.equal(abortCount, 3);
  assert.deepEqual(activeTools, ["session_log", "session_squash"]);

  await settled({}, context);
  await settled({}, context);
  const forceMessages = sentMessages.filter(({ message }) =>
    (message as { customType?: string }).customType === SESSION_SQUASH_FORCE_TYPE
  );
  assert.equal(forceMessages.length, 2);
  const forceText = (forceMessages[0]?.message as {
    content: Array<{ type: "text"; text: string }>;
  }).content[0]?.text ?? "";
  assert.match(forceText, /自由格式|any non-empty format/);
  assert.doesNotMatch(forceText, /固定顺序|Use these sections in order/);

  const unstructuredResult = await squashTool.execute(
    "unstructured-summary",
    {
      from: 0,
      summary: "任意格式的总结",
      continuation: "next-user",
    },
    undefined,
    undefined,
    context,
  );
  assert.equal(unstructuredResult.isError, false);
  assert.equal(unstructuredResult.terminate, true);
  await settled({}, context);
  assert.deepEqual(branchTargets, ["u1"]);

  const result = await squashTool.execute(
    "tool-1",
    {
      from: 0,
      summary: VALID_HANDOFF_SUMMARY,
      continuation: "next-user",
    },
    undefined,
    undefined,
    context,
  );
  assert.equal(result.isError, false);
  assert.equal(result.terminate, true);
  await settled({}, context);

  assert.deepEqual(branchTargets, ["u1", "u1"]);
  assert.deepEqual(activeTools, ["read", "bash", "session_log", "session_squash"]);
  const squashMessages = sentMessages.filter(({ message }) =>
    (message as { customType?: string }).customType === SESSION_SQUASH_TYPE
  );
  assert.equal(squashMessages.length, 2);
  assert.deepEqual(squashMessages[0]?.options, { triggerTurn: false });
  assert.deepEqual(squashMessages[1]?.options, { triggerTurn: false });
  const sent = squashMessages[1]?.message as {
    customType: string;
    content: string;
    details: { summary: string };
  };
  assert.equal(sent.customType, SESSION_SQUASH_TYPE);
  assert.match(sent.content, /任务状态快照|Task state snapshot/);
  assert.match(sent.content, /不是新的用户需求|not a new user request/);
  assert.doesNotMatch(sent.content, /session_log|session_squash|上下文阈值/);
  assert.ok(sent.content.endsWith(VALID_HANDOFF_SUMMARY));
  assert.doesNotMatch(sent.content, /<read-files>/);
  assert.equal(sent.details.summary, sent.content);
  assert.ok(notifications.length >= 5);
  // 所有提示都带来源标签，且非 TUI 环境下不带 ANSI 颜色。
  assert.ok(notifications.every((text) => text.startsWith("[session] ")));
  assert.ok(notifications.every((text) => !text.includes("\u001b[")));

  await configCommand.handler("force off", context);
  const normalResult = await squashTool.execute(
    "tool-2",
    {
      from: 0,
      summary: VALID_HANDOFF_SUMMARY,
      continuation: "auto",
    },
    undefined,
    undefined,
    context,
  );
  assert.equal(normalResult.isError, false);
  assert.equal(normalResult.terminate, true);
  await settled({}, context);

  assert.deepEqual(branchTargets, ["u1", "u1", "u1"]);
  const allSquashMessages = sentMessages.filter(({ message }) =>
    (message as { customType?: string }).customType === SESSION_SQUASH_TYPE
  );
  assert.equal(allSquashMessages.length, 3);
  assert.deepEqual(allSquashMessages[2]?.options, { triggerTurn: true });
  assert.deepEqual(
    emittedEvents,
    [
      { channel: "pi-session-tools:squash-completed", data: { sessionId: "session-1", leafId: "squash-1", continuation: "next-user" } },
      { channel: "pi-session-tools:squash-completed", data: { sessionId: "session-1", leafId: "squash-2", continuation: "next-user" } },
    ],
  );

  const emittedBeforeFailedBranch = emittedEvents.length;
  shouldFailBranch = true;
  const failedResult = await squashTool.execute(
    "tool-3",
    { from: 0, summary: VALID_HANDOFF_SUMMARY, continuation: "next-user" },
    undefined,
    undefined,
    context,
  );
  assert.equal(failedResult.terminate, true);
  await assert.rejects(() => settled({}, context), /branch failed/);
  assert.equal(emittedEvents.length, emittedBeforeFailedBranch);
});

test("session-squash 快照以 compaction summary 语义注入上下文", async () => {
  type ContextHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const moduleUrl = new URL("../src/session-tail-compaction.ts", import.meta.url);
  moduleUrl.searchParams.set("handoff-context-test", "enabled");
  const { default: sessionTailCompaction } = await import(moduleUrl.href);
  const handlers = new Map<string, ContextHandler>();
  const snapshot = "[Task state snapshot]\n## Current State\n继续执行 Resume";
  const squashEntry: SessionEntry = {
    type: "custom_message",
    id: "squash-1",
    parentId: "user-1",
    timestamp: "2026-01-01T00:00:01.000Z",
    customType: SESSION_SQUASH_TYPE,
    content: snapshot,
    display: true,
    details: {
      startEntryId: "user-1",
      sourceLeafId: "leaf-1",
      fromUserInputIndex: 0,
      summary: snapshot,
      tokensBefore: 1234,
    },
  };
  const pi = {
    registerTool: () => undefined,
    registerCommand: () => undefined,
    on: (eventName: string, handler: ContextHandler) => handlers.set(eventName, handler),
  } as unknown as ExtensionAPI;
  sessionTailCompaction(pi);

  const result = await handlers.get("context")?.({}, {
    sessionManager: {
      getBranch: () => [squashEntry],
      buildContextEntries: () => [squashEntry],
    },
  }) as { messages: Array<{ role?: string; summary?: string; tokensBefore?: number }> };
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0]?.role, "compactionSummary");
  assert.equal(result.messages[0]?.summary, snapshot);
  assert.equal(result.messages[0]?.tokensBefore, 1234);

  const llmMessages = convertToLlm(result.messages as Parameters<typeof convertToLlm>[0]);
  const llmContent = llmMessages[0]?.content;
  const llmText = typeof llmContent === "string"
    ? llmContent
    : llmContent?.filter((block) => block.type === "text").map((block) => block.text).join("\n") ?? "";
  assert.match(llmText, /^The conversation history before this point was compacted into the following summary:/);
  assert.match(llmText, /## Current State/);
});

/**
 * Pi 0.85/0.86：provider 从消息列表推导 instructions 与 tools，system 消息不属于对话条目，
 * 分支重建时必须继续携带，否则压缩后的模型会认为环境没有提供任何工具（0.87 起该由下面的
 * context_with_system 负责，此路径自然为空，见「Pi 0.87 起在 context_with_system 里补回」）。
 */
test("压缩分支重建上下文时保留运行时 system 消息", async () => {
  type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>;
  const moduleUrl = new URL("../src/session-tail-compaction.ts", import.meta.url);
  moduleUrl.searchParams.set("carry-system-test", "enabled");
  const { default: sessionTailCompaction } = await import(moduleUrl.href);
  const handlers = new Map<string, Handler>();
  const snapshot = "[Task state snapshot]\n## Current State\n继续执行 Resume";
  const squashEntry: SessionEntry = {
    type: "custom_message",
    id: "squash-1",
    parentId: "user-1",
    timestamp: "2026-01-01T00:00:01.000Z",
    customType: SESSION_SQUASH_TYPE,
    content: snapshot,
    display: true,
    details: {
      startEntryId: "user-1",
      sourceLeafId: "leaf-1",
      fromUserInputIndex: 0,
      summary: snapshot,
      tokensBefore: 1234,
    },
  };
  const pi = {
    registerTool: () => undefined,
    registerCommand: () => undefined,
    on: (eventName: string, handler: Handler) => handlers.set(eventName, handler),
  } as unknown as ExtensionAPI;
  sessionTailCompaction(pi);

  const runtimeSystemMessage = {
    role: "system",
    content: "",
    sections: { rules: "运行时下发的规则" },
    toolsAdded: [
      { name: "bash", description: "运行命令", parameters: { type: "object" } },
    ],
    timestamp: 111,
  };
  const contextHandler = handlers.get("context");
  assert.ok(contextHandler);

  const carried = await contextHandler(
    {
      type: "context",
      messages: [
        runtimeSystemMessage,
        { role: "user", content: "已被折叠掉的旧分支内容", timestamp: 112 },
      ],
    },
    {
      sessionManager: {
        getBranch: () => [squashEntry],
        buildContextEntries: () => [squashEntry],
      },
    },
  ) as {
    messages: Array<{
      role?: string;
      content?: unknown;
      sections?: Record<string, string>;
      toolsAdded?: Array<{ name: string }>;
      summary?: string;
    }>;
  };

  assert.equal(carried.messages.length, 2);
  assert.equal(carried.messages[0]?.role, "system");
  assert.deepEqual(carried.messages[0]?.toolsAdded?.map((tool) => tool.name), [
    "bash",
  ]);
  assert.equal(carried.messages[1]?.role, "compactionSummary");
  assert.equal(carried.messages[1]?.summary, snapshot);
  assert.ok(
    !carried.messages.some((message) =>
      String(message.content ?? "").includes("已被折叠掉的旧分支内容")
    ),
  );
});

/** 分支自身已声明同一条 system 消息时不再重复携带，避免同一份工具声明出现两次。 */
test("分支自带的 system 消息不会被重复携带", async () => {
  type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>;
  const moduleUrl = new URL("../src/session-tail-compaction.ts", import.meta.url);
  moduleUrl.searchParams.set("dedupe-system-test", "enabled");
  const { default: sessionTailCompaction } = await import(moduleUrl.href);
  const handlers = new Map<string, Handler>();
  const branchSystemMessage = {
    role: "system",
    content: "",
    sections: { rules: "分支自带的规则" },
    toolsAdded: [
      { name: "read", description: "读取文件", parameters: { type: "object" } },
    ],
    timestamp: 222,
  };
  const branch: SessionEntry[] = [
    {
      type: "message",
      id: "sys-1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: branchSystemMessage,
    },
    {
      type: "custom_message",
      id: "squash-1",
      parentId: "sys-1",
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: SESSION_SQUASH_TYPE,
      content: "快照",
      display: true,
      details: {
        startEntryId: "sys-1",
        sourceLeafId: "leaf-1",
        fromUserInputIndex: 0,
        summary: "快照",
        tokensBefore: 10,
      },
    },
  ];
  const pi = {
    registerTool: () => undefined,
    registerCommand: () => undefined,
    on: (eventName: string, handler: Handler) => handlers.set(eventName, handler),
  } as unknown as ExtensionAPI;
  sessionTailCompaction(pi);

  const contextHandler = handlers.get("context");
  assert.ok(contextHandler);
  const result = await contextHandler(
    { type: "context", messages: [branchSystemMessage] },
    {
      sessionManager: {
        getBranch: () => branch,
        buildContextEntries: () => branch,
      },
    },
  ) as { messages: Array<{ role?: string; timestamp?: number }> };

  assert.deepEqual(
    result.messages.map((message) => message.role),
    ["system", "compactionSummary"],
  );
  assert.equal(result.messages[0]?.timestamp, 222);
});

/**
 * Pi 0.87 起 `context` 处理器看不到 system 消息，Pi 只在运行时消息里仍有 system 头时才把它
 * 放回请求最前面。压缩用 branch() 换分支后新分支里没有 system 条目，provider 只能从
 * leading system 消息推导 instructions 与 tools，请求就丢掉系统提示和工具声明。
 * 这里验证：压缩前抓到的 system 消息会在压缩后的下一轮请求里回到 index 0。
 */
test("压缩后的请求用压缩前抓到的 system 消息补回提示与工具声明", async () => {
  type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>;
  const moduleUrl = new URL("../src/session-tail-compaction.ts", import.meta.url);
  moduleUrl.searchParams.set("system-aware-test", "enabled");
  const { default: sessionTailCompaction } = await import(moduleUrl.href);

  const systemHead = {
    role: "system",
    content: "",
    sections: { rules: "运行时下发的规则" },
    toolsAdded: [
      { name: "bash", description: "运行命令", parameters: { type: "object" } },
    ],
    timestamp: 111,
  };
  const userEntry: SessionEntry = {
    type: "message",
    id: "user-1",
    parentId: "sys-0",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: "已完成任务", timestamp: 1 },
  };
  const assistantEntry: SessionEntry = {
    type: "message",
    id: "assistant-1",
    parentId: "user-1",
    timestamp: "2026-01-01T00:00:00.500Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "已完成。" }],
      api: "test",
      provider: "test",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    },
  };
  const systemEntry = {
    type: "message",
    id: "sys-0",
    parentId: null,
    timestamp: "2025-12-31T23:59:59.000Z",
    message: systemHead,
  } as SessionEntry;
  const squashEntry: SessionEntry = {
    type: "custom_message",
    id: "squash-1",
    parentId: "user-1",
    timestamp: "2026-01-01T00:00:01.000Z",
    customType: SESSION_SQUASH_TYPE,
    content: "快照",
    display: true,
    details: {
      startEntryId: "user-1",
      sourceLeafId: "assistant-1",
      fromUserInputIndex: 0,
      summary: "快照",
      tokensBefore: 10,
    },
  };

  const tools: RegisteredTool[] = [];
  const handlers = new Map<string, Handler>();
  const notifications: string[] = [];
  const branchTargets: string[] = [];
  // 压缩前：transcript 里有 system 头；压缩后：新分支只剩起点 user turn 和快照。
  let branch: SessionEntry[] = [systemEntry, userEntry, assistantEntry];
  const sessionManager = {
    getBranch: () => branch,
    getSessionId: () => "session-1",
    getLeafId: () => "assistant-1",
    buildContextEntries: () => branch,
    /** 压缩前的 session 投影，扩展靠它抓 system 头。 */
    buildSessionContext: () => ({
      messages: [systemHead, userEntry.message, assistantEntry.message],
    }),
    branch(entryId: string) {
      branchTargets.push(entryId);
      branch = branch.filter((entry) => entry.id === entryId);
    },
  };
  const context = {
    sessionManager,
    model: { contextWindow: 2000 },
    hasUI: true,
    getContextUsage: () => ({ tokens: 100, contextWindow: 4000, percent: 2.5 }),
    ui: { notify: (text: string) => notifications.push(text) },
  };
  let activeTools = ["read", "bash", "session_log", "session_squash"];
  const pi = {
    registerTool: (tool: RegisteredTool) => tools.push(tool),
    registerCommand: () => undefined,
    on: (eventName: string, handler: Handler) => handlers.set(eventName, handler),
    getActiveTools: () => [...activeTools],
    setActiveTools: (toolNames: string[]) => {
      activeTools = [...toolNames];
    },
    /** 模拟 Pi 把摘要写进当前 leaf：分支变成「起点 user turn + 快照」。 */
    sendMessage: (message: unknown) => {
      if ((message as { customType?: string }).customType === SESSION_SQUASH_TYPE) {
        branch = [userEntry, squashEntry];
      }
    },
    events: {
      emit(): void {},
      on(): () => void {
        return () => undefined;
      },
    },
  } as unknown as ExtensionAPI;
  sessionTailCompaction(pi);

  const squashTool = tools.find((tool) => tool.name === "session_squash");
  const agentEnd = handlers.get("agent_end");
  const settled = handlers.get("agent_settled");
  const systemAware = handlers.get("context_with_system");
  assert.ok(squashTool);
  assert.ok(agentEnd);
  assert.ok(settled);
  assert.ok(systemAware);

  const result = await squashTool.execute(
    "tool-1",
    { from: 0, summary: VALID_HANDOFF_SUMMARY, continuation: "auto" },
    undefined,
    undefined,
    context,
  );
  assert.equal(result.isError, false);
  assert.equal(result.terminate, true);
  await agentEnd({ messages: [{ role: "assistant", stopReason: "stop" }] }, context);
  await settled({}, context);
  assert.deepEqual(branchTargets, ["user-1"]);

  // 压缩刚完成的那一轮请求已经没有 system 消息（Pi 0.87 的 context 事件也不给）。
  const carried = await systemAware(
    { type: "context_with_system", messages: [{ role: "user", content: "改", timestamp: 300 }] },
    context,
  ) as { messages: Array<{ role?: string; toolsAdded?: Array<{ name: string }>; summary?: string }> };

  assert.deepEqual(
    carried.messages.map((message) => message.role),
    ["system", "user", "compactionSummary"],
    "system 头必须回到 index 0，否则 provider 推导不出 tools",
  );
  assert.deepEqual(
    carried.messages[0]?.toolsAdded?.map((tool) => tool.name),
    ["bash"],
  );
  assert.equal(carried.messages[2]?.summary, "快照");

  // 后续轮次 Pi 重新持久化了 system 补丁时，以请求里的那份为准，不重复携带。
  const refreshedSystem = {
    role: "system",
    content: "",
    sections: { rules: "压缩后重新下发的规则" },
    toolsAdded: [
      { name: "read", description: "读取文件", parameters: { type: "object" } },
    ],
    timestamp: 400,
  };
  const refreshed = await systemAware(
    {
      type: "context_with_system",
      messages: [refreshedSystem, { role: "user", content: "继续", timestamp: 401 }],
    },
    context,
  ) as { messages: Array<{ role?: string; timestamp?: number }> };

  assert.deepEqual(
    refreshed.messages.map((message) => message.role),
    ["system", "user", "compactionSummary"],
  );
  assert.equal(refreshed.messages[0]?.timestamp, 400);
  assert.ok(
    refreshed.messages.filter((message) => message.role === "system").length === 1,
    "同一份 system 声明不能出现两次",
  );
});

/** 还没有压缩过的会话里，full transcript 钩子不改动 Pi 的请求。 */
test("未压缩的会话不干预 context_with_system", async () => {
  type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>;
  const moduleUrl = new URL("../src/session-tail-compaction.ts", import.meta.url);
  moduleUrl.searchParams.set("system-aware-passthrough-test", "enabled");
  const { default: sessionTailCompaction } = await import(moduleUrl.href);
  const handlers = new Map<string, Handler>();
  const systemHead = { role: "system", content: "提示", timestamp: 111 };
  const userEntry: SessionEntry = {
    type: "message",
    id: "user-1",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: "任务", timestamp: 1 },
  };
  const pi = {
    registerTool: () => undefined,
    registerCommand: () => undefined,
    on: (eventName: string, handler: Handler) => handlers.set(eventName, handler),
  } as unknown as ExtensionAPI;
  sessionTailCompaction(pi);

  const systemAware = handlers.get("context_with_system");
  assert.ok(systemAware);
  const passed = await systemAware(
    { type: "context_with_system", messages: [systemHead, userEntry.message] },
    {
      sessionManager: {
        getBranch: () => [userEntry],
        buildContextEntries: () => [userEntry],
        getSessionId: () => "session-1",
      },
    },
  );

  assert.equal(passed, undefined);
});
