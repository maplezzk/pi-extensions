import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deepStrictEqual } from "node:assert";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

// 传入基线包目录。输入构造、扩展加载和输出校验不计时，两个版本使用同一份分支。
type Run = (branch: SessionEntry[]) => Promise<unknown>;
async function load(root: string): Promise<{ index: (branch: SessionEntry[]) => unknown; log: Run }> {
  const source = (name: string): string => pathToFileURL(resolve(root, "src", name + ".ts")).href;
  const { listSquashCandidates } = await import(source("session-tail-compaction-utils"));
  const { default: register } = await import(source("session-tail-compaction"));
  let log: Run;
  register({
    registerCommand() {}, on() {},
    registerTool(tool) {
      if (tool.name !== "session_log") return;
      log = branch => tool.execute("bench", {} as Parameters<typeof tool.execute>[1], undefined, undefined, {
        sessionManager: { getBranch: () => branch, getSessionId: () => "bench", getLeafId: () => "leaf" },
      } as Parameters<typeof tool.execute>[4]);
    },
  } satisfies Pick<ExtensionAPI, "registerCommand" | "registerTool" | "on">);
  return { index: (branch: SessionEntry[]) => listSquashCandidates(branch, "[image]"), log };
}

const baseline = await load(process.argv[2]);
const current = await load(fileURLToPath(new URL("../", import.meta.url)));
const median = (values: number[]): number => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
for (const size of [2_000, 10_000, 50_000]) {
  const branch = Array.from({ length: size }, (_, i) => ({
    type: "message", id: String(i),
    message: { role: i % 10 === 0 ? "user" : "assistant", content: "message " + i },
  })) as SessionEntry[];
  for (const step of ["index", "log"] as const) {
    deepStrictEqual(await current[step](branch), await baseline[step](branch));
    const samples = { before: [] as number[], after: [] as number[] };
    for (let run = -2; run < 7; run++) {
      const order = (["before", "after"] as const).slice();
      if (run % 2) order.reverse();
      for (const key of order) {
        const target = key === "before" ? baseline : current;
        const start = performance.now();
        await target[step](branch);
        if (run >= 0) samples[key].push(performance.now() - start);
      }
    }
    const before = median(samples.before), after = median(samples.after);
    console.log(step, size, before.toFixed(4), after.toFixed(4), (before / after).toFixed(1) + "x");
  }
}
