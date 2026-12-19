import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { TERMINAL_RENAME_CONTEXT_ENV, readSurfaceRenameContext } from "pi-terminal-mux";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

import {
  getLeafId,
  getNewEntries,
  findLastAssistantMessage,
  appendBranchSummary,
  copySessionFile,
  mergeNewEntries,
  seedSubagentSessionFile,
} from "../pi-extension/subagents/session.ts";

import {
  shellEscape,
  isCmuxAvailable,
  isWezTermAvailable,
  parseCmuxFocusedSnapshot,
  parseCmuxFocusedSnapshotFromJson,
  parseCmuxJson,
  parseCmuxPaneRefForSurface,
  parseCmuxPaneRefForSurfaceFromJson,
  canSplitZellijPane,
  predictZellijSplitDirection,
  selectZellijPlacement,
  selectZellijStackPlacement,
} from "pi-terminal-mux";
import {
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatStatusLine,
  formatTransitionLine,
  markWaitingBlocked,
  observeStatus,
  loadStatusConfig,
  parseStatusConfig,
} from "../pi-extension/subagents/status.ts";
import {
  createSubagentActivityRecorder,
  getSubagentActivityFile,
  readSubagentActivityFile,
} from "../pi-extension/subagents/activity.ts";
import {
  shouldMarkUserTookOver,
  shouldAutoExitOnAgentEnd,
} from "../pi-extension/subagents/subagent-done.ts";
import {
  applyPersistedMuxPreference,
  loadHerdrModeConfig,
  loadMuxConfig,
  loadSubagentExtensionsConfig,
  loadSubagentSpawningConfig,
  saveHerdrMode,
  saveMuxPreference,
  saveSubagentExtensions,
} from "../pi-extension/subagents/mux-config.ts";

// --- Helpers ---

function createTestDir(): string {
  return mkdtempSync(join(tmpdir(), "subagents-test-"));
}

function createSessionFile(dir: string, entries: object[]): string {
  const file = join(dir, "test-session.jsonl");
  const content = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(file, content);
  return file;
}

/**
 * Run a test body in a fresh temp directory and clean up afterwards.
 * Awaits the body, so async bodies finish (and their cleanup runs) before the
 * caller continues — an unawaited async body leaked env restore into the next test.
 */
async function withTempDir(run: (dir: string) => void | Promise<void>) {
  const dir = createTestDir();
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createMockExtensionApi() {
  const registeredTools: Array<any> = [];
  const registeredCommands: Array<any> = [];
  const registeredMessageRenderers: Array<any> = [];
  const sentUserMessages: string[] = [];
  const sentMessages: Array<any> = [];
  return {
    registeredTools,
    registeredCommands,
    registeredMessageRenderers,
    sentUserMessages,
    sentMessages,
    api: {
      on() {},
      registerTool(tool: any) {
        registeredTools.push(tool);
      },
      registerCommand(name: string, command: any) {
        registeredCommands.push({ name, ...command });
      },
      registerMessageRenderer(name: string, renderer: any) {
        registeredMessageRenderers.push({ name, renderer });
      },
      registerShortcut() {},
      sendUserMessage(message: string) {
        sentUserMessages.push(message);
      },
      sendMessage(message: any, options?: any) {
        sentMessages.push({ message, options });
      },
      getAllTools() {
        return [];
      },
    } as any,
  };
}

function restoreEnvVar(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

function withMockedNow<T>(now: number, fn: () => T): T {
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    return fn();
  } finally {
    Date.now = originalNow;
  }
}

function writeAgentFile(
  agentsDir: string,
  name: string,
  frontmatter: string,
  body = "You are a test agent.",
) {
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`);
}

async function withIsolatedAgentEnv(
  fn: (paths: {
    projectDir: string;
    projectAgentsDir: string;
    globalDir: string;
    globalAgentsDir: string;
  }) => Promise<void> | void,
) {
  const root = createTestDir();
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const projectDir = join(root, "project");
  const projectAgentsDir = join(projectDir, ".pi", "agents");
  const globalDir = join(root, "global");
  const globalAgentsDir = join(globalDir, "agents");

  mkdirSync(projectAgentsDir, { recursive: true });
  mkdirSync(globalAgentsDir, { recursive: true });
  process.chdir(projectDir);
  process.env.PI_CODING_AGENT_DIR = globalDir;

  try {
    await fn({ projectDir, projectAgentsDir, globalDir, globalAgentsDir });
  } finally {
    process.chdir(previousCwd);
    restoreEnvVar("PI_CODING_AGENT_DIR", previousAgentDir);
    rmSync(root, { recursive: true, force: true });
  }
}
const SESSION_HEADER = { type: "session", id: "sess-001", version: 3 };
const MODEL_CHANGE = { type: "model_change", id: "mc-001", parentId: null };
const USER_MSG = {
  type: "message",
  id: "user-001",
  parentId: "mc-001",
  message: {
    role: "user",
    content: [{ type: "text", text: "Hello, plan something" }],
  },
};
const ASSISTANT_MSG = {
  type: "message",
  id: "asst-001",
  parentId: "user-001",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Here is my plan..." }],
  },
};
const ASSISTANT_MSG_2 = {
  type: "message",
  id: "asst-002",
  parentId: "asst-001",
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Let me think..." },
      { type: "text", text: "Updated plan with details." },
    ],
  },
};
const TOOL_RESULT = {
  type: "message",
  id: "tool-001",
  parentId: "asst-001",
  message: {
    role: "toolResult",
    toolCallId: "tc-001",
    toolName: "bash",
    content: [{ type: "text", text: "output here" }],
  },
};

// --- Tests ---

describe("session.ts", () => {
  let dir: string;

  before(() => {
    dir = createTestDir();
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("getLeafId", () => {
    it("returns last entry id", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      assert.equal(getLeafId(file), "asst-001");
    });

    it("returns null for empty file", () => {
      const file = join(dir, "empty.jsonl");
      writeFileSync(file, "");
      assert.equal(getLeafId(file), null);
    });
  });

  describe("getNewEntries", () => {
    it("returns entries after a given line", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 2);
      assert.equal(entries[0].id, "user-001");
      assert.equal(entries[1].id, "asst-001");
    });

    it("returns empty array when no new entries", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE]);
      const entries = getNewEntries(file, 2);
      assert.equal(entries.length, 0);
    });
  });

  describe("findLastAssistantMessage", () => {
    it("finds last assistant text", () => {
      const entries = [USER_MSG, ASSISTANT_MSG, ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips thinking blocks, gets text only", () => {
      const entries = [ASSISTANT_MSG_2] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Updated plan with details.");
    });

    it("skips tool results", () => {
      const entries = [ASSISTANT_MSG, TOOL_RESULT] as any[];
      const text = findLastAssistantMessage(entries);
      assert.equal(text, "Here is my plan...");
    });

    it("returns null when no assistant messages", () => {
      const entries = [USER_MSG] as any[];
      assert.equal(findLastAssistantMessage(entries), null);
    });

    it("returns null for empty array", () => {
      assert.equal(findLastAssistantMessage([]), null);
    });

    it("skips empty assistant messages and returns real content above", () => {
      const realMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Real summary content." }],
        },
      };
      const emptyMsg = {
        type: "message",
        message: {
          role: "assistant",
          content: [],
        },
      };
      const entries = [realMsg, emptyMsg] as any[];
      assert.equal(findLastAssistantMessage(entries), "Real summary content.");
    });
  });

  describe("appendBranchSummary", () => {
    it("appends valid branch_summary entry", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG, ASSISTANT_MSG]);
      const id = appendBranchSummary(file, "user-001", "asst-001", "The plan was created.");

      assert.ok(id, "should return an id");
      assert.equal(typeof id, "string");

      // Read back and verify
      const lines = readFileSync(file, "utf8").trim().split("\n");
      assert.equal(lines.length, 4); // 3 original + 1 summary

      const summary = JSON.parse(lines[3]);
      assert.equal(summary.type, "branch_summary");
      assert.equal(summary.id, id);
      assert.equal(summary.parentId, "user-001");
      assert.equal(summary.fromId, "asst-001");
      assert.equal(summary.summary, "The plan was created.");
      assert.ok(summary.timestamp);
    });

    it("uses branchPointId as fromId fallback", () => {
      const file = createSessionFile(dir, [SESSION_HEADER]);
      appendBranchSummary(file, "branch-pt", null, "summary");

      const lines = readFileSync(file, "utf8").trim().split("\n");
      const summary = JSON.parse(lines[1]);
      assert.equal(summary.fromId, "branch-pt");
    });
  });

  describe("copySessionFile", () => {
    it("creates a copy with different path", () => {
      const file = createSessionFile(dir, [SESSION_HEADER, USER_MSG]);
      const copyDir = join(dir, "copies");
      mkdirSync(copyDir, { recursive: true });
      const copy = copySessionFile(file, copyDir);

      assert.notEqual(copy, file);
      assert.ok(copy.endsWith(".jsonl"));
      assert.equal(readFileSync(copy, "utf8"), readFileSync(file, "utf8"));
    });
  });

  describe("seedSubagentSessionFile", () => {
    it("creates a lineage-only child session with parent linkage and no copied turns", () => {
      const parentFile = createSessionFile(dir, [SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG]);
      const childFile = join(dir, "lineage-child.jsonl");

      seedSubagentSessionFile({
        parentSessionFile: parentFile,
        childSessionFile: childFile,
        childCwd: "/tmp/child-cwd",
      });

      const lines = readFileSync(childFile, "utf8").trim().split("\n");
      assert.equal(lines.length, 1);

      const header = JSON.parse(lines[0]);
      assert.equal(header.type, "session");
      assert.equal(header.parentSession, parentFile);
      assert.equal(header.cwd, "/tmp/child-cwd");
    });
  });

  describe("mergeNewEntries", () => {
    it("appends new entries from source to target", () => {
      // Source starts with same base (2 entries), then has 1 new entry
      const sourceFile = join(dir, "merge-source.jsonl");
      const targetFile = join(dir, "merge-target.jsonl");
      writeFileSync(
        sourceFile,
        [SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );
      writeFileSync(
        targetFile,
        [SESSION_HEADER, USER_MSG].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );

      // Merge entries after line 2 (the shared base)
      const merged = mergeNewEntries(sourceFile, targetFile, 2);
      assert.equal(merged.length, 1);
      assert.equal(merged[0].id, "asst-001");

      // Target should now have 3 entries
      const targetLines = readFileSync(targetFile, "utf8").trim().split("\n");
      assert.equal(targetLines.length, 3);
    });
  });
});

describe("status.ts", () => {
  it("parses strict config objects", () => {
    const disabled = parseStatusConfig({ status: { enabled: false } });

    assert.deepEqual(disabled, {
      enabled: false,
      lineLimit: 4,
    });
  });

  it("loads a valid config file", () => {
    const examplePath = fileURLToPath(new URL("../config.json.example", import.meta.url));
    const config = loadStatusConfig(examplePath);

    assert.deepEqual(config, {
      enabled: true,
      lineLimit: 4,
    });
  });

  it("loads the shared example when local config is absent", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      const config = loadStatusConfig(join(dir, "config.json"), examplePath);

      assert.deepEqual(config, {
        enabled: true,
        lineLimit: 4,
      });
    });
  });

  it("fails fast for invalid config shapes", () => {
    assert.throws(
      () => parseStatusConfig({ status: { enabled: "false" } }),
      /status\.enabled must be a boolean/,
    );
    assert.throws(
      () => parseStatusConfig({ status: { enabled: true, defaultCadenceSeconds: 60 } }),
      /status has unsupported key\(s\): defaultCadenceSeconds/,
    );
  });

  it("reports when neither local nor shared config exists", () => {
    withTempDir((dir) => {
      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), join(dir, "config.json.example")),
        /Missing subagent status config\. Expected .*config\.json.*or.*config\.json\.example/,
      );
    });
  });

  it("reports invalid JSON from the shared example path", () => {
    withTempDir((dir) => {
      const examplePath = join(dir, "config.json.example");
      writeFileSync(examplePath, "{\n");

      assert.throws(
        () => loadStatusConfig(join(dir, "config.json"), examplePath),
        /Invalid JSON in subagent config .*config\.json\.example/,
      );
    });
  });

  it("fails on invalid local config instead of falling back to the shared example", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const examplePath = join(dir, "config.json.example");
      writeFileSync(configPath, "{\n");
      writeFileSync(
        examplePath,
        JSON.stringify({ status: { enabled: true } }, null, 2) + "\n",
      );

      assert.throws(
        () => loadStatusConfig(configPath, examplePath),
        /Invalid JSON in subagent config .*config\.json/,
      );
    });
  });

  it("keeps a missing snapshot as starting until the fixed watchdog threshold", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    assert.equal(classifyStatus(state, 60_999).kind, "starting");
    const stalled = classifyStatus(state, 61_000);
    assert.equal(stalled.kind, "stalled");
    assert.equal(stalled.statusLabel, null);
  });

  it("classifies active snapshots without aging into stalled", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
      latestEvent: "tool_execution_start",
    }, 5_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.activityLabel, "bash");
    assert.equal(snapshot.activeDurationText, "3m");
  });

  it("classifies waiting snapshots as healthy idle without becoming stalled", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_000);

    const snapshot = classifyStatus(state, 240_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.waitingDurationText, "3m");
  });

  it("uses elapsed-only fallback for claude-backed subagents", () => {
    const state = createStatusState({ source: "claude", startTimeMs: 0 });
    const snapshot = classifyStatus(state, 125_000);

    assert.equal(snapshot.kind, "running");
    assert.equal(snapshot.elapsedText, "2m");
  });

  it("detects stalled transitions and recovery", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, { snapshot: "missing" }, 1_000);

    let advanced = advanceStatusState(state, 95_000);
    assert.equal(advanced.transition, "stalled");
    assert.equal(advanced.snapshot.kind, "stalled");

    state = observeStatus(advanced.nextState, {
      snapshot: "present",
      updatedAt: 96_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: 96_000,
      latestEvent: "agent_end",
    }, 96_000);
    advanced = advanceStatusState(state, 97_000);
    assert.equal(advanced.transition, "recovered");
    assert.equal(advanced.snapshot.kind, "waiting");
  });

  it("keeps the last healthy kind during transient snapshot loss", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 5_000,
    }, 5_000);
    state = advanceStatusState(state, 6_000).nextState;
    state = observeStatus(state, { snapshot: "missing" }, 10_000);

    const snapshot = classifyStatus(state, 20_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("forces an active state to waiting after interrupt", () => {
    const now = 20_000;
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);

    assert.equal(classifyStatus(state, now).kind, "active");

    const forced = forceStatusAfterInterrupt(state, now);
    const snapshot = classifyStatus(forced, now);

    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");
    assert.equal(snapshot.waitingDurationText, "0s");
    assert.equal(forced.activeNow, false);
  });

  it("orders same-millisecond snapshots by sequence", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 10_000,
      activityLabel: "bash",
    }, 10_000);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 10_000,
      sequence: 3,
      phase: "waiting",
      waitingSince: 10_000,
      latestEvent: "agent_end",
    }, 10_001);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.latestEvent, "agent_end");
  });

  it("recovers from a transient snapshot read failure with the same valid snapshot", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = observeStatus(state, { snapshot: "missing" }, 10_000);
    assert.equal(classifyStatus(state, 10_000).statusLabel, null);

    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 11_000);

    const snapshot = classifyStatus(state, 11_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(snapshot.statusLabel, null);
  });

  it("ignores stale and exact old snapshots after interrupt and accepts newer snapshots", () => {
    let state = createStatusState({ source: "pi", startTimeMs: 0 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 5_000);
    state = forceStatusAfterInterrupt(state, 20_000);

    const stale = observeStatus(state, {
      snapshot: "present",
      updatedAt: 5_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 5_000,
      activityLabel: "bash",
    }, 21_000);
    let snapshot = classifyStatus(stale, 21_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const sameTimestamp = observeStatus(stale, {
      snapshot: "present",
      updatedAt: 20_000,
      sequence: 1,
      phase: "active",
      active: true,
      activeScope: "tool",
      activeSince: 20_000,
      activityLabel: "bash",
    }, 22_000);
    snapshot = classifyStatus(sameTimestamp, 22_000);
    assert.equal(snapshot.kind, "waiting");
    assert.equal(snapshot.activityLabel, "interrupted");

    const resumed = observeStatus(sameTimestamp, {
      snapshot: "present",
      sequence: 2,
      updatedAt: 25_000,
      phase: "active",
      active: true,
      activeScope: "streaming",
      activeSince: 25_000,
      activityLabel: "streaming",
    }, 25_000);
    snapshot = classifyStatus(resumed, 25_000);
    assert.equal(snapshot.kind, "active");
    assert.equal(resumed.activeScope, "streaming");
  });

  it("normalizes and truncates long newline-heavy names", () => {
    const longName = `Worker\n\n${"very-long-name-".repeat(12)}`;
    const stalledState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      { snapshot: "missing" },
      1_000,
    );
    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 299_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 299_000,
        activityLabel: "write",
      },
      299_000,
    );
    const line = formatStatusLine(longName, classifyStatus(stalledState, 240_000));
    const recovered = formatTransitionLine(longName, classifyStatus(activeState, 300_000), "recovered");

    assert.doesNotMatch(line, /\n/);
    assert.doesNotMatch(recovered, /\n/);
    assert.ok(line.length <= 120, `expected bounded line length, got ${line.length}`);
    assert.ok(recovered.length <= 120, `expected bounded line length, got ${recovered.length}`);
  });

  it("caps visible status lines and reports overflow consistently", () => {
    const waitingState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      { snapshot: "present", updatedAt: 180_000, sequence: 1, phase: "waiting", waitingSince: 180_000 },
      180_000,
    );
    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 419_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 419_000,
        activityLabel: "bash",
      },
      419_000,
    );
    const waitingLine = formatStatusLine("Worker", classifyStatus(waitingState, 300_000));
    const recoveredLine = formatTransitionLine("Worker", classifyStatus(activeState, 420_000), "recovered");
    const lines = [waitingLine, recoveredLine, "Scout running 2m.", "Reviewer running 4m.", "Planner running 6m."];
    const capped = capStatusLines(lines, 3);
    const aggregate = formatStatusAggregate(lines, 3);

    assert.equal(waitingLine, "Worker running 5m, waiting 2m.");
    assert.equal(recoveredLine, "Worker running 7m, recovered; active (bash 1s).");
    assert.deepEqual(capped.visibleLines, [waitingLine, recoveredLine, "Scout running 2m."]);
    assert.equal(capped.overflow, 2);
    assert.match(aggregate, /^Subagent status:/);
    assert.match(aggregate, /\+2 more running\./);
    assert.doesNotMatch(aggregate, /\/tmp|\.jsonl/);
  });
});

describe("subagent mux config", () => {
  it("loads the persisted preference and lets environment variables override it", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      writeFileSync(configPath, JSON.stringify({ mux: "tmux" }));

      const previousTerminalMux = process.env.PI_TERMINAL_MUX;
      const previousSubagentMux = process.env.PI_SUBAGENT_MUX;
      delete process.env.PI_TERMINAL_MUX;
      delete process.env.PI_SUBAGENT_MUX;
      try {
        assert.deepEqual(loadMuxConfig(configPath), { mux: "tmux", source: "file" });
        process.env.PI_TERMINAL_MUX = "zellij";
        assert.deepEqual(loadMuxConfig(configPath), { mux: "zellij", source: "environment" });
      } finally {
        if (previousTerminalMux === undefined) delete process.env.PI_TERMINAL_MUX;
        else process.env.PI_TERMINAL_MUX = previousTerminalMux;
        if (previousSubagentMux === undefined) delete process.env.PI_SUBAGENT_MUX;
        else process.env.PI_SUBAGENT_MUX = previousSubagentMux;
      }
    });
  });

  it("loads the global subagent spawning switch and disables it by default", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");

      assert.deepEqual(loadSubagentSpawningConfig(configPath), {
        allowSubagentSpawning: false,
        source: "default",
      });

      writeFileSync(configPath, JSON.stringify({ allowSubagentSpawning: true }));
      assert.deepEqual(loadSubagentSpawningConfig(configPath), {
        allowSubagentSpawning: true,
        source: "file",
      });
    });
  });

  it("loads explicit child extensions and defaults to an empty list", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");

      assert.deepEqual(loadSubagentExtensionsConfig(configPath), {
        extensions: [],
        source: "default",
      });

      writeFileSync(
        configPath,
        JSON.stringify({ subagentExtensions: ["~/extensions/example.ts", "relative.ts"] }),
      );
      assert.deepEqual(loadSubagentExtensionsConfig(configPath), {
        extensions: ["~/extensions/example.ts", "relative.ts"],
        source: "file",
      });
    });
  });

  it("saves and normalizes explicit child extensions", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const saved = saveSubagentExtensions([" ~/one.ts ", "two.ts", "~/one.ts"], configPath);

      assert.deepEqual(saved, {
        extensions: ["~/one.ts", "two.ts"],
        source: "file",
      });
      assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
        subagentExtensions: ["~/one.ts", "two.ts"],
      });
    });
  });

  it("saves a preference and makes it effective immediately", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const previousTerminalMux = process.env.PI_TERMINAL_MUX;
      const previousSubagentMux = process.env.PI_SUBAGENT_MUX;
      try {
        const saved = saveMuxPreference("tmux", configPath);
        assert.deepEqual(saved, { mux: "tmux", source: "file" });
        assert.equal(process.env.PI_TERMINAL_MUX, "tmux");
        assert.equal(loadMuxConfig(configPath).mux, "tmux");

        saveMuxPreference("auto", configPath);
        assert.equal(process.env.PI_TERMINAL_MUX, undefined);
        assert.equal(process.env.PI_SUBAGENT_MUX, undefined);
        assert.equal(loadMuxConfig(configPath).mux, "auto");
      } finally {
        if (previousTerminalMux === undefined) delete process.env.PI_TERMINAL_MUX;
        else process.env.PI_TERMINAL_MUX = previousTerminalMux;
        if (previousSubagentMux === undefined) delete process.env.PI_SUBAGENT_MUX;
        else process.env.PI_SUBAGENT_MUX = previousSubagentMux;
      }
    });
  });

  it("persists Herdr mode and lets the environment override it", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const previousHerdrMode = process.env.PI_SUBAGENT_HERDR_MODE;
      delete process.env.PI_SUBAGENT_HERDR_MODE;
      try {
        writeFileSync(configPath, JSON.stringify({ mux: "herdr", herdrMode: "tab" }));
        assert.deepEqual(loadHerdrModeConfig(configPath), { herdrMode: "tab", source: "file" });

        process.env.PI_SUBAGENT_HERDR_MODE = "split";
        assert.deepEqual(loadHerdrModeConfig(configPath), { herdrMode: "split", source: "environment" });
      } finally {
        if (previousHerdrMode === undefined) delete process.env.PI_SUBAGENT_HERDR_MODE;
        else process.env.PI_SUBAGENT_HERDR_MODE = previousHerdrMode;
      }
    });
  });

  it("applies and saves the persisted Herdr mode immediately", () => {
    withTempDir((dir) => {
      const configPath = join(dir, "config.json");
      const previousHerdrMode = process.env.PI_SUBAGENT_HERDR_MODE;
      delete process.env.PI_SUBAGENT_HERDR_MODE;
      try {
        writeFileSync(configPath, JSON.stringify({ herdrMode: "tab", status: { enabled: true } }));
        applyPersistedMuxPreference(configPath);
        assert.equal(process.env.PI_SUBAGENT_HERDR_MODE, "tab");

        const saved = saveHerdrMode("split", configPath);
        assert.deepEqual(saved, { herdrMode: "split", source: "file" });
        assert.equal(process.env.PI_SUBAGENT_HERDR_MODE, "split");
        assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
          herdrMode: "split",
          status: { enabled: true },
        });

        process.env.PI_SUBAGENT_HERDR_MODE = "tiles";
        applyPersistedMuxPreference(configPath);
        assert.equal(process.env.PI_SUBAGENT_HERDR_MODE, "tiles");
      } finally {
        if (previousHerdrMode === undefined) delete process.env.PI_SUBAGENT_HERDR_MODE;
        else process.env.PI_SUBAGENT_HERDR_MODE = previousHerdrMode;
      }
    });
  });
});

describe("subagent mux command parsing", () => {
  const testApi = (subagentsModule as unknown as {
    __test__: {
      parseMuxConfigRequest: (value: string) => {
        preference: string;
        herdrMode?: string;
      } | null;
      parseSubagentExtensionPaths: (value: string) => string[] | null;
    };
  }).__test__;

  it("accepts Herdr split/tab and rejects modes for other backends", () => {
    assert.deepEqual(testApi.parseMuxConfigRequest("herdr split"), {
      preference: "herdr",
      herdrMode: "split",
    });
    assert.deepEqual(testApi.parseMuxConfigRequest("herdr TAB"), {
      preference: "herdr",
      herdrMode: "tab",
    });
    assert.deepEqual(testApi.parseMuxConfigRequest("herdr"), { preference: "herdr" });
    assert.equal(testApi.parseMuxConfigRequest("tmux tab"), null);
    assert.equal(testApi.parseMuxConfigRequest("herdr tiles"), null);
  });

  it("parses comma-separated extension paths and rejects empty entries", () => {
    assert.deepEqual(testApi.parseSubagentExtensionPaths("~/one.ts, relative.ts,~/one.ts"), [
      "~/one.ts",
      "relative.ts",
    ]);
    assert.equal(testApi.parseSubagentExtensionPaths("~/one.ts,,relative.ts"), null);
  });
});

describe("subagent discovery", () => {
  const testApi = subagentsModule.__test__;

  it("discovers project and global extension entrypoints and keeps missing configured paths visible", () => {
    withTempDir((dir) => {
      const projectDir = join(dir, "project");
      const agentDir = join(dir, "agent");
      const projectExtensionDir = join(projectDir, ".pi", "extensions", "project-extension");
      const globalExtensionDir = join(agentDir, "extensions", "global-extension");
      mkdirSync(projectExtensionDir, { recursive: true });
      mkdirSync(globalExtensionDir, { recursive: true });
      writeFileSync(
        join(projectExtensionDir, "package.json"),
        JSON.stringify({ name: "project-extension", pi: { extensions: ["./entry.ts"] } }),
      );
      writeFileSync(join(projectExtensionDir, "entry.ts"), "export default () => {};\n");
      writeFileSync(join(globalExtensionDir, "index.ts"), "export default () => {};\n");

      const candidates = testApi.discoverSubagentExtensionCandidates({
        cwd: projectDir,
        agentDir,
        configured: ["extensions/missing-extension/index.ts"],
      });

      assert.ok(candidates.some((candidate) => candidate.path.endsWith("project-extension/entry.ts")));
      assert.ok(candidates.some((candidate) => candidate.path.endsWith("global-extension/index.ts")));
      assert.deepEqual(
        candidates.find((candidate) => candidate.missing)?.path,
        join(agentDir, "extensions/missing-extension/index.ts"),
      );
    });
  });

  it("passes only opted-in built-ins alongside installed files and rereads changes", async () => {
    await withIsolatedAgentEnv(async ({ globalDir }) => {
      const { api, registeredCommands } = createMockExtensionApi();
      subagentsModule.default(api);
      const command = registeredCommands.find(({ name }) => name === "config:subagent");
      const ctx = { hasUI: false, ui: { notify() {} } };
      const entry = join(globalDir, "custom.ts");
      writeFileSync(entry, "export default () => {};\n");
      assert.deepEqual(testApi.buildChildExtensionArgs().slice(3), []);
      await command.handler("extensions builtin:codemode,custom.ts,missing.ts,builtin:tool-search", ctx);
      assert.deepEqual(testApi.buildChildExtensionArgs().slice(3), [
        "--extension", "'builtin:codemode'", "--extension", shellEscape(entry), "--extension", "'builtin:tool-search'",
      ]);
      await command.handler("extensions clear", ctx);
      assert.deepEqual(testApi.buildChildExtensionArgs().slice(3), []);
    });
  });

  it("groups built-ins and round-trips chooser toggles without rewriting existing paths", async () => {
    await withIsolatedAgentEnv(async ({ globalDir }) => {
      const { api, registeredCommands } = createMockExtensionApi();
      subagentsModule.default(api);
      const command = registeredCommands.find(({ name }) => name === "config:subagent-extensions");
      writeFileSync(join(globalDir, "custom.ts"), "export default () => {};\n");
      saveSubagentExtensions(["custom.ts", "builtin:llama.cpp"]);
      for (const marker of ["○", "●"]) {
        let selections = 0;
        await command.handler("", { hasUI: true, ui: {
          notify() {},
          select(_title: string, rows: string[]) {
            assert.match(rows[0], /subagent-done\.ts/);
            const builtins = rows.slice(1, 5);
            for (const row of builtins) assert.match(row, /^(●|○) (Built-in|内置扩展) · builtin:/);
            assert.match(rows[5], /custom\.ts/);
            assert.deepEqual(builtins.map((row) => row.match(/builtin:([\w.-]+)/)?.[1]),
              ["codemode", "tool-search", "mcp", "llama.cpp"]);
            assert.ok(builtins[3].startsWith("●"));
            if (selections++ === 0) {
              assert.ok(builtins[0].startsWith(marker));
              return builtins[0];
            }
            assert.equal(selections, 2);
            assert.ok(!builtins[0].startsWith(marker));
            return rows.at(-1);
          },
        } });
        assert.equal(selections, 2);
        assert.deepEqual(loadSubagentExtensionsConfig().extensions,
          ["custom.ts", "builtin:llama.cpp", ...(marker === "○" ? ["builtin:codemode"] : [])]);
      }
    });
  });

  it("keeps manual built-in IDs literal, including ones added by a newer Pi", async () => {
    await withIsolatedAgentEnv(async () => {
      const { api, registeredCommands } = createMockExtensionApi();
      subagentsModule.default(api);
      const command = registeredCommands.find(({ name }) => name === "config:subagent-extensions");
      let edited = false;
      await command.handler("", {
        hasUI: true,
        ui: {
          notify() {},
          select(_title: string, rows: string[]) {
            return rows.at(edited ? -1 : -2);
          },
          editor() {
            edited = true;
            return "builtin:future-tool\nbuiltin:codemode\nbuiltin:codemode\nnot-installed.ts";
          },
        },
      });
      assert.deepEqual(loadSubagentExtensionsConfig().extensions,
        ["builtin:future-tool", "builtin:codemode", "not-installed.ts"]);
      assert.deepEqual(testApi.getConfiguredSubagentExtensions(), ["builtin:future-tool", "builtin:codemode"]);
    });
  });

  it("skips configured extension paths that were uninstalled", async () => {
    await withIsolatedAgentEnv(async ({ globalDir }) => {
      const installedPath = join(globalDir, "extensions", "installed.ts");
      const missingPath = join(globalDir, "extensions", "removed.ts");
      mkdirSync(join(globalDir, "extensions"), { recursive: true });
      writeFileSync(installedPath, "export default () => {};\n");
      const configPath = join(globalDir, "extensions", "pi-interactive-subagents", "config.json");
      mkdirSync(join(globalDir, "extensions", "pi-interactive-subagents"), { recursive: true });
      writeFileSync(configPath, JSON.stringify({ subagentExtensions: [installedPath, missingPath] }));

      assert.deepEqual(testApi.getConfiguredSubagentExtensions(), [installedPath]);
    });
  });

  it("loads session-mode from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "lineage-mode-test-agent",
        [
          "name: lineage-mode-test-agent",
          "model: anthropic/test-lineage",
          "session-mode: lineage-only",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("lineage-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, "lineage-only");
    });
  });

  it("loads explicit interactive flag from frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-true-test-agent",
        [
          "name: interactive-true-test-agent",
          "model: anthropic/test-interactive-true",
          "interactive: true",
        ].join("\n"),
      );
      writeAgentFile(
        projectAgentsDir,
        "interactive-false-test-agent",
        [
          "name: interactive-false-test-agent",
          "model: anthropic/test-interactive-false",
          "interactive: false",
        ].join("\n"),
      );

      const loadedTrue = testApi.loadAgentDefaults("interactive-true-test-agent");
      assert.equal(loadedTrue?.interactive, true);

      const loadedFalse = testApi.loadAgentDefaults("interactive-false-test-agent");
      assert.equal(loadedFalse?.interactive, false);
    });
  });

  it("leaves interactive undefined when not set in frontmatter", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "interactive-unset-test-agent",
        [
          "name: interactive-unset-test-agent",
          "model: anthropic/test-interactive-unset",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("interactive-unset-test-agent");
      assert.equal(loaded?.interactive, undefined);
    });
  });

  it("resolveEffectiveInteractive defaults to the inverse of auto-exit", () => {
    // Autonomous agents (auto-exit: true) are NOT interactive — parent gets stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, { autoExit: true }),
      false,
    );
    // Agents without auto-exit ARE interactive — parent does not receive status transition pings.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, { autoExit: false }),
      true,
    );
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, {}),
      true,
    );
    // Bare spawns without an agent definition are autonomous: nobody configured
    // an interactive role, so the parent keeps supervision and squash recovery.
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "A", task: "T" }, null),
      false,
    );
  });

  it("resolveEffectiveInteractive honors explicit frontmatter over the auto-exit default", () => {
    // Autonomous agent that still wants to be treated as interactive.
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T" },
        { autoExit: true, interactive: true },
      ),
      true,
    );
    // Non-auto-exit agent that opts back into stall pings.
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T" },
        { interactive: false },
      ),
      false,
    );
  });

  it("resolveEffectiveInteractive honors the explicit tool parameter over all else", () => {
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T", interactive: false },
        { autoExit: false, interactive: true },
      ),
      false,
    );
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T", interactive: true },
        { autoExit: true, interactive: false },
      ),
      true,
    );
    // The explicit parameter also wins when no agent definition exists at all.
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T", interactive: true },
        null,
      ),
      true,
    );
    assert.equal(
      testApi.resolveEffectiveInteractive(
        { name: "A", task: "T", interactive: false },
        { autoExit: false },
      ),
      false,
    );
  });

  it("bundled scout/worker/reviewer agents resolve as non-interactive; planner resolves as interactive", () => {
    for (const name of ["scout", "worker", "reviewer"]) {
      const defs = testApi.loadAgentDefaults(name);
      assert.ok(defs, `expected bundled agent ${name} to be discoverable`);
      assert.equal(
        testApi.resolveEffectiveInteractive({ name, task: "" }, defs),
        false,
        `${name} should resolve as non-interactive (autonomous)`,
      );
    }

    const planner = testApi.loadAgentDefaults("planner");
    assert.ok(planner, "expected bundled planner to be discoverable");
    assert.equal(
      testApi.resolveEffectiveInteractive({ name: "planner", task: "" }, planner),
      true,
      "planner should resolve as interactive (no auto-exit)",
    );
  });

  it("ignores fork as an unsupported session-mode value", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "invalid-mode-test-agent",
        [
          "name: invalid-mode-test-agent",
          "model: anthropic/test-invalid",
          "session-mode: fork",
        ].join("\n"),
      );

      const loaded = testApi.loadAgentDefaults("invalid-mode-test-agent");
      assert.ok(loaded, "expected agent to load");
      assert.equal(loaded.sessionMode, undefined);
    });
  });

  it("resolves session mode from agent configuration", () => {
    assert.equal(testApi.resolveEffectiveSessionMode(null), "standalone");
    assert.equal(
      testApi.resolveEffectiveSessionMode({ sessionMode: "lineage-only" }),
      "lineage-only",
    );
  });

  it("resolves launch behavior for standalone and lineage-only modes", () => {
    assert.deepEqual(testApi.resolveLaunchBehavior(null), {
      sessionMode: "standalone",
      seededSessionMode: null,
    });
    assert.deepEqual(testApi.resolveLaunchBehavior({ sessionMode: "lineage-only" }), {
      sessionMode: "lineage-only",
      seededSessionMode: "lineage-only",
    });
  });

  it("buildSubagentToolAllowlist preserves requested tools and adds child control tools", () => {
    assert.equal(
      testApi.buildSubagentToolAllowlist("read,bash,web_search"),
      "read,bash,web_search,caller_ping,subagent_done",
    );
  });

  it("buildSubagentToolAllowlist returns null without an explicit tool restriction", () => {
    assert.equal(testApi.buildSubagentToolAllowlist(undefined), null);
    assert.equal(testApi.buildSubagentToolAllowlist(""), null);
  });

  it("buildChildExtensionArgs disables discovery and keeps explicit extensions", () => {
    const args = testApi.buildChildExtensionArgs(["/tmp/custom-extension.ts"]);

    assert.equal(args[0], "--no-extensions");
    assert.equal(args[1], "--extension");
    assert.match(args[2], /subagent-done\.ts/);
    assert.deepEqual(args.slice(3), ["--extension", "'/tmp/custom-extension.ts'"]);
  });

  it("buildPiPromptArgs inserts separator for launches with skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: "review,lint", taskArg: "@artifact.md" }),
      ["", "/skill:review", "/skill:lint", "@artifact.md"],
    );
  });

  it("buildPiPromptArgs omits separator for launches without skills", () => {
    assert.deepEqual(
      testApi.buildPiPromptArgs({ effectiveSkills: undefined, taskArg: "@artifact.md" }),
      ["@artifact.md"],
    );
  });

  it("lists visible agents from discovery", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "visible-discovery-test-agent",
        [
          "name: visible-discovery-test-agent",
          "description: Visible test agent",
          "model: anthropic/test-visible",
        ].join("\n"),
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.ok(agents.some((agent: any) => agent.name === "visible-discovery-test-agent"));
      assert.match(result.content[0].text, /visible-discovery-test-agent/);
    });
  });

  it("hides disable-model-invocation agents from listings but keeps direct loading", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir }) => {
      writeAgentFile(
        projectAgentsDir,
        "hidden-discovery-test-agent",
        [
          "name: hidden-discovery-test-agent",
          "description: Hidden test agent",
          "model: anthropic/test-hidden",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "hidden-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /hidden-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("hidden-discovery-test-agent");
      assert.ok(loaded, "expected hidden agent to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-hidden");
      assert.equal(loaded.body, "You are the hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });

  it("lets a hidden project agent shadow a visible global agent", async () => {
    await withIsolatedAgentEnv(async ({ projectAgentsDir, globalAgentsDir }) => {
      writeAgentFile(
        globalAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Global visible agent",
          "model: anthropic/test-global",
        ].join("\n"),
        "You are the global visible agent.",
      );
      writeAgentFile(
        projectAgentsDir,
        "shadowed-discovery-test-agent",
        [
          "name: shadowed-discovery-test-agent",
          "description: Project hidden agent",
          "model: anthropic/test-project",
          "disable-model-invocation: true",
        ].join("\n"),
        "You are the project hidden agent.",
      );

      const { api, registeredTools } = createMockExtensionApi();
      (subagentsModule as any).default(api);

      const tool = registeredTools.find((tool) => tool.name === "subagents_list");
      assert.ok(tool, "expected subagents_list to be registered");

      const result = await tool.execute();
      const agents = result.details?.agents ?? [];

      assert.equal(agents.some((agent: any) => agent.name === "shadowed-discovery-test-agent"), false);
      assert.doesNotMatch(result.content[0].text, /shadowed-discovery-test-agent/);

      const loaded = testApi.loadAgentDefaults("shadowed-discovery-test-agent");
      assert.ok(loaded, "expected project override to remain directly loadable");
      assert.equal(loaded.model, "anthropic/test-project");
      assert.equal(loaded.body, "You are the project hidden agent.");
      assert.equal(loaded.disableModelInvocation, true);
    });
  });
});
describe("subagent-done.ts", () => {
  describe("shouldMarkUserTookOver", () => {
    it("ignores the initial injected task before the first agent run", () => {
      assert.equal(shouldMarkUserTookOver(false), false);
    });

    it("treats later input as manual takeover", () => {
      assert.equal(shouldMarkUserTookOver(true), true);
    });
  });

  describe("shouldAutoExitOnAgentEnd", () => {
    it("auto-exits after normal completion when there was no takeover", () => {
      const messages = [{ role: "assistant", stopReason: "stop" }];
      assert.equal(shouldAutoExitOnAgentEnd(false, messages), true);
    });

    it("auto-exits after normal completion even when the user sent the prompt", () => {
      const messages = [{ role: "assistant", stopReason: "stop" }];
      assert.equal(shouldAutoExitOnAgentEnd(true, messages), true);
    });

    it("stays open after Escape aborts the run", () => {
      const messages = [{ role: "assistant", stopReason: "aborted" }];
      assert.equal(shouldAutoExitOnAgentEnd(false, messages), false);
    });
  });

  describe("agent_end handler", () => {
    /**
     * Build a mock ExtensionAPI that captures event handlers so we can drive
     * the agent_end handler directly and inspect its side effects.
     *
     * Bug being guarded against: previously, when PI_SUBAGENT_AUTO_EXIT=1, the
     * agent_end handler wrote { type: "done" } to the .exit sidecar and called
     * ctx.shutdown(). This short-circuited the subagent_done tool and broke
     * any caller relying on structured_output (e.g. workflow tool with a
     * structuredOutputSchema). The fix removes that short-circuit: the agent
     * must always call subagent_done itself to terminate.
     */
    function createHandlerCapturingMockApi() {
      const handlers: Record<string, Array<(event: any, ctx: any) => void>> = {};
      const registeredTools: Array<any> = [];
      const sentUserMessages: string[] = [];
      const ctxShutdowns: Array<unknown> = [];
      const ctx: any = {
        shutdown(reason?: unknown) {
          ctxShutdowns.push(reason);
        },
        ui: {
          setWidget() {},
          hasUI: false,
        },
        isIdle(): boolean {
          return true;
        },
        hasPendingMessages(): boolean {
          return false;
        },
      };
      return {
        handlers,
        registeredTools,
        sentUserMessages,
        ctxShutdowns,
        ctx,
        api: {
          on(event: string, handler: (event: any, ctx: any) => void) {
            (handlers[event] ??= []).push(handler);
          },
          registerTool(tool: any) {
            registeredTools.push(tool);
          },
          registerShortcut() {},
          sendUserMessage(message: string) {
            sentUserMessages.push(message);
          },
          sendMessage() {},
          events: {
            on(): () => void {
              return () => undefined;
            },
            emit(): void {},
          },
          getAllTools() {
            return [];
          },
        } as any,
      };
    }

    /**
     * Set up env, dynamically import subagent-done with a cache-busting query
     * string so each test gets a fresh module instance (module-level state like
     * `doneCalled`, `autoExit`, and `NUDGE_DELAY_MS` is reset).
     *
     * IMPORTANT: env must be set BEFORE the import. Module-level `const`s in
     * subagent-done.ts are evaluated at load time and won't see later changes.
     *
     * Returns the imported module and a `restore` function the caller must
     * invoke in a finally block to restore the original env.
     */
    async function loadSubagentDoneDefaultWithEnv(envOverrides: Record<string, string | undefined>) {
      const SUBAGENT_ENV_KEYS = [
        "PI_SUBAGENT_SESSION",
        "PI_SUBAGENT_AUTO_EXIT",
        "PI_SUBAGENT_NUDGE_DISABLE",
        "PI_SUBAGENT_NUDGE_DELAY_MS",
        "PI_SUBAGENT_ID",
        "PI_SUBAGENT_ACTIVITY_FILE",
        "PI_SUBAGENT_NAME",
        "PI_SUBAGENT_AGENT",
        "PI_DENY_TOOLS",
      ];
      const saved: Record<string, string | undefined> = {};
      for (const key of SUBAGENT_ENV_KEYS) {
        saved[key] = process.env[key];
        delete process.env[key];
      }
      for (const [key, value] of Object.entries(envOverrides)) {
        if (value !== undefined) process.env[key] = value;
      }

      // Cache-bust the dynamic import URL so each test gets a fresh module.
      const cacheBust = `?t=${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
      const url = new URL(
        `../pi-extension/subagents/subagent-done.ts${cacheBust}`,
        import.meta.url,
      ).href;
      const mod: any = await import(url);

      const restore = () => {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      };
      return { mod, restore };
    }

    function restoreAllEnv(saved: Record<string, string | undefined>) {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    it("does NOT write .exit file from agent_end even when PI_SUBAGENT_AUTO_EXIT=1 (bug regression)", async () => {
      await withTempDir(async (dir) => {
        const sessionFile = join(dir, "session.jsonl");
        writeFileSync(sessionFile, "");

        const { mod, restore } = await loadSubagentDoneDefaultWithEnv({
          PI_SUBAGENT_SESSION: sessionFile,
          PI_SUBAGENT_AUTO_EXIT: "1",
          PI_SUBAGENT_NUDGE_DISABLE: "1",
        });

        try {
          const mock = createHandlerCapturingMockApi();
          mod.default(mock.api);

          const sessionStart = mock.handlers.session_start?.[0];
          const agentEnd = mock.handlers.agent_end?.[0];
          assert.ok(sessionStart, "session_start handler should be registered");
          assert.ok(agentEnd, "agent_end handler should be registered");

          sessionStart({}, mock.ctx);
          agentEnd(
            { messages: [{ role: "assistant", stopReason: "stop" }] },
            mock.ctx,
          );

          // ── Core assertion: .exit must NOT exist after agent_end ──
          const exitFile = `${sessionFile}.exit`;
          assert.equal(
            existsSync(exitFile),
            false,
            `.exit file must not be written by agent_end handler (auto-exit removed). ` +
              `File would have been written by the pre-fix short-circuit.`,
          );

          // ── ctx.shutdown must NOT be called by agent_end ──
          assert.equal(
            mock.ctxShutdowns.length,
            0,
            `ctx.shutdown must not be called by agent_end handler. ` +
              `Pre-fix code called ctx.shutdown() after writing .exit.`,
          );
        } finally {
          restore();
        }
      });
    });

    it("schedules a nudge after agent_end (so agent remembers to call subagent_done)", async () => {
      await withTempDir(async (dir) => {
        const sessionFile = join(dir, "session.jsonl");
        writeFileSync(sessionFile, "");

        const { mod, restore } = await loadSubagentDoneDefaultWithEnv({
          PI_SUBAGENT_SESSION: sessionFile,
          // Shorten nudge delay so the test completes quickly.
          PI_SUBAGENT_NUDGE_DELAY_MS: "50",
        });

        try {
          const mock = createHandlerCapturingMockApi();
          mod.default(mock.api);

          const sessionStart = mock.handlers.session_start?.[0];
          const agentEnd = mock.handlers.agent_end?.[0];
          sessionStart({}, mock.ctx);
          agentEnd(
            { messages: [{ role: "assistant", stopReason: "stop" }] },
            mock.ctx,
          );

          // Wait past the nudge delay (NUDGE_DELAY_MS defaults to 5000ms,
          // Math.max(1000, ...) floor prevents going below 1s).
          await new Promise((resolve) => setTimeout(resolve, 6000));

          // Nudge must have been sent — agent needs the reminder to call
          // subagent_done itself, since we no longer auto-exit.
          assert.ok(
            mock.sentUserMessages.some((m) => m.includes("subagent_done")),
            `Expected a nudge mentioning subagent_done after agent_end. ` +
              `Got: ${JSON.stringify(mock.sentUserMessages)}`,
          );
        } finally {
          restore();
        }
      });
    });

    it("does not register caller_ping when PI_DENY_TOOLS denies it", async () => {
      const { mod, restore } = await loadSubagentDoneDefaultWithEnv({
        PI_DENY_TOOLS: "caller_ping",
        PI_SUBAGENT_NUDGE_DISABLE: "1",
      });

      try {
        const mock = createHandlerCapturingMockApi();
        mod.default(mock.api);
        const registeredNames = mock.registeredTools.map((tool) => tool.name);

        assert.equal(
          registeredNames.includes("caller_ping"),
          false,
          "a denied caller_ping must not be registered, otherwise the child exits " +
            "through a ping instead of reporting its result. " +
            `Registered tools: ${registeredNames.join(", ")}`,
        );
        assert.equal(
          registeredNames.includes("subagent_done"),
          true,
          "subagent_done is the completion channel and must never be denied",
        );
      } finally {
        restore();
      }
    });

    it("keeps caller_ping registered when PI_DENY_TOOLS does not deny it", async () => {
      const { mod, restore } = await loadSubagentDoneDefaultWithEnv({
        PI_SUBAGENT_NUDGE_DISABLE: "1",
      });

      try {
        const mock = createHandlerCapturingMockApi();
        mod.default(mock.api);

        assert.equal(
          mock.registeredTools.some((tool) => tool.name === "caller_ping"),
          true,
          "caller_ping stays available when the parent does not deny it",
        );
      } finally {
        restore();
      }
    });
  });
});
describe("commands", () => {
  it("registers subagent configuration commands", () => {
    const { api, registeredCommands } = createMockExtensionApi();

    (subagentsModule as any).default(api);

    assert.ok(
      registeredCommands.find((command) => command.name === "config:subagent"),
      "expected /config:subagent to be registered",
    );
    assert.ok(
      registeredCommands.find((command) => command.name === "subagent-config"),
      "expected /subagent-config to be registered",
    );
    assert.equal(
      registeredCommands.some((command) => command.name === "iterate"),
      false,
      "the removed /iterate command should not be registered",
    );
  });
});

describe("tool registration", () => {
  type ToolRegistrationTestApi = {
    /** Resolve child subagent lifecycle-tool restrictions. */
    resolveDenyTools(
      agentDefs: { denyTools?: string; spawning?: boolean } | null,
      allowSubagentSpawning?: boolean,
    ): Set<string>;
  };

  /** Return the narrow test API used by tool-registration assertions. */
  function getToolRegistrationTestApi(): ToolRegistrationTestApi {
    return (subagentsModule as unknown as { __test__: ToolRegistrationTestApi }).__test__;
  }

  it("defaults resumed subagents to auto-exit and non-interactive tracking", () => {
    const testApi = (subagentsModule as any).__test__;

    assert.deepEqual(testApi.resolveResumeLaunchBehavior({}), {
      autoExit: true,
      interactive: false,
    });
    assert.deepEqual(testApi.resolveResumeLaunchBehavior({ autoExit: false }), {
      autoExit: false,
      interactive: true,
    });
  });

  it("passes the resolved interactive mode without inferring it from auto-exit", () => {
    const testApi = subagentsModule.__test__;
    assert.equal(testApi.buildSubagentInteractiveEnvironment(false), "PI_SUBAGENT_INTERACTIVE=0");
    assert.equal(testApi.buildSubagentInteractiveEnvironment(true), "PI_SUBAGENT_INTERACTIVE=1");
    assert.equal(
      testApi.buildSubagentInteractiveEnvironment(
        testApi.resolveEffectiveInteractive(
          { name: "A", task: "T", interactive: true },
          { autoExit: true },
        ),
      ),
      "PI_SUBAGENT_INTERACTIVE=1",
    );
    assert.equal(
      testApi.buildSubagentInteractiveEnvironment(
        testApi.resolveResumeLaunchBehavior({ autoExit: true }).interactive,
      ),
      "PI_SUBAGENT_INTERACTIVE=0",
    );
  });

  it("uses the global switch to gate all subagent lifecycle tools", () => {
    const testApi = getToolRegistrationTestApi();
    const denied = testApi.resolveDenyTools(null, false);

    for (const tool of ["subagent", "subagent_interrupt", "subagents_list", "subagent_resume"]) {
      assert.equal(denied.has(tool), true, `${tool} should be denied when spawning is disabled`);
    }

    const allowed = testApi.resolveDenyTools(null, true);
    for (const tool of ["subagent", "subagent_interrupt", "subagents_list", "subagent_resume"]) {
      assert.equal(allowed.has(tool), false, `${tool} should be allowed when spawning is enabled`);
    }
  });

  it("merges launch-level denyTools with agent definition restrictions", () => {
    const testApi = getToolRegistrationTestApi();

    const denied = testApi.resolveLaunchDenyTools(null, true, "caller_ping");
    assert.equal(denied.has("caller_ping"), true, "launch-level caller_ping should be denied");

    const merged = testApi.resolveLaunchDenyTools({ denyTools: "subagent" }, true, "caller_ping");
    assert.equal(merged.has("subagent"), true, "agent definition restriction should survive");
    assert.equal(merged.has("caller_ping"), true, "launch-level restriction should be added");

    const untouched = testApi.resolveLaunchDenyTools(null, true, undefined);
    assert.equal(untouched.has("caller_ping"), false, "no launch-level deny keeps caller_ping");
  });

  it("hides lifecycle tools from a child session when spawning is disabled", () => {
    const previousDeniedTools = process.env.PI_DENY_TOOLS;
    process.env.PI_DENY_TOOLS = [
      "subagent",
      "subagent_interrupt",
      "subagents_list",
      "subagent_resume",
    ].join(",");

    try {
      const { api, registeredTools } = createMockExtensionApi();
      subagentsModule.default(api);

      for (const tool of ["subagent", "subagent_interrupt", "subagents_list", "subagent_resume"]) {
        assert.equal(
          registeredTools.some((registered) => registered.name === tool),
          false,
          `${tool} should not be registered in a restricted child session`,
        );
      }
    } finally {
      restoreEnvVar("PI_DENY_TOOLS", previousDeniedTools);
    }
  });

  it("keeps explicit deny-tools restrictions when global spawning is enabled", () => {
    const testApi = getToolRegistrationTestApi();
    const denied = testApi.resolveDenyTools({ denyTools: "subagent" }, true);

    assert.equal(denied.has("subagent"), true);
    assert.equal(denied.has("subagent_resume"), false);
  });

  it("renders partial subagent tool-call args without throwing", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const subagentTool = registeredTools.find((tool) => tool.name === "subagent");
    assert.ok(subagentTool, "expected subagent tool to be registered");

    const theme = {
      fg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
    const rendered = subagentTool.renderCall({}, theme);
    const output = rendered.render(80).join("\n");

    assert.match(output, /\(unnamed\)/);
  });

  it("registers subagent_resume with an autoExit override", () => {
    const { api, registeredTools } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const resumeTool = registeredTools.find((tool) => tool.name === "subagent_resume");
    assert.ok(resumeTool, "expected subagent_resume tool to be registered");

    const autoExitSchema = resumeTool.parameters.properties.autoExit;
    assert.equal(autoExitSchema.type, "boolean");
    assert.match(autoExitSchema.description, /Defaults to true/);
  });
});

describe("subagent activity snapshots", () => {
  function validActivity(overrides: Record<string, unknown> = {}) {
    return {
      version: 1,
      runningChildId: "child-1",
      createdAt: 1_000,
      updatedAt: 1_000,
      sequence: 1,
      latestEvent: "session_start",
      phase: "starting",
      agentActive: false,
      turnActive: false,
      providerActive: false,
      toolActive: false,
      ...overrides,
    };
  }

  it("writes and validates activity files by running child id", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-1");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.toolExecutionStart("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-1");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "active");
      assert.equal(read.activity.activeScope, "tool");
      assert.equal(read.activity.toolName, "bash");

      assert.deepEqual(readSubagentActivityFile(activityFile, "other-child"), {
        ok: false,
        reason: "wrong-id",
      });
    });
  });

  it("records waiting and final done states", () => {
    withTempDir((dir) => {
      let currentNow = 2_000;
      const activityFile = getSubagentActivityFile(dir, "child-2");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-2",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      currentNow = 3_000;
      recorder.agentEndWaiting();
      let read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "waiting");
      assert.equal(read.activity.waitingSince, 3_000);

      currentNow = 4_000;
      recorder.subagentDone();
      read = readSubagentActivityFile(activityFile, "child-2");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "done");
      assert.equal(read.activity.agentActive, false);
    });
  });

  it("rejects malformed activity fields used by classification and rendering", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "subagent-activity"), { recursive: true });
      const cases = [
        { activeSince: "bad" },
        { waitingSince: "bad" },
        { activeScope: "database" },
        { latestEvent: "unknown" },
        { runningChildId: 42 },
        { toolActive: "yes" },
        { toolName: "bad\nname" },
      ];

      for (const [index, overrides] of cases.entries()) {
        const activityFile = getSubagentActivityFile(dir, `child-${index}`);
        const activity = validActivity({ runningChildId: `child-${index}`, ...overrides });
        writeFileSync(activityFile, `${JSON.stringify(activity)}\n`);

        const read = readSubagentActivityFile(activityFile, `child-${index}`);
        assert.equal(read.ok, false);
        assert.equal((read as { ok: false; reason: string }).reason, "invalid");
      }
    });
  });

  it("does not let tool_result resurrect finished tool activity", () => {
    withTempDir((dir) => {
      let currentNow = 1_000;
      const activityFile = getSubagentActivityFile(dir, "child-3");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-3",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      recorder.agentStart();
      recorder.turnStart(1);
      currentNow = 2_000;
      recorder.toolExecutionStart("tool-1", "bash");
      currentNow = 3_000;
      recorder.toolExecutionEnd("tool-1", "bash");
      currentNow = 4_000;
      recorder.toolResult("tool-1", "bash");

      const read = readSubagentActivityFile(activityFile, "child-3");
      assert.ok(read.ok);
      assert.equal(read.activity.toolActive, false);
      assert.equal(read.activity.activeScope, "turn");
    });
  });

  it("does not mark reload shutdown as the final done snapshot", () => {
    withTempDir((dir) => {
      const activityFile = getSubagentActivityFile(dir, "child-4");
      const recorder = createSubagentActivityRecorder({
        runningChildId: "child-4",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.sessionShutdown("reload");

      const read = readSubagentActivityFile(activityFile, "child-4");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "starting");
      assert.equal(read.activity.latestEvent, "session_start");
    });
  });

  it("cancels pending throttled writes on reload shutdown", async () => {
    const dir = createTestDir();
    try {
      await new Promise<void>((resolve) => {
        let currentNow = 1_000;
        const activityFile = getSubagentActivityFile(dir, "child-5");
        const recorder = createSubagentActivityRecorder({
          runningChildId: "child-5",
          activityFile,
          now: () => currentNow,
        });

        recorder.sessionStart();
        currentNow = 1_100;
        recorder.messageUpdate("delta");
        recorder.sessionShutdown("reload");

        setTimeout(() => {
          const read = readSubagentActivityFile(activityFile, "child-5");
          assert.ok(read.ok);
          assert.equal(read.activity.phase, "starting");
          assert.equal(read.activity.latestEvent, "session_start");
          resolve();
        }, 650);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("subagent interruption", () => {
  function makeRunning(overrides: Record<string, unknown> = {}) {
    return {
      id: "a1",
      name: "Worker",
      task: "",
      surface: "pane-1",
      startTime: 0,
      sessionFile: "worker.jsonl",
      interactive: false,
      statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
      ...overrides,
    };
  }

  it("registers subagent_interrupt in the main session extension", () => {
    const { api, registeredTools } = createMockExtensionApi();

    (subagentsModule as any).default(api);

    assert.equal(registeredTools.some((tool) => tool.name === "subagent_interrupt"), true);
  });

  it("resolves interrupt targets by exact id and reports name ambiguity", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning({ id: "a1", name: "Worker", surface: "a1", sessionFile: "a1.jsonl" }));
      runningMap.set("b2", makeRunning({ id: "b2", name: "Worker", surface: "b2", sessionFile: "b2.jsonl" }));
      runningMap.set("c3", makeRunning({ id: "c3", name: "Scout", surface: "c3", sessionFile: "c3.jsonl" }));

      const byId = testApi.resolveInterruptTarget({ id: "c3", name: "Worker" });
      assert.equal(byId.running.id, "c3");

      const ambiguous = testApi.resolveInterruptTarget({ name: "Worker" });
      assert.match(ambiguous.error, /Ambiguous subagent name/);
    } finally {
      runningMap.clear();
    }
  });

  it("returns an explicit error when Escape delivery fails", () => {
    const testApi = (subagentsModule as any).__test__;
    let aborted = false;
    const running = makeRunning({
      abortController: {
        abort() {
          aborted = true;
        },
      },
    });

    const result = testApi.requestSubagentInterrupt(running, () => {
      throw new Error("mux write failed");
    });

    assert.match(result.error, /Failed to send Escape/);
    assert.equal(aborted, false);
    assert.equal("interruptRequested" in running, false);
  });

  it("leaves status unchanged when Escape delivery fails in the tool path", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    runningMap.clear();

    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 5_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 5_000,
        activityLabel: "bash",
      },
      5_000,
    );

    try {
      runningMap.set("a1", makeRunning({ statusState: activeState }));

      const result = withMockedNow(20_000, () => testApi.handleSubagentInterrupt({ name: "Worker" }, () => {
        throw new Error("mux write failed");
      }));

      assert.match(result.content[0].text, /Failed to send Escape/);
      assert.equal(classifyStatus(runningMap.get("a1").statusState, 20_000).kind, "active");
    } finally {
      runningMap.clear();
    }
  });

  it("sends Escape without aborting or mutating running state", () => {
    const testApi = (subagentsModule as any).__test__;
    let aborted = false;
    let sentSurface = "";
    const running = makeRunning({
      abortController: {
        abort() {
          aborted = true;
        },
      },
    });

    const result = testApi.requestSubagentInterrupt(running, (surface: string) => {
      sentSurface = surface;
    });

    assert.deepEqual(result, { ok: true });
    assert.equal(sentSurface, "pane-1");
    assert.equal(aborted, false);
    assert.equal("interruptRequested" in running, false);
  });

  it("refreshes the latest activity snapshot before forcing local interrupt waiting", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    let sentSurface = "";
    runningMap.clear();

    withTempDir((dir) => {
      mkdirSync(join(dir, "subagent-activity"), { recursive: true });
      const activityFile = getSubagentActivityFile(dir, "a1");
      const activity = {
        version: 1,
        runningChildId: "a1",
        createdAt: 1_000,
        updatedAt: 19_000,
        sequence: 7,
        latestEvent: "tool_execution_start",
        phase: "active",
        agentActive: true,
        turnActive: true,
        providerActive: false,
        toolActive: true,
        activeScope: "tool",
        activeSince: 19_000,
        toolName: "bash",
      };
      writeFileSync(activityFile, `${JSON.stringify(activity)}\n`);

      try {
        runningMap.set("a1", makeRunning({
          activityFile,
          statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
        }));

        withMockedNow(20_000, () => testApi.handleSubagentInterrupt({ name: "Worker" }, (surface: string) => {
          sentSurface = surface;
        }));

        assert.equal(sentSurface, "pane-1");
        const state = runningMap.get("a1").statusState;
        const snapshot = classifyStatus(state, 20_000);
        assert.equal(snapshot.kind, "waiting");
        assert.equal(snapshot.activityLabel, "interrupted");
        assert.equal(state.lastActivityAtMs, 20_000);
        assert.equal(state.lastActivitySequence, 7);
        assert.equal(state.localOverrideSequence, 7);
      } finally {
        runningMap.clear();
      }
    });
  });

  it("acknowledges Pi-backed interrupt requests and forces local status waiting", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    let sentSurface = "";
    runningMap.clear();

    const activeState = observeStatus(
      createStatusState({ source: "pi", startTimeMs: 0 }),
      {
        snapshot: "present",
        updatedAt: 5_000,
        sequence: 1,
        phase: "active",
        active: true,
        activeScope: "tool",
        activeSince: 5_000,
        activityLabel: "bash",
      },
      5_000,
    );

    try {
      runningMap.set("a1", makeRunning({ statusState: activeState }));

      const result = withMockedNow(20_000, () => testApi.handleSubagentInterrupt({ name: "Worker" }, (surface: string) => {
        sentSurface = surface;
      }));

      assert.equal(sentSurface, "pane-1");
      assert.equal(result.content[0].text, 'Interrupt requested for subagent "Worker".');
      assert.deepEqual(result.details, { id: "a1", name: "Worker", status: "interrupt_requested" });
      const snapshot = classifyStatus(runningMap.get("a1").statusState, 20_000);
      assert.equal(snapshot.kind, "waiting");
      assert.equal(snapshot.activityLabel, "interrupted");
      assert.equal(runningMap.has("a1"), true);
    } finally {
      runningMap.clear();
    }
  });

  it("signals session completion when interrupting a turn", () => {
    type InterruptTestApi = {
      runningSubagents: Map<string, ReturnType<typeof makeRunning>>;
      /** Invoke the interrupt path with an injectable Escape sender. */
      handleSubagentInterrupt(
        params: { id?: string; name?: string },
        sendEscapeKey?: (surface: string) => void,
      ): { details: { status?: string } };
    };
    const testApi = (subagentsModule as unknown as { __test__: InterruptTestApi }).__test__;
    const runningMap = testApi.runningSubagents;
    runningMap.clear();

    withTempDir((dir) => {
      const sessionFile = join(dir, "worker.jsonl");
      writeFileSync(sessionFile, `${JSON.stringify(SESSION_HEADER)}\n`);

      try {
        runningMap.set("a1", makeRunning({ sessionFile }));

        const result = testApi.handleSubagentInterrupt(
          { name: "Worker" },
          () => {},
        );

        assert.equal(result.details.status, "interrupt_requested");
        assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")), { type: "done" });
        assert.equal(runningMap.has("a1"), true);
      } finally {
        runningMap.clear();
      }
    });
  });

  it("sends Escape again for repeated interrupt requests", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    const surfaces: string[] = [];
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning());

      testApi.handleSubagentInterrupt({ name: "Worker" }, (surface: string) => {
        surfaces.push(surface);
      });
      testApi.handleSubagentInterrupt({ name: "Worker" }, (surface: string) => {
        surfaces.push(surface);
      });

      assert.deepEqual(surfaces, ["pane-1", "pane-1"]);
      assert.equal(runningMap.has("a1"), true);
    } finally {
      runningMap.clear();
    }
  });

  it("rejects Claude-backed interrupt requests before delivery", () => {
    const testApi = (subagentsModule as any).__test__;
    const runningMap = testApi.runningSubagents as Map<string, any>;
    let delivered = false;
    runningMap.clear();

    try {
      runningMap.set("a1", makeRunning({ cli: "claude" }));

      const result = testApi.handleSubagentInterrupt({ name: "Worker" }, () => {
        delivered = true;
      });

      assert.equal(delivered, false);
      assert.match(result.content[0].text, /currently supported only for Pi-backed subagents/i);
      assert.deepEqual(result.details, {
        error: "claude interrupt unsupported",
        id: "a1",
        name: "Worker",
      });
    } finally {
      runningMap.clear();
    }
  });

  it("formats exit code 130 as an ordinary failure", () => {
    const testApi = (subagentsModule as any).__test__;
    const presentation = testApi.resolveResultPresentation(
      {
        exitCode: 130,
        elapsed: 61,
        summary: "Sub-agent exited with code 130",
        sessionFile: "/tmp/subagent.jsonl",
      },
      "Worker",
    );

    assert.match(presentation, /failed \(exit code 130\)/);
    assert.doesNotMatch(presentation, /interrupted/);
    assert.match(presentation, /Resume: pi --session/);
  });
});

describe("subagent status renderer", () => {
  function createTheme() {
    return {
      fg(_color: string, text: string) {
        return text;
      },
      bg(_color: string, text: string) {
        return text;
      },
      bold(text: string) {
        return text;
      },
    };
  }

  it("renders only capped lines plus overflow", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const visibleLines = [
      "Worker running 5m, active (bash 2m).",
      "Scout running 3m, waiting 1m.",
      "Reviewer running 2m, active (streaming 30s).",
      "Planner running 4m, waiting 2m.",
    ];
    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: {
          lines: visibleLines,
          overflow: 2,
        },
      },
      { expanded: true },
      createTheme(),
    );
    const output = rendered.render(80).join("\n");

    assert.match(output, /Subagent status/);
    for (const line of visibleLines) {
      assert.match(output, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.match(output, /\+2 more running\./);
  });

  it("stays within narrow widths", () => {
    const { api, registeredMessageRenderers } = createMockExtensionApi();
    (subagentsModule as any).default(api);

    const rendererEntry = registeredMessageRenderers.find((entry) => entry.name === "subagent_status");
    assert.ok(rendererEntry, "expected subagent_status renderer to be registered");

    const rendered = rendererEntry.renderer(
      {
        customType: "subagent_status",
        content: "Subagent status:\n• Worker running 5m, active (bash 2m).",
        details: { lines: ["Worker running 5m, active (bash 2m)."], overflow: 0 },
      },
      { expanded: true },
      createTheme(),
    );

    for (const width of [4, 5, 6]) {
      for (const line of rendered.render(width)) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });

  it("labels a long waiting subagent as blocked until activity resumes", () => {
    const testApi = (subagentsModule as any).__test__;
    const now = Date.now();
    let state = createStatusState({ source: "pi", startTimeMs: now - 120_000 });
    state = observeStatus(state, {
      snapshot: "present",
      updatedAt: now - 90_000,
      sequence: 1,
      phase: "waiting",
      waitingSince: now - 90_000,
    }, now - 90_000);
    state = markWaitingBlocked(state, now);

    const widgetLines = testApi.renderSubagentWidgetLines(
      [{ startTime: now - 120_000, name: "Worker", cli: "pi", statusState: state }],
      120,
    ).join("\n");
    assert.match(widgetLines, /waiting 1m · blocked/);

    const resumed = observeStatus(state, {
      snapshot: "present",
      updatedAt: now,
      sequence: 2,
      phase: "active",
      active: true,
      activeScope: "tool",
    }, now);
    const resumedLines = testApi.renderSubagentWidgetLines(
      [{ startTime: now - 120_000, name: "Worker", cli: "pi", statusState: resumed }],
      120,
    ).join("\n");
    assert.doesNotMatch(resumedLines, /blocked/);
    assert.match(resumedLines, /active/);
  });
});

describe("subagent startup delay", () => {
  it("defaults to 500ms when no env var is set", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.getShellReadyDelayMs, "function");

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    try {
      assert.equal(testApi.getShellReadyDelayMs(), 500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });

  it("uses PI_SUBAGENT_SHELL_READY_DELAY_MS when it is set", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.getShellReadyDelayMs, "function");

    const original = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
    process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "2500";
    try {
      assert.equal(testApi.getShellReadyDelayMs(), 2500);
    } finally {
      if (original == null) delete process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS;
      else process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = original;
    }
  });
});
/** Widget filter fixtures: one user-spawned agent, one workflow-launched agent. */
const VISIBLE_AGENT_ID = "visible-agent-id";
const VISIBLE_AGENT_NAME = "Scout: widget filter";
const HIDDEN_AGENT_ID = "hidden-agent-id";
const HIDDEN_AGENT_NAME = "workflow-agent";
const SUBAGENT_WIDGET_KEY = "subagent-status";

/** Minimal RunningSubagent fixture; id/name/hiddenFromWidget are what the filter reads. */
function createWidgetAgentFixture(overrides: Record<string, unknown>) {
  const startTime = Date.now();
  return {
    id: "agent-id",
    name: "agent",
    task: "",
    surface: "surface-1",
    startTime,
    sessionFile: "session-1.jsonl",
    statusState: createStatusState({ source: "pi", startTimeMs: startTime }),
    ...overrides,
  };
}

describe("subagents widget rendering", () => {
  it("keeps every rendered line within a very narrow width", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderSubagentWidgetLines, "function");

    const originalNow = Date.now;
    Date.now = () => 1_000_000;
    try {
      const lines = testApi.renderSubagentWidgetLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime: 1_000_000 - 13_000,
          sessionFile: "sess1",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 13_000 }),
        },
        {
          id: "a2",
          name: "B",
          task: "",
          surface: "s2",
          startTime: 1_000_000 - 21_000,
          sessionFile: "sess2",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 21_000 }),
        },
        {
          id: "a3",
          name: "C",
          task: "",
          surface: "s3",
          startTime: 1_000_000 - 27_000,
          sessionFile: "sess3",
          statusState: createStatusState({ source: "pi", startTimeMs: 1_000_000 - 27_000 }),
        },
      ], 16);

      assert.deepEqual(
        lines.map((line: string) => visibleWidth(line)),
        [16, 16, 16, 16, 16],
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it("truncates the right-hand status instead of overflowing when it alone is too wide", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.borderLine, "function");

    const line = testApi.borderLine(" A ", " 999 msgs (999.9KB) ", 16);
    assert.equal(visibleWidth(line), 16);
  });

  it("handles ultra-narrow widths without exceeding the width contract", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.renderSubagentWidgetLines, "function");

    const widths = [0, 1, 2];
    for (const width of widths) {
      const startTime = Date.now() - 5_000;
      const lines = testApi.renderSubagentWidgetLines([
        {
          id: "a1",
          name: "A",
          task: "",
          surface: "s1",
          startTime,
          sessionFile: "sess1",
          statusState: createStatusState({ source: "pi", startTimeMs: startTime }),
        },
      ], width);

      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `expected line width <= ${width}, got ${visibleWidth(line)} for ${JSON.stringify(line)}`,
        );
      }
    }
  });

  it("excludes agents hidden from the widget while keeping them running", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.ok(testApi, "expected subagents test helpers to be exported");
    assert.equal(typeof testApi.widgetSubagents, "function");

    const visible = createWidgetAgentFixture({ id: VISIBLE_AGENT_ID, name: VISIBLE_AGENT_NAME });
    const hidden = createWidgetAgentFixture({
      id: HIDDEN_AGENT_ID,
      name: HIDDEN_AGENT_NAME,
      hiddenFromWidget: true,
    });

    testApi.runningSubagents.set(visible.id, visible);
    testApi.runningSubagents.set(hidden.id, hidden);
    try {
      assert.deepEqual(
        testApi.widgetSubagents().map((agent: { id: string }) => agent.id),
        [VISIBLE_AGENT_ID],
        "workflow-launched agents must stay out of the Subagents widget",
      );

      testApi.runningSubagents.delete(visible.id);
      assert.deepEqual(
        testApi.widgetSubagents(),
        [],
        "a workflow-only run leaves nothing for the Subagents widget to render",
      );
      assert.ok(
        testApi.runningSubagents.has(hidden.id),
        "hiding is display-only; the agent must stay watched and interruptible",
      );
    } finally {
      testApi.runningSubagents.delete(visible.id);
      testApi.runningSubagents.delete(hidden.id);
    }
  });

  it("hides the whole panel when every running agent is hidden", () => {
    const testApi = (subagentsModule as any).__test__;
    assert.equal(typeof testApi.updateWidget, "function");

    const calls: Array<{ key: string; value: unknown }> = [];
    testApi.setLatestCtxForTest({
      hasUI: true,
      ui: {
        setWidget(key: string, value: unknown) {
          calls.push({ key, value });
        },
      },
    });

    const hidden = createWidgetAgentFixture({
      id: HIDDEN_AGENT_ID,
      name: HIDDEN_AGENT_NAME,
      hiddenFromWidget: true,
    });
    const visible = createWidgetAgentFixture({ id: VISIBLE_AGENT_ID, name: VISIBLE_AGENT_NAME });

    try {
      testApi.runningSubagents.set(hidden.id, hidden);
      testApi.updateWidget();
      assert.deepEqual(
        calls,
        [{ key: SUBAGENT_WIDGET_KEY, value: undefined }],
        "a workflow-only run must remove the Subagents widget above the editor",
      );

      calls.length = 0;
      testApi.runningSubagents.set(visible.id, visible);
      testApi.updateWidget();
      assert.equal(calls.length, 1, "a normal subagent still renders the widget");
      assert.equal(calls[0].key, SUBAGENT_WIDGET_KEY);
      assert.equal(typeof calls[0].value, "function", "the widget stays a lazy renderer");
    } finally {
      testApi.runningSubagents.delete(hidden.id);
      testApi.runningSubagents.delete(visible.id);
      testApi.setLatestCtxForTest(null);
    }
  });
});

describe("in-process sessions sharing this module", () => {
  // Pi caches an extension's module per cwd, so an SDK session another extension starts
  // in-process (no UI) runs this factory again over the same module state.
  function session(hasUI: boolean) {
    const handlers: Record<string, Array<(event: unknown, ctx: unknown) => void>> = {};
    const widgets: unknown[] = [];
    let disposed = false;
    const guard = () => {
      if (disposed) throw new Error("This extension ctx is stale after session replacement or reload.");
    };
    const ctx = {
      get hasUI() { guard(); return hasUI; },
      get ui() { guard(); return { setWidget: (_key: string, value: unknown) => widgets.push(value) }; },
    };
    const { api } = createMockExtensionApi();
    api.on = (event: string, handler: (event: unknown, ctx: unknown) => void) => { (handlers[event] ??= []).push(handler); };
    subagentsModule.default(api);
    const emit = (event: string) => { for (const handler of handlers[event] ?? []) handler({}, ctx); };
    return { widgets, emit, dispose: () => { disposed = true; } };
  }

  it("keeps the UI session's ctx and running agents when a headless session ends", () => {
    const testApi = (subagentsModule as any).__test__;
    const agent = createWidgetAgentFixture({ id: VISIBLE_AGENT_ID, name: VISIBLE_AGENT_NAME });
    const main = session(true);
    const child = session(false);
    try {
      main.emit("session_start");
      testApi.runningSubagents.set(agent.id, agent);
      child.emit("session_start");
      child.emit("session_shutdown");
      child.dispose();

      assert.ok(testApi.runningSubagents.has(agent.id), "the main session's agent must stay watched");
      testApi.updateWidget();
      assert.equal(main.widgets.length, 1, "the widget still renders through the main session's ctx");
    } finally {
      main.emit("session_shutdown");
      testApi.runningSubagents.delete(agent.id);
    }
  });

  it("leaves a newer UI session's state alone when the session it replaced shuts down", () => {
    const testApi = (subagentsModule as any).__test__;
    const agent = createWidgetAgentFixture({ id: VISIBLE_AGENT_ID, name: VISIBLE_AGENT_NAME });
    const old = session(true);
    const next = session(true);
    try {
      old.emit("session_start");
      next.emit("session_start");
      testApi.runningSubagents.set(agent.id, agent);
      old.emit("session_shutdown");
      old.dispose();

      assert.ok(testApi.runningSubagents.has(agent.id), "the newer session's agent must stay watched");
      testApi.updateWidget();
      assert.equal(next.widgets.length, 1, "the widget renders through the newer session's ctx");
    } finally {
      next.emit("session_shutdown");
      testApi.runningSubagents.delete(agent.id);
    }
  });
});

describe("cmux.ts", () => {
  describe("shellEscape", () => {
    it("wraps in single quotes", () => {
      assert.equal(shellEscape("hello"), "'hello'");
    });

    it("escapes single quotes", () => {
      assert.equal(shellEscape("it's"), "'it'\\''s'");
    });

    it("handles empty string", () => {
      assert.equal(shellEscape(""), "''");
    });

    it("handles special characters", () => {
      const input = 'echo "hello $world" && rm -rf /';
      const escaped = shellEscape(input);
      assert.ok(escaped.startsWith("'"));
      assert.ok(escaped.endsWith("'"));
      // Inside single quotes, everything is literal
      assert.ok(escaped.includes("$world"));
    });
  });

  describe("parseCmuxFocusedSnapshot", () => {
    it("parses focused surface and pane refs", () => {
      assert.deepEqual(
        parseCmuxFocusedSnapshot({ focused: { surface_ref: "surface:3", pane_ref: "pane:2" } }),
        { surfaceRef: "surface:3", paneRef: "pane:2" },
      );
    });

    it("does not fall back to caller refs", () => {
      assert.equal(
        parseCmuxFocusedSnapshot({ caller: { surface_ref: "surface:1", pane_ref: "pane:1" } }),
        null,
      );
    });

    it("returns null for malformed values", () => {
      assert.equal(parseCmuxFocusedSnapshot(null), null);
      assert.equal(parseCmuxFocusedSnapshot({ focused: {} }), null);
    });
  });

  describe("parseCmuxJson", () => {
    it("returns null for malformed JSON text", () => {
      assert.equal(parseCmuxJson("not json"), null);
    });

    it("parses valid JSON text", () => {
      assert.deepEqual(parseCmuxJson('{"ok":true}'), { ok: true });
    });
  });

  describe("parseCmuxFocusedSnapshotFromJson", () => {
    it("returns null for malformed JSON text", () => {
      assert.equal(parseCmuxFocusedSnapshotFromJson("not json"), null);
    });

    it("returns null when focused is absent or not an object", () => {
      assert.equal(
        parseCmuxFocusedSnapshotFromJson('{"focused":null,"caller":{"surface_ref":"surface:1","pane_ref":"pane:1"}}'),
        null,
      );
      assert.equal(
        parseCmuxFocusedSnapshotFromJson('{"caller":{"surface_ref":"surface:1","pane_ref":"pane:1"}}'),
        null,
      );
    });

    it("parses focused refs without falling back to caller refs", () => {
      assert.deepEqual(
        parseCmuxFocusedSnapshotFromJson(
          '{"caller":{"surface_ref":"surface:1","pane_ref":"pane:1"},"focused":{"surface_ref":"surface:2","pane_ref":"pane:3"}}',
        ),
        { surfaceRef: "surface:2", paneRef: "pane:3" },
      );
    });
  });

  describe("parseCmuxPaneRefForSurface", () => {
    it("parses top-level pane refs for a surface", () => {
      assert.equal(
        parseCmuxPaneRefForSurface({ surface_ref: "surface:7", pane_ref: "pane:4" }, "surface:7"),
        "pane:4",
      );
    });

    it("parses caller pane refs for identify --surface output", () => {
      assert.equal(
        parseCmuxPaneRefForSurface(
          { caller: { surface_ref: "surface:7", pane_ref: "pane:4" } },
          "surface:7",
        ),
        "pane:4",
      );
    });

    it("returns null when the surface does not match", () => {
      assert.equal(
        parseCmuxPaneRefForSurface({ surface_ref: "surface:8", pane_ref: "pane:4" }, "surface:7"),
        null,
      );
    });
  });

  describe("parseCmuxPaneRefForSurfaceFromJson", () => {
    it("returns null for malformed JSON text", () => {
      assert.equal(parseCmuxPaneRefForSurfaceFromJson("not json", "surface:7"), null);
    });

    it("parses caller refs from cmux identify --surface JSON text", () => {
      assert.equal(
        parseCmuxPaneRefForSurfaceFromJson(
          '{"caller":{"surface_ref":"surface:7","pane_ref":"pane:4"}}',
          "surface:7",
        ),
        "pane:4",
      );
    });
  });

  describe("zellij placement", () => {
    const pane = (overrides: any) => ({
      id: 1,
      is_plugin: false,
      is_floating: false,
      is_selectable: true,
      exited: false,
      pane_rows: 20,
      pane_columns: 80,
      tab_id: 1,
      ...overrides,
    });

    it("matches Zellij direction and minimum split rules", () => {
      assert.equal(predictZellijSplitDirection(pane({ pane_rows: 5, pane_columns: 11 })), "right");
      assert.equal(predictZellijSplitDirection(pane({ pane_rows: 11, pane_columns: 5 })), "down");
      assert.equal(predictZellijSplitDirection(pane({ pane_rows: 5, pane_columns: 10 })), null);
      assert.equal(predictZellijSplitDirection(pane({ pane_rows: 4, pane_columns: 80 })), null);

      assert.equal(canSplitZellijPane(pane({ pane_rows: 5, pane_columns: 11 })), true);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 11, pane_columns: 5 })), true);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 5, pane_columns: 10 })), false);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 4, pane_columns: 80 })), false);

      assert.equal(canSplitZellijPane(pane({ pane_rows: 30, pane_columns: 100 }), 80, 20), false);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 45, pane_columns: 100 }), 80, 20), true);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 30, pane_columns: 170 }), 80, 20), true);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 31, pane_columns: 47 }), 50, 10), false);
      assert.equal(canSplitZellijPane(pane({ pane_rows: 31, pane_columns: 77 }), 50, 10), true);
    });

    it("uses tab-scoped split only when all Zellij split candidates are safe", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 40, pane_columns: 120 }),
          pane({ id: 11, tab_id: 1, pane_rows: 120, pane_columns: 100 }),
          pane({ id: 12, tab_id: 2, pane_rows: 60, pane_columns: 200 }),
        ],
        10,
      );

      assert.deepEqual(plan, {
        mode: "split",
        anchorPaneId: 11,
        targetPaneId: 11,
        tabId: 1,
        splitDirection: "down",
      });
    });

    it("stacks when any Zellij split candidate would fall below Pi's configured minimum", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 100, pane_columns: 47 }),
          pane({ id: 11, tab_id: 1, pane_rows: 31, pane_columns: 77 }),
        ],
        10,
        50,
        10,
      );

      assert.deepEqual(plan, {
        mode: "stack",
        anchorPaneId: 11,
        targetPaneId: 11,
        tabId: 1,
      });
    });

    it("stacks when Zellij would split a pane below Pi's usable minimum", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 20, pane_columns: 20 }),
          pane({ id: 11, tab_id: 1, pane_rows: 18, pane_columns: 60 }),
          pane({ id: 12, tab_id: 1, pane_rows: 10, pane_columns: 70 }),
        ],
        10,
      );

      assert.deepEqual(plan, {
        mode: "stack",
        anchorPaneId: 11,
        targetPaneId: 11,
        tabId: 1,
      });
    });

    it("never chooses the parent pane as the stack target", () => {
      const plan = selectZellijStackPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 60, pane_columns: 200 }),
          pane({ id: 11, tab_id: 1, pane_rows: 10, pane_columns: 20 }),
          pane({ id: 12, tab_id: 1, pane_rows: 8, pane_columns: 30 }),
        ],
        10,
      );

      assert.deepEqual(plan, {
        mode: "stack",
        anchorPaneId: 12,
        targetPaneId: 12,
        tabId: 1,
      });
    });

    it("does not stack when the only usable pane is the parent", () => {
      const plan = selectZellijStackPlacement(
        [pane({ id: 10, tab_id: 1, pane_rows: 60, pane_columns: 200 })],
        10,
      );

      assert.equal(plan, null);
    });

    it("stacks on the largest usable non-parent pane when none can split", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 5, pane_columns: 10 }),
          pane({ id: 11, tab_id: 1, pane_rows: 6, pane_columns: 8 }),
          pane({ id: 12, tab_id: 2, pane_rows: 60, pane_columns: 200 }),
        ],
        10,
      );

      assert.deepEqual(plan, {
        mode: "stack",
        anchorPaneId: 11,
        targetPaneId: 11,
        tabId: 1,
      });
    });

    it("ignores floating, plugin, exited, unselectable, and other-tab panes", () => {
      const plan = selectZellijPlacement(
        [
          pane({ id: 10, tab_id: 1, pane_rows: 5, pane_columns: 10 }),
          pane({ id: 11, tab_id: 1, pane_rows: 60, pane_columns: 200, is_floating: true }),
          pane({ id: 12, tab_id: 1, pane_rows: 60, pane_columns: 200, is_plugin: true }),
          pane({ id: 13, tab_id: 1, pane_rows: 60, pane_columns: 200, exited: true }),
          pane({ id: 14, tab_id: 1, pane_rows: 60, pane_columns: 200, is_selectable: false }),
          pane({ id: 15, tab_id: 2, pane_rows: 60, pane_columns: 200 }),
        ],
        10,
      );

      assert.equal(plan, null);
    });

    it("returns null when the parent pane cannot be found", () => {
      assert.equal(selectZellijPlacement([pane({ id: 10 })], 99), null);
    });
  });

  describe("isCmuxAvailable", () => {
    it("returns boolean based on CMUX_SOCKET_PATH", () => {
      // Can't easily mock env in node:test, just verify it returns a boolean
      const result = isCmuxAvailable();
      assert.equal(typeof result, "boolean");
    });
  });

  describe("isWezTermAvailable", () => {
    it("returns boolean based on WEZTERM_UNIX_SOCKET", () => {
      const result = isWezTermAvailable();
      assert.equal(typeof result, "boolean");
    });
  });
});


describe("terminal rename ownership", () => {
  it("launch and resume environment replaces inherited ownership with the new surface", () => {
    const inherited = { version: 1, backend: "cmux", surface: "parent", ownedTarget: { target: "tab", id: "parent" } };
    for (const surface of ["child-launch", "child-resume", "child-'quoted"]) {
      const assignment = subagentsModule.__test__.buildTerminalRenameEnvironment(surface, "cmux");
      const script = `${assignment} ${shellEscape(process.execPath)} -e ${shellEscape(`process.stdout.write(process.env.${TERMINAL_RENAME_CONTEXT_ENV})`)}`;
      const output = execFileSync("sh", ["-c", script], {
        encoding: "utf8", env: { ...process.env, [TERMINAL_RENAME_CONTEXT_ENV]: JSON.stringify(inherited) },
      });
      const context = readSurfaceRenameContext({ [TERMINAL_RENAME_CONTEXT_ENV]: output });
      assert.equal(context?.surface, surface);
      assert.deepEqual(context?.ownedTarget, { target: "tab", id: surface });
    }
  });

  it("shared or headless surfaces never grant a workspace or shared tab", () => {
    for (const backend of ["tmux", "wezterm", "otty", "orca", null] as const) {
      const assignment = subagentsModule.__test__.buildTerminalRenameEnvironment("child", backend);
      assert.ok(assignment.includes('"ownedTarget":null'));
      assert.ok(!assignment.includes('"target":"workspace"'));
    }
  });
});

describe("subagent notice source", () => {
  /** 收集 notify 输出的最小 UI 上下文。 */
  function createNoticeContext(mode: string | undefined, theme?: { fg(color: string, text: string): string }) {
    const notified: Array<{ message: string; level: string | undefined }> = [];
    const ctx = {
      mode,
      ui: {
        notify(message: string, type?: string) {
          notified.push({ message, level: type });
        },
        theme,
      },
    };
    return { ctx, notified };
  }

  it("prefixes every notice with the subagents tag", () => {
    const { ctx, notified } = createNoticeContext(undefined);
    subagentsModule.__test__.notify(ctx as any, "hello", "info");
    assert.deepEqual(notified, [{ message: "[subagents] hello", level: "info" }]);
  });

  it("keeps the notice level so warning and error keep Pi's own prefix", () => {
    const { ctx, notified } = createNoticeContext(undefined);
    subagentsModule.__test__.notify(ctx as any, "careful", "warning");
    subagentsModule.__test__.notify(ctx as any, "boom", "error");
    assert.deepEqual(notified, [
      { message: "[subagents] careful", level: "warning" },
      { message: "[subagents] boom", level: "error" },
    ]);
  });

  it("colors only the tag and only in tui mode, never the message body", () => {
    const theme = { fg: (color: string, text: string) => `<${color}>${text}</>` };
    const tui = createNoticeContext("tui", theme);
    subagentsModule.__test__.notify(tui.ctx as any, "colored", "info");
    assert.deepEqual(tui.notified, [{ message: "<toolTitle>[subagents]</> colored", level: "info" }]);

    const nonTui = createNoticeContext("rpc", theme);
    subagentsModule.__test__.notify(nonTui.ctx as any, "plain", "info");
    assert.deepEqual(nonTui.notified, [{ message: "[subagents] plain", level: "info" }]);
  });
});
