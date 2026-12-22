import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  didAgentStopNormally, ensureHandoffTimeline, formatContextPercentage, formatThreshold, listSquashCandidates,
  parseSquashThresholds, validateTailStart,
} from "../src/session-tail-compaction-utils.ts";

// 逐个生成有界字母表内的所有历史（包括空分支），用字母串直接重放反例。
function* histories(alphabet: string, depth: number): Generator<string> {
  yield "";
  if (depth > 0) for (const prefix of histories(alphabet, depth - 1)) {
    for (const symbol of alphabet) yield prefix + symbol;
  }
}

test("任意分支：锚点顺序、完成条件、复用及向前重压缩与后缀定义一致", () => {
  for (const trace of histories("UAMSP", 7)) {
    const entries = Array.from(trace, (symbol, i) => {
      const id = String(i);
      if (symbol === "M") return { id, type: "custom", customType: "metadata", data: {} };
      if (symbol === "S") return { id, type: "custom_message", customType: "session-squash", content: "summary", display: true };
      const role = symbol === "U" ? "user" : symbol === "P" ? "system" : "assistant";
      return { id, type: "message", message: { role, content: id, timestamp: i } };
    }) as SessionEntry[];
    const actual = listSquashCandidates(entries, "");
    const positions = [...trace.matchAll(/U/g)].map(match => match.index!);
    assert.equal(actual.length, positions.length, trace);
    for (const [index, i] of positions.entries()) {
      const complete = /[UASP]/.test(trace.slice(i + 1));
      assert.deepEqual(actual[index], { index, entryId: String(i), content: String(i), complete }, trace);
      assert.equal(validateTailStart(actual, index).ok, complete, trace);
    }
    assert.equal(validateTailStart(actual, positions.length).ok, false);
  }
});

test("停止判定只取最后一个 assistant；错误、中断、工具调用都不是正常停止", () => {
  const reasons: Record<string, string> = { S: "stop", E: "error", A: "aborted", T: "toolUse" };
  for (const trace of histories("SEATU", 5)) {
    const messages = Array.from(trace, c => c === "U" ? { role: "user" } :
      { role: "assistant", stopReason: reasons[c] });
    assert.equal(didAgentStopNormally(messages), /SU*$/.test(trace), trace);
  }
});

test("交接格式可重复应用，正文保真，自动时间线有界且不记录工具调用", () => {
  for (const count of [0, 1, 8, 39, 40, 41, 100]) {
    const entries = Array.from({ length: count }, (_, i) => ({
      type: "message", message: { role: "assistant", content: [
        { type: "toolCall", name: "hidden-tool" }, { type: "text", text: "x".repeat(i + 180) },
      ] },
    })) as SessionEntry[];
    for (const title of ["", "# Handoff: task\n"]) {
      for (const timeline of ["", "## Timeline of user and agent work\n- User: kept\n"]) {
        const body = timeline + "resume work";
        const result = ensureHandoffTimeline(title + body, entries, "");
        assert.equal(ensureHandoffTimeline(result, entries, ""), result);
        assert.ok(result.endsWith(body));
        assert.doesNotMatch(result, /hidden-tool/);
        assert.ok(result.split("\n").filter(line => line.startsWith("- ")).length <= 40);
      }
    }
  }
});

test("写回配置不应移动提醒阈值，包括千位边界与小数", () => {
  for (let n = 1; n <= 10000; n++) {
    const values = [{ kind: "tokens" as const, value: n }, { kind: "percent" as const, value: n / 100 }];
    assert.deepEqual(parseSquashThresholds([n, (n / 100) + "%"]), values);
    const label = formatContextPercentage(n, 10000);
    assert.match(label, /^\d+(?:\.\d)?%$/);
    assert.ok(Math.abs(Number.parseFloat(label) - n / 100) < 0.050001);
    assert.deepEqual(parseSquashThresholds(values.map(formatThreshold)), values);
  }
});

test("阈值必须有完整合法的单位，且不能舍入为零", () => {
  for (const n of [1, 15, 100, 999]) {
    for (const suffix of ["foo", "%%", "k%", " k", "k2"]) {
      assert.deepEqual(parseSquashThresholds([n + suffix]), [], n + suffix);
    }
  }
  assert.deepEqual(parseSquashThresholds([0.5, "0.01", "0.0005k"]), []);
  assert.deepEqual(parseSquashThresholds([2 ** 53, "9007199254740992", "1e20", "1e15k"]), []);
  assert.deepEqual(parseSquashThresholds([Number.MAX_SAFE_INTEGER]),
    [{ kind: "tokens", value: Number.MAX_SAFE_INTEGER }]);
  assert.deepEqual(parseSquashThresholds(["1.001k"]), [{ kind: "tokens", value: 1001 }]);
});
