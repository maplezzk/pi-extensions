import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SESSION_SQUASH_FORCE_TYPE } from "../src/session-tail-compaction-utils.ts";

const restricted = ["session_log", "session_squash"];
const original = ["read", "bash", "caller_ping", "subagent_done", ...restricted];

test("强制压缩跨进程保留门禁，成功后只恢复原活动工具", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-force-resume-"));
  const config = join(dir, "extensions", "pi-session-tools");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.json"), JSON.stringify({ forceSquashContextThreshold: 0.85 }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const { default: register } = await import("../src/session-tail-compaction.ts");
  const session = SessionManager.create(dir, dir);
  const anchor = session.appendMessage({ role: "user", content: "task", timestamp: 1 });
  session.appendMessage({
    role: "assistant", content: [{ type: "text", text: "finished" }], timestamp: 2,
    api: "test", model: "test", provider: "test", stopReason: "stop",
    usage: { input: 850, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 851,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });

  // 真实 session 文件和分支；只模拟 Pi 重放工具增量后的活动列表。
  function boot(manager: SessionManager, initial: string[], available = [...original, "inactive"]) {
    const errors: string[] = [];
    let configure: (args: string) => Promise<void>;
    let active = [...initial];
    const handlers = new Map<string, (event: object, ctx: unknown) => unknown>();
    const tools = new Map<string, { name: string; execute: (...args: unknown[]) => Promise<{ isError: boolean }> }>();
    const ctx = {
      hasUI: true, sessionManager: manager, model: { contextWindow: 1000 },
      getContextUsage: () => ({ tokens: 851 }), abort() {},
      ui: { notify(text: string, level: string) { if (level === "error") errors.push(text); } },
    };
    register({
      on: (name, handler) => handlers.set(name, handler),
      registerCommand(name, command) {
        if (name === "config:session-tools") configure = args => command.handler(args, ctx);
      },
      registerTool: tool => tools.set(tool.name, tool),
      getActiveTools: () => [...active],
      setActiveTools: names => { active = names.filter(name => available.includes(name)); },
      appendEntry: (type, data) => manager.appendCustomEntry(type, data),
      sendMessage: msg => manager.appendCustomMessageEntry(msg.customType, msg.content, msg.display, msg.details),
      events: { emit() {} },
    } as ExtensionAPI);
    return {
      errors,
      configure: (args: string) => configure(args),
      active: () => active,
      emit: (name: string, event = {}) => handlers.get(name)?.(event, ctx),
      squash: (from = 0) => tools.get("session_squash")!.execute("id",
        { from, summary: "finished", continuation: "next-user" }, undefined, undefined, ctx),
    };
  }

  const first = boot(session, original);
  await first.emit("turn_end");
  assert.deepEqual(first.active(), restricted);
  await first.emit("agent_settled");
  await first.emit("session_shutdown");
  const path = session.getSessionFile()!;
  // 模拟在 Pi 尚未将限制写成 system 增量时重启，仍需重新收窄。
  const early = boot(SessionManager.open(path), original);
  await early.emit("session_start");
  assert.deepEqual(early.active(), restricted);
  const reopened = SessionManager.open(path);
  assert.ok(reopened.getBranch().some(e => e.type === "custom_message" && e.customType === SESSION_SQUASH_FORCE_TYPE));
  const resumed = boot(reopened, restricted);
  await resumed.emit("session_start");
  assert.deepEqual(resumed.active(), restricted);
  const blocked = await resumed.emit("tool_call", { toolName: "subagent_done" });
  assert.ok(blocked && typeof blocked === "object" && "block" in blocked && blocked.block === true);
  await resumed.emit("agent_settled");
  assert.equal(reopened.getBranch().at(-1)?.type, "custom_message");
  await resumed.emit("turn_end");
  assert.equal((await resumed.squash()).isError, false);
  await resumed.emit("agent_settled");
  assert.deepEqual(resumed.active(), original);
  assert.equal(await resumed.emit("tool_call", { toolName: "subagent_done" }), undefined);
  assert.deepEqual(resumed.errors, []);
  const completed = boot(SessionManager.open(path), original);
  await completed.emit("session_start");
  assert.deepEqual(completed.active(), original);

  // 回到尚未完成压缩的旧分支。新进程不再注册 caller_ping，不能用其他工具代替它。
  const forceEntry = reopened.getEntries().find(e => e.type === "custom_message" && e.customType === SESSION_SQUASH_FORCE_TYPE)!;
  reopened.branch(forceEntry.id);
  const limited = boot(reopened, restricted, original.filter(name => name !== "caller_ping"));
  await limited.emit("session_tree");
  assert.equal((await limited.squash()).isError, false);
  await limited.emit("agent_settled");
  assert.deepEqual(limited.active(), original.filter(name => name !== "caller_ping"));
  assert.match(limited.errors.join(" "), /caller_ping/);

  await t.test("旧版 Pi 从受限分支切回普通分支也能恢复", async () => {
    reopened.branch(forceEntry.id);
    const navigating = boot(reopened, original);
    await navigating.emit("session_tree");
    assert.deepEqual(navigating.active(), restricted);
    reopened.branch(anchor);
    await navigating.emit("session_tree");
    assert.deepEqual(navigating.active(), original);
  });

  await t.test("压缩保留强制记录，next-user 未写入工具增量就退出", async () => {
    reopened.branch(forceEntry.id);
    reopened.appendMessage({ role: "user", content: "continued", timestamp: 3 });
    reopened.appendMessage({ role: "user", content: "follow up", timestamp: 4 });
    const working = boot(reopened, restricted);
    await working.emit("session_start");
    assert.equal((await working.squash(1)).isError, false);
    await working.emit("agent_settled");
    const restored = boot(SessionManager.open(path), restricted);
    await restored.emit("session_start");
    assert.deepEqual(restored.active(), original);
    assert.equal(await restored.emit("tool_call", { toolName: "bash" }), undefined);
  });

  await t.test("显式关闭后重启，不覆盖更新的工具选择或采纳损坏记录", async () => {
    reopened.branch(forceEntry.id);
    const working = boot(reopened, restricted);
    await working.emit("session_start");
    await working.configure("force off");
    assert.deepEqual(working.active(), original);
    const restored = boot(SessionManager.open(path), restricted);
    await restored.emit("session_start");
    assert.deepEqual(restored.active(), original);
    const partial = boot(SessionManager.open(path), ["session_log"], original.slice(0, -1));
    await partial.emit("session_start");
    assert.deepEqual(partial.active(), original.slice(0, -1));
    assert.match(partial.errors.join(" "), /session_squash/);

    // Pi 1.x 的 system 增量尚未收录在本包兼容的 0.85 类型中。
    reopened.appendMessage({ role: "system", content: "", timestamp: 5,
      toolsRemoved: [{ name: "bash" }] } as unknown as Parameters<SessionManager["appendMessage"]>[0]);
    const newer = boot(SessionManager.open(path), restricted);
    await newer.emit("session_start");
    assert.deepEqual(newer.active(), restricted);
    reopened.appendCustomEntry("session-squash-force-tools", {
      released: true, tokens: 851, threshold: 850, previousActiveTools: ["bash", 1],
    });
    const broken = boot(SessionManager.open(path), restricted);
    await broken.emit("session_start");
    assert.deepEqual(broken.active(), restricted);

    reopened.branch(forceEntry.id);
    const disabled = boot(reopened, restricted);
    await disabled.emit("session_start");
    assert.deepEqual(disabled.active(), original);
    assert.equal(await disabled.emit("tool_call", { toolName: "bash" }), undefined);
  });
});
