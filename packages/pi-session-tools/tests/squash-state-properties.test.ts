import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isTailCompaction, SESSION_SQUASH_TYPE } from "../src/session-tail-compaction-utils.ts";

const controls = ["session_log", "session_squash"];
const optional = ["read", "bash", "caller_ping", "subagent_done"];

test("强制压缩状态机：工具子集 × 重启 × 接续方式 × 持久化结果", async t => {
  const dir = mkdtempSync(join(tmpdir(), "squash-laws-"));
  const config = join(dir, "extensions", "pi-session-tools");
  const old = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.json"), JSON.stringify({ forceSquashContextThreshold: 0.85 }));
  process.env.PI_CODING_AGENT_DIR = dir;
  const { default: register } = await import("../src/session-tail-compaction.ts");

  // 只模拟宿主的消息投递/写入；校验、门禁、投影、通知走扩展本身。
  function session(id: string, active: string[], persist = true, tokens = 850) {
    const branch = [
      { type: "message", id: "u", message: { role: "user", content: "task", timestamp: 1 } },
      { type: "message", id: "a", message: { role: "assistant", content: [], timestamp: 2 } },
    ] as SessionEntry[];
    const emitted: string[] = [];
    const triggers: boolean[] = [];
    const ctx = {
      sessionManager: {
        getSessionId: () => id, getBranch: () => branch, getLeafId: () => branch.at(-1)?.id,
        buildContextEntries: () => branch, branch: () => branch.splice(1),
      },
      model: { contextWindow: 1000 }, getContextUsage: () => ({ tokens }),
      ui: { notify() {} }, abort() {},
    };
    function boot() {
      const hooks = new Map<string, (event: object, ctx: unknown) => unknown>();
      let squash: {
        parameters: { required: string[] };
        execute: (...args: unknown[]) => Promise<{ terminate?: boolean; isError: boolean }>;
      };
      const host = {
        registerCommand() {},
        registerTool(tool) { if (tool.name === "session_squash") squash = tool as unknown as typeof squash; },
        on: (name, handler) => hooks.set(name, handler),
        getActiveTools: () => [...active], setActiveTools: names => { active = names; },
        appendEntry: (customType, data) => branch.push({ type: "custom", id: "c" + branch.length, customType, data } as SessionEntry),
        sendMessage(message, options) {
          triggers.push(options.triggerTurn);
          if (persist) branch.push({ ...message, type: "custom_message", id: "snapshot" } as SessionEntry);
        },
        events: { emit: name => emitted.push(name) },
      } satisfies Pick<ExtensionAPI, "registerTool" | "registerCommand" | "getActiveTools" | "setActiveTools" | "appendEntry" | "sendMessage"> & {
        on: (name: string, handler: (event: object, ctx: unknown) => unknown) => void;
        events: { emit: (name: string) => void };
      };
      register(host as unknown as ExtensionAPI);
      return {
        emit: async (name: string, event = {}) => await hooks.get(name)!(event, ctx) as {
          block?: boolean; messages: Array<{ role: string; summary?: string }>;
        },
        squash: (continuation: string) => squash.execute(id,
          { from: 0, summary: id, continuation }, undefined, undefined, ctx),
        schema: squash.parameters,
      };
    }
    return { boot, emitted, triggers, branch, active: () => active };
  }

  await t.test("压缩标签不能代替有效元数据，两个上下文钩子都应忽略损坏的快照", async () => {
    const valid = { startEntryId: "u", sourceLeafId: "a", fromUserInputIndex: 0, summary: "ok", tokensBefore: 1 };
    for (const details of [undefined, null, ...Object.keys(valid).map(key => ({ ...valid, [key]: false }))]) {
      const host = session("broken", controls);
      const agent = host.boot();
      const entry = { id: "invalid", type: "custom_message", customType: SESSION_SQUASH_TYPE,
        content: "ok", display: true, details } as SessionEntry;
      host.branch.push(entry);
      assert.equal(isTailCompaction(entry), false);
      for (const hook of ["context", "context_with_system"]) {
        assert.equal(await agent.emit(hook, { messages: [] }), undefined);
      }
    }
  });

  await t.test("所有组合均须先压缩，恢复原集合且不重答已完成任务", async () => {
    for (let mask = 0; mask < 16; mask++) for (const restart of [false, true]) {
      const original = [...controls, ...optional.filter((_, i) => mask & (1 << i))];
      for (const continuation of ["auto", "next-user"]) for (const persisted of [true, false]) {
        const id = [mask, restart, continuation, persisted].join("-");
        const host = session(id, original, persisted);
        let agent = host.boot();
        await agent.emit("turn_end");
        if (restart) {
          agent = host.boot();
          await agent.emit("session_start");
        }
        assert.deepEqual(host.active(), controls, id);
        for (const toolName of [...controls, ...optional]) {
          assert.equal(!!(await agent.emit("tool_call", { toolName }))?.block, !controls.includes(toolName), id);
        }
        assert.ok(agent.schema.required.includes("continuation"));
        assert.equal((await agent.squash(continuation)).terminate, true);
        await agent.emit("agent_settled");
        assert.deepEqual(host.active(), original, id);
        assert.deepEqual(host.triggers, [continuation === "auto"], id);
        assert.deepEqual(host.emitted, persisted && continuation === "next-user"
          ? ["pi-session-tools:squash-completed"] : [], id);
        if (!persisted) continue;
        const systems = original.map((name, i) => ({ role: "system", timestamp: i, toolsAdded: [{ name }] }));
        for (const hook of ["context", "context_with_system"]) {
          const { messages } = await agent.emit(hook, { messages: systems });
          assert.deepEqual(messages.slice(0, systems.length), systems, id);
          assert.equal(messages.at(-1).role, "compactionSummary", id);
          assert.ok(messages.at(-1).summary.endsWith(id), id);
        }
      }
    }
  });

  await t.test("精确命中 85% 时立即强制；低于阈值不限制，未压缩不能靠停止退出", async () => {
    for (const n of [0, 1, 848, 849, 850, 851, 999, 1000]) {
      const host = session(String(n), optional.concat(controls), true, n);
      const agent = host.boot();
      await agent.emit("turn_end");
      assert.deepEqual(host.active(), n >= 850 ? controls : optional.concat(controls));
      await agent.emit("agent_settled");
      await agent.emit("agent_settled");
      assert.deepEqual(host.triggers, n >= 850 ? [true, true] : []);
    }
  });

  await t.test("不同扩展实例的待提交摘要互不占用或串写", async () => {
    for (const count of [2, 3, 8]) {
      const agents = Array.from({ length: count }, (_, i) => {
        const id = "session:" + i;
        return { id, agent: session(id, controls).boot() };
      });
      for (const { agent } of agents) assert.equal((await agent.squash("next-user")).isError, false);
      for (const { id, agent } of agents.reverse()) {
        await agent.emit("agent_settled");
        const { messages } = await agent.emit("context");
        assert.ok(messages.at(-1).summary.endsWith(id));
      }
    }
  });
});
