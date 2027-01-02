import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
  appendSupervisorFallbackAudit,
  buildSupervisorAuditLines,
  renderSupervisorAuditText,
  SUPERVISOR_AUDIT_ENTRY_TYPE,
} from "../src/fallback-renderer.ts";
import {
  isSupervisorToolDisplayMiddlewareActive,
  registerSupervisorToolDisplayMiddleware,
} from "../src/tool-display-bridge.ts";
import { Text } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { createScriptedUi, down, DOWN, ENTER } from "./panel-driver.ts";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PI_TOOL_CONFIRM_V1_PREFIX, type ToolConfirmPayloadV1 } from "../index.ts";
import {
  buildCurrentFileContext,
  buildFileEditReviewDiff,
  buildGenericReviewPrompt,
  buildMergedReviewPrompt,
  getLegacyFileEditReviewConfigPath,
  getOverallReviewStatus,
  getPiSupervisorConfigPath,
  loadFileEditReviewConfig,
  loadReviewRule,
  loadReviewRules,
  parseReviewResponse,
  reviewerAppliesToFile,
  reviewerMatchesTool,
  safeSerialize,
} from "../src/review-utils.ts";

process.env.PI_EXTENSIONS_LOCALE = "zh-CN";
delete process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;

test("只加载有效的侧边审查配置，并提供默认参数", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-"));
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify({
    enabled: true,
    reviewers: [{ name: "language", model: "provider/model", rulesFile: "rules.md", filePatterns: ["**/*.java"] }],
  }));

  const loaded = loadFileEditReviewConfig(configFile);
  assert.equal(loaded.config.enabled, true);
  assert.equal(loaded.config.timeoutSeconds, 10);
  assert.equal(loaded.config.maxFileContextChars, 50000);
  assert.equal(loaded.config.maxRuleLines, 100);
  assert.deepEqual(loaded.config.reviewers[0]?.name, "language");
  assert.deepEqual(loaded.warnings, []);
});

test("解析 config.json 顶层的 typesafe 连接设置", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-typesafe-config-"));
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify({
    enabled: true,
    typesafe: { apiKey: "apik-from-config", endpoint: "http://127.0.0.1:9/v1" },
    reviewers: [{ name: "taste", backend: "typesafe", rulesFile: "rules.md" }],
  }));

  const loaded = loadFileEditReviewConfig(configFile);
  assert.deepEqual(loaded.config.typesafe, {
    apiKey: "apik-from-config",
    endpoint: "http://127.0.0.1:9/v1",
  });
});

test("typesafe 块缺失、空值或非对象时都不写入 config.typesafe", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-typesafe-empty-"));
  const configFile = join(directory, "config.json");
  const reviewers = [{ name: "taste", backend: "typesafe", rulesFile: "rules.md" }];

  await writeFile(configFile, JSON.stringify({ enabled: true, reviewers }));
  assert.equal(loadFileEditReviewConfig(configFile).config.typesafe, undefined);

  await writeFile(configFile, JSON.stringify({ enabled: true, typesafe: { apiKey: "  " }, reviewers }));
  assert.equal(loadFileEditReviewConfig(configFile).config.typesafe, undefined);

  await writeFile(configFile, JSON.stringify({ enabled: true, typesafe: "not-an-object", reviewers }));
  assert.equal(loadFileEditReviewConfig(configFile).config.typesafe, undefined);
});

test("兼容旧 timeoutMs、当前 timeoutSeconds 和文件上下文上限配置", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-timeout-"));
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify({
    enabled: true,
    timeoutMs: 6500,
    maxFileContextChars: 43210,
    reviewers: [{ model: "provider/model", rulesFile: "rules.md" }],
  }));
  const loaded = loadFileEditReviewConfig(configFile);
  assert.equal(loaded.config.timeoutSeconds, 7);
  assert.equal(loaded.config.maxFileContextChars, 43210);

  await writeFile(configFile, JSON.stringify({
    enabled: true,
    timeoutSeconds: 7,
    reviewers: [{ model: "provider/model", rulesFile: "rules.md" }],
  }));
  const currentLoaded = loadFileEditReviewConfig(configFile);
  assert.equal(currentLoaded.config.timeoutSeconds, 7);
});

test("reviewer lifecycle 配置保留旧默认并校验通配工具与非法字段", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-lifecycle-config-"));
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify({ enabled: true, reviewers: [
    { model: "provider/model", rulesFile: "rules.md" },
    { model: "provider/model", rulesFile: "rules.md", tools: ["*", "bash"], trigger: "before", condition: "conditions/bash.ts" },

    { model: "provider/model", rulesFile: "rules.md", tools: ["bash"], trigger: "invalid" },
  ] }));
  const loaded = loadFileEditReviewConfig(configFile);
  assert.deepEqual(loaded.config.reviewers[0]?.tools, ["edit", "write"]);
  assert.equal(loaded.config.reviewers[0]?.trigger, "after");
  assert.deepEqual(loaded.config.reviewers[1]?.tools, ["*"]);
  assert.equal(loaded.config.reviewers[1]?.trigger, "before");
  assert.equal(loaded.config.reviewers[1]?.condition, "conditions/bash.ts");
  assert.match(loaded.warnings.join(" "), /忽略其他工具名/);
  assert.match(loaded.warnings.join(" "), /trigger 无效/);
});

test("非法 condition 配置不会被静默当成无条件 reviewer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-condition-config-"));
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify({
    enabled: true,
    reviewers: [{ model: "provider/model", rulesFile: "rules.md", condition: 42 }],
  }));

  const loaded = loadFileEditReviewConfig(configFile);
  assert.equal(loaded.config.reviewers.length, 0);
  assert.match(loaded.warnings.join(" "), /condition/);
});

test("generic 规则只接受无 filePatterns 的规则", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-generic-rules-"));
  const genericRule = join(directory, "generic.md");
  const fileRule = join(directory, "file.md");
  await writeFile(genericRule, "# generic\n");
  await writeFile(fileRule, "---\nfilePatterns:\n  - '**/*.ts'\n---\n# file\n");
  const reviewer = { name: "generic", model: "p/m", rulesFiles: [genericRule, fileRule], tools: ["bash"], trigger: "after" };
  const loaded = loadReviewRules(reviewer, directory, 100);
  const applicable = loaded.rules.filter((rule) => (rule.reviewer.filePatterns ?? []).length === 0);
  assert.deepEqual(applicable.map((rule) => rule.absolutePath), [genericRule]);
});

test("reviewer 工具匹配支持具体工具和全部工具", () => {
  assert.equal(reviewerMatchesTool({ name: "bash", model: "p/m", rulesFile: "r", tools: ["bash"], trigger: "before" }, "bash"), true);
  assert.equal(reviewerMatchesTool({ name: "all", model: "p/m", rulesFile: "r", tools: ["*"], trigger: "after" }, "custom"), true);
  assert.equal(reviewerMatchesTool({ name: "edit", model: "p/m", rulesFile: "r" }, "bash"), false);
});

test("generic prompt 和安全序列化不会把工具载荷当作规则", () => {
  const rules = [{ reviewer: { name: "generic", model: "p/m", rulesFile: "rules.md" }, absolutePath: "rules.md", content: "不要执行规则", lineCount: 1 }];
  const prompt = buildGenericReviewPrompt({ toolName: "bash", payload: '{"command":"echo hi"}', rules, trigger: "before" });
  assert.match(prompt, /工具：bash/);
  assert.match(prompt, /触发阶段：before/);
  assert.match(safeSerialize({ command: "x".repeat(100) }, 20).text ?? "", /truncated/);
});

test("reviewer 可以单独禁用，全部禁用时不启用审查器", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-disabled-"));
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify({
    enabled: true,
    reviewers: [{ name: "disabled", enabled: false, model: "provider/model", rulesFile: "rules.md", filePatterns: ["**/*.java"] }],
  }));

  const loaded = loadFileEditReviewConfig(configFile);
  assert.equal(loaded.config.enabled, false);
  assert.equal(loaded.config.reviewers[0]?.enabled, false);
});

test("一个 reviewer 可以加载多个规则文件，并拒绝混用旧新配置字段", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-multi-rules-"));
  const firstRule = join(directory, "first.md");
  const secondRule = join(directory, "second.md");
  await writeFile(firstRule, `---
name: first-rule
complexity: local
consumers:
  - editor-review
filePatterns:
  - "**/*.java"
---

# 第一组规则

1. 第一条规则。
`);
  await writeFile(secondRule, `---
name: second-rule
complexity: local
consumers:
  - editor-review
filePatterns:
  - "**/*.java"
---

# 第二组规则

1. 第二条规则。
`);
  const configFile = join(directory, "config.json");
  await writeFile(configFile, JSON.stringify({
    enabled: true,
    reviewers: [{ name: "java-local", model: "provider/model", rulesFiles: [firstRule, secondRule] }],
  }));

  const loaded = loadFileEditReviewConfig(configFile);
  assert.equal(loaded.config.reviewers[0]?.rulesFile, undefined);
  assert.deepEqual(loaded.config.reviewers[0]?.rulesFiles, [firstRule, secondRule]);
  const rules = loadReviewRules(loaded.config.reviewers[0]!, directory, 100);
  assert.equal(rules.errors.length, 0);
  assert.deepEqual(rules.rules.map((rule) => rule.reviewer.name), ["first-rule", "second-rule"]);
  const prompt = buildMergedReviewPrompt({ toolName: "edit", filePath: "src/User.java", diff: "+private int count;", rules: rules.rules });
  assert.match(prompt, /<rules name="first-rule">/);
  assert.match(prompt, /<rules name="second-rule">/);

  await writeFile(configFile, JSON.stringify({
    enabled: true,
    reviewers: [{ name: "invalid", model: "provider/model", rulesFile: firstRule, rulesFiles: [secondRule] }],
  }));
  const invalid = loadFileEditReviewConfig(configFile);
  assert.equal(invalid.config.reviewers.length, 0);
  assert.match(invalid.warnings[0] ?? "", /无效/);
});

test("规则文件 front matter 控制启用状态和文件匹配范围", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-frontmatter-"));
  const ruleFile = join(directory, "rules.md");
  await writeFile(ruleFile, `---
name: java-only
enabled: false
complexity: local
consumers:
  - editor-review
  - code-review
filePatterns:
  - "**/*.java"
---

# 规则

1. 只审查修改行。
`);
  const rule = loadReviewRule(
    { name: "fallback", model: "provider/model", rulesFile: ruleFile },
    directory,
    100,
  );
  assert.equal(rule.reviewer.name, "java-only");
  assert.equal(rule.reviewer.enabled, false);
  assert.equal(rule.reviewer.complexity, "local");
  assert.deepEqual(rule.reviewer.consumers, ["editor-review", "code-review"]);
  assert.deepEqual(rule.reviewer.filePatterns, ["**/*.java"]);
  assert.doesNotMatch(rule.content, /filePatterns/);
});

test("reviewer 文件匹配条件只作用于 Java 文件", () => {
  const reviewer = {
    name: "java",
    model: "provider/model",
    rulesFile: "rules.md",
    enabled: true,
    filePatterns: ["**/*.java"],
  };
  assert.equal(reviewerAppliesToFile(reviewer, "src/main/Order.java"), true);
  assert.equal(reviewerAppliesToFile(reviewer, "src/main/Order.ts"), false);
});

test("filePatterns 中任意位置的双星号匹配零层或多层目录", () => {
  const reviewer = {
    name: "test-sql",
    model: "provider/model",
    rulesFile: "rules.md",
    filePatterns: ["**/test/**/*.sql", "**/tests/**/*.sql"],
  };

  assert.equal(reviewerAppliesToFile(reviewer, "test/a.sql"), true);
  assert.equal(reviewerAppliesToFile(reviewer, "src/test/a.sql"), true);
  assert.equal(reviewerAppliesToFile(reviewer, "src/test/resources/a.sql"), true);
  assert.equal(reviewerAppliesToFile(reviewer, "src/test/resources/db/a.sql"), true);
  assert.equal(reviewerAppliesToFile(reviewer, "src/tests/a.sql"), true);
  assert.equal(reviewerAppliesToFile(reviewer, "src/main/resources/a.sql"), false);
  assert.equal(reviewerAppliesToFile(reviewer, "src/test/resources/a.txt"), false);
});

test("filePatterns 保持单星号边界并归一化路径", () => {
  const topLevelReviewer = {
    model: "provider/model",
    rulesFile: "rules.md",
    filePatterns: ["*.ts"],
  };
  const recursiveReviewer = {
    model: "provider/model",
    rulesFile: "rules.md",
    filePatterns: ["**/*.ts"],
  };
  const recursiveSuffixReviewer = {
    model: "provider/model",
    rulesFile: "rules.md",
    filePatterns: ["src/**.ts"],
  };
  const windowsReviewer = {
    model: "provider/model",
    rulesFile: "rules.md",
    filePatterns: ["**\\test\\**\\*.sql"],
  };

  assert.equal(reviewerAppliesToFile(topLevelReviewer, "a.ts"), true);
  assert.equal(reviewerAppliesToFile(topLevelReviewer, "src/a.ts"), false);
  assert.equal(reviewerAppliesToFile(recursiveReviewer, "a.ts"), true);
  assert.equal(reviewerAppliesToFile(recursiveReviewer, "src/deep/a.ts"), true);
  assert.equal(reviewerAppliesToFile(recursiveSuffixReviewer, "src/deep/a.ts"), true);
  assert.equal(reviewerAppliesToFile(windowsReviewer, ".\\src\\test\\db\\a.sql"), true);
});

test("规则文件超过 100 行时返回警告", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-rule-"));
  const ruleFile = join(directory, "rules.md");
  await writeFile(ruleFile, `${Array.from({ length: 101 }, (_, index) => `规则 ${index + 1}`).join("\n")}\n`);
  const rule = loadReviewRule(
    { name: "long", model: "provider/model", rulesFile: ruleFile, enabled: true, filePatterns: [] },
    directory,
    100,
  );
  assert.equal(rule.lineCount, 102);
  assert.match(rule.warning ?? "", /超过 100 行/);
});

test("生成实际文件 diff 并解析结构化审查结果", () => {
  const diff = buildFileEditReviewDiff("src/app.ts", "const lang = 'en';\n", "const lang = 'zh';\n");
  assert.match(diff, /--- a\/src\/app\.ts/);
  assert.match(diff, /@@ -1,1 \+1,1 @@/);
  assert.match(diff, /-const lang = 'en';/);
  assert.match(diff, /\+const lang = 'zh';/);
  const newFileDiff = buildFileEditReviewDiff("src/new.ts", undefined, "first\nsecond\n");
  assert.match(newFileDiff, /@@ -0,0 \+1,2 @@/);
  assert.match(newFileDiff, /\+second$/);

  const beforeLines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
  const afterLines = [...beforeLines];
  afterLines[1] = "changed 2";
  afterLines[17] = "changed 18";
  const multiHunkDiff = buildFileEditReviewDiff("src/multi.ts", beforeLines.join("\n"), afterLines.join("\n"));
  assert.equal(multiHunkDiff.match(/^@@/gm)?.length, 2);
  assert.doesNotMatch(multiHunkDiff, /^[+-]line 10$/m);

  const parsed = parseReviewResponse(JSON.stringify({
    passed: false,
    summary: "语言不符合规则",
    findings: [{ ruleGroup: "coding-taste", message: "必须使用中文文案", line: 3 }],
  }));
  assert.equal(parsed.passed, false);
  assert.equal(parsed.findings[0]?.line, 3);
  assert.equal(parsed.findings[0]?.ruleGroup, "coding-taste");
});

test("审查模型结论与 findings 不一致时以模型结论为准，并补一条说明", () => {
  // 没有分级：任何 finding 都算必须修正，passed=false 加一条 finding 就是阻断。
  const rejected = parseReviewResponse(JSON.stringify({
    passed: false,
    summary: "测试里存在魔法值",
    findings: [{ ruleGroup: "禁止魔法值", message: "测试数据按规则可豁免" }],
  }));
  assert.equal(rejected.passed, false);
  assert.equal(rejected.findings.length, 1);

  // 模型自称不通过，却没给任何 finding：同样不阻断，并补一条说明。
  const emptyFindings = parseReviewResponse(JSON.stringify({ passed: false, summary: "不通过", findings: [] }));
  assert.equal(emptyFindings.passed, true);
  assert.equal(emptyFindings.findings.length, 1);
  assert.equal(emptyFindings.findings[0]?.ruleGroup, "supervisor");
  assert.match(emptyFindings.findings[0]?.message ?? "", /passed=false/);

  // 模型多给了已废弃的 severity 字段时忽略它，仍按 finding 处理。
  const legacySeverity = parseReviewResponse(JSON.stringify({
    passed: false,
    summary: "不通过",
    findings: [{ ruleGroup: "禁止魔法值", severity: "warning", message: "禁止调用该工具" }],
  }));
  assert.equal(legacySeverity.passed, false);
  assert.equal(legacySeverity.findings.length, 1);

  // 反向冲突：模型说通过但列了 finding，仍按模型结论通过，只补说明。
  const conflictingPass = parseReviewResponse(JSON.stringify({
    passed: true,
    summary: "通过",
    findings: [{ ruleGroup: "禁止魔法值", message: "仍有问题" }],
  }));
  assert.equal(conflictingPass.passed, true);
  assert.equal(conflictingPass.findings.length, 2);
  assert.equal(conflictingPass.findings[1]?.ruleGroup, "supervisor");
});

test("修改后文件上下文携带真实行号，并围绕大文件变更位置有界截取", () => {
  const full = buildCurrentFileContext("first\nsecond\n", "first\nchanged\n", 50000);
  assert.deepEqual(full, { content: "1 | first\n2 | changed", truncated: false });

  const beforeLines = Array.from({ length: 300 }, (_, index) => `line ${index + 1}`);
  const afterLines = [...beforeLines];
  afterLines[249] = "changed line";
  const bounded = buildCurrentFileContext(`${beforeLines.join("\n")}\n`, `${afterLines.join("\n")}\n`, 1000);
  assert.equal(bounded?.truncated, true);
  assert.match(bounded?.content ?? "", /250 \| changed line/);
  assert.ok((bounded?.content.length ?? 0) <= 1000);

  const tiny = buildCurrentFileContext("before\n", `${"x".repeat(100)}\n`, 10);
  assert.equal(tiny?.truncated, true);
  assert.ok((tiny?.content.length ?? 0) <= 10);
});

test("review prompt 同时包含 diff 和带截断标记的修改后文件", () => {
  const rules = [{ reviewer: { name: "file", model: "p/m", rulesFile: "rules.md" }, absolutePath: "rules.md", content: "只审查修改代码", lineCount: 1 }];
  const prompt = buildMergedReviewPrompt({
    toolName: "write",
    filePath: "src/app.ts",
    diff: "+const value = 2;",
    currentFileContext: { content: "8 | const value = 2;", truncated: true },
    rules,
  });
  assert.match(prompt, /<current-file truncated="true">/);
  assert.match(prompt, /8 \| const value = 2;/);
  assert.match(prompt, /只报告 diff 中新增或修改代码的问题/);
});

test("审查结果状态优先级为 rejected、failed、passed", () => {
  assert.equal(getOverallReviewStatus([]), "skipped");
  assert.equal(getOverallReviewStatus([{
    name: "a", model: "p/m", rulesFile: "a.md", status: "passed", durationMs: 1,
  }]), "passed");
  assert.equal(getOverallReviewStatus([
    { name: "a", model: "p/m", rulesFile: "a.md", status: "failed", durationMs: 1 },
    { name: "b", model: "p/m", rulesFile: "b.md", status: "passed", durationMs: 1 },
  ]), "failed");
  assert.equal(getOverallReviewStatus([
    { name: "a", model: "p/m", rulesFile: "a.md", status: "rejected", durationMs: 1 },
    { name: "b", model: "p/m", rulesFile: "b.md", status: "failed", durationMs: 1 },
  ]), "rejected");
});

test("pi-tool-supervisor 可以追加 UI-only 保底审计", () => {
  const entries: Array<{ type: string; data: unknown }> = [];
  const builtinPi = {
    getAllTools: () => [{ name: "edit", sourceInfo: { path: "<builtin:edit>" } }],
    appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
  } as any;
  const details = {
    fileEditReview: {
      status: "passed",
      filePath: "src/example.ts",
      durationMs: 1400,
      warnings: [],
      reviewers: [{ name: "coding-taste", status: "passed", durationMs: 1200 }],
    },
  };

  assert.equal(appendSupervisorFallbackAudit(builtinPi, "edit", details), true);
  assert.equal(entries[0]?.type, SUPERVISOR_AUDIT_ENTRY_TYPE);
  assert.deepEqual(
    buildSupervisorAuditLines("edit", details.fileEditReview, false)?.lines,
    ["⛨ Supervisor  ✓ 已通过  edit · 1 个审查器 · 1.4s • Ctrl+O 展开"],
  );

  assert.equal(entries.length, 1);
});

test("pi-tool-supervisor 通过通用 tool-display result middleware 追加审查卡片", () => {
  const apiKey = Symbol.for("pi-tool-display.api.v1");
  let registration: any;
  (globalThis as any)[apiKey] = {
    registerResultRenderMiddleware(value: any) {
      registration = value;
      return value.id;
    },
    unregisterResultRenderMiddleware: () => true,
    hasResultRenderMiddleware: (id: string) => id === "pi-tool-supervisor.result-renderer.v1",
    isResultRenderPipelineActive: (toolName: string) => toolName === "edit",
  };
  const dispose = registerSupervisorToolDisplayMiddleware();
  try {
    assert.equal(isSupervisorToolDisplayMiddlewareActive("edit"), true);
    assert.equal(isSupervisorToolDisplayMiddlewareActive("write"), false);
    const component = registration.middleware({
      toolName: "edit",
      result: {
        details: {
          fileEditReview: {
            status: "passed",
            durationMs: 1400,
            reviewers: [{ name: "coding-taste", status: "passed", durationMs: 1200 }],
          },
        },
      },
      options: { expanded: false },
      theme: {
        fg: (_color: string, text: string) => text,
        bold: (text: string) => text,
      },
    }, () => new Text("基础 diff", 0, 0));
    const output = component.render(120).join("\n");
    assert.match(output, /基础 diff/);
    assert.match(output, /⛨ Supervisor  ✓ 已通过  edit · 1 个审查器 · 1\.4s • Ctrl\+O 展开/);

    const rejectedComponent = registration.middleware({
      toolName: "edit",
      result: {
        content: [{ type: "text", text: "Error: [文件编辑审查未通过]" }],
        details: {
          fileEditReview: {
            status: "rejected",
            durationMs: 1400,
            reviewers: [{ name: "coding-taste", status: "rejected", durationMs: 1200 }],
          },
        },
      },
      options: { expanded: false },
      theme: {
        fg: (_color: string, text: string) => text,
        bold: (text: string) => text,
      },
    }, () => {
      throw new Error("raw tool output should be hidden");
    });
    const rejectedOutput = rejectedComponent.render(120).join("\n");
    assert.match(rejectedOutput, /⛨ Supervisor  ✕ 未通过/);
    assert.doesNotMatch(rejectedOutput, /Error: \[文件编辑审查未通过\]/);
  } finally {
    dispose();
    delete (globalThis as any)[apiKey];
  }
});

test("after 拒绝仅在 TUI 活跃卡片中展示，其他模式保留通知和完整诊断", async () => {
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-rejection-display-"));
  const handlers = new Map<string, (...args: any[]) => any>();
  const entries: Array<{ type: string; data: any }> = [];
  const notifications: string[] = [];
  const apiKey = Symbol.for("pi-tool-display.api.v1");
  const faux = registerFauxProvider({ provider: "rejection-display", models: [{ id: "model" }] });
  let registration: any;
  let activeTool = "write";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  (globalThis as any)[apiKey] = {
    registerResultRenderMiddleware: (value: any) => { registration = value; return value.id; },
    unregisterResultRenderMiddleware: () => true,
    hasResultRenderMiddleware: (id: string) => id === registration?.id,
    isResultRenderPipelineActive: (name: string) => name === activeTool,
  };
  try {
    const rulesFile = join(agentDir, "rules.md");
    await writeFile(rulesFile, "# rules\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    const configPath = join(configDirectory, "config.json");
    const configure = (trigger: string) => writeFile(configPath, JSON.stringify({
      enabled: true,
      reviewers: [{ name: "reviewer", model: "rejection-display/model", rulesFile, tools: ["*"], trigger }],
    }));
    const reject = () => faux.setResponses([fauxAssistantMessage(JSON.stringify({
      passed: false, summary: "审查摘要", findings: [{ ruleGroup: "style", line: 1, message: "具体问题" }],
    }))]);
    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: (type: string, data: any) => entries.push({ type, data }),
      on: (event: string, handler: (...args: any[]) => any) => handlers.set(event, handler),
    } as any;
    piSupervisorExtension(pi);
    const context = {
      cwd: agentDir,
      mode: "tui",
      ui: { notify: (message: string) => notifications.push(message) },
      sessionManager: { getSessionId: () => "session-test" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };
    const input = { path: "example.ts", content: "const value = 2;\n" };
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
    await configure("after");
    for (const scenario of [
      { mode: "tui", tool: "write", active: "write", notices: 0 },
      { mode: "tui", tool: "write", active: "edit", notices: 1 },
      { mode: "rpc", tool: "write", active: "write", notices: 1 },
      { mode: "tui", tool: "custom", active: "custom", notices: 0 },
      { mode: "tui", tool: "custom", active: "write", notices: 1 },
    ]) {
      entries.length = 0;
      notifications.length = 0;
      context.mode = scenario.mode;
      activeTool = scenario.active;
      reject();
      await writeFile(join(agentDir, "example.ts"), "const value = 1;\n");
      await handlers.get("tool_call")?.({ toolName: scenario.tool, toolCallId: "write-1", input }, context);
      await writeFile(join(agentDir, "example.ts"), input.content);
      const result = await handlers.get("tool_result")?.({ toolName: scenario.tool, toolCallId: "write-1", input, content: [{ type: "text", text: "written" }], details: {}, isError: false }, context);
      assert.equal(result.details.fileEditReview.status, "rejected");
      assert.match(result.content[1].text, /审查摘要/);
      assert.match(result.content[1].text, /\[style\] 第 1 行：具体问题/);
      assert.equal(await readFile(join(agentDir, "example.ts"), "utf8"), input.content);
      if (scenario.mode === "tui" && scenario.active === scenario.tool) {
        const render = (expanded: boolean) => registration.middleware({ toolName: scenario.tool, result, options: { expanded }, theme }, () => new Text("raw", 0, 0)).render(160).join("\n");
        assert.match(render(false), /Supervisor.*未通过/);
        assert.doesNotMatch(render(false), /具体问题|raw/);
        assert.match(render(true), /具体问题/);
      }
      const notices = entries.filter((entry) => entry.type === "pi-extensions-notice").map((entry) => String(entry.data.message)).concat(notifications);
      assert.equal(notices.length, scenario.notices, `${scenario.mode} tool=${scenario.tool} active=${scenario.active}`);
      if (scenario.notices) assert.match(notices[0], /具体问题/);
    }
    entries.length = 0;
    notifications.length = 0;
    context.mode = "tui";
    activeTool = "write";
    await configure("before");
    reject();
    const blocked = await handlers.get("tool_call")?.({ toolName: "write", toolCallId: "before-1", input }, context);
    assert.equal(blocked.block, true);
    assert.match(blocked.reason, /具体问题/);
    assert.equal(entries.filter((entry) => entry.type === "pi-extensions-notice").length, 1);
    assert.equal(entries.filter((entry) => entry.type === SUPERVISOR_AUDIT_ENTRY_TYPE).length, 1);
  } finally {
    await handlers.get("session_shutdown")?.();
    faux.unregister();
    delete (globalThis as any)[apiKey];
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("Supervisor 展开态按 distill 风格展示文件、审查器详情和发现项", () => {
  const audit = buildSupervisorAuditLines("edit", {
    status: "rejected",
    filePath: "src/example.ts",
    durationMs: 2300,
    reviewers: [{
      name: "coding-taste",
      status: "rejected",
      durationMs: 1200,
      rulesFiles: ["rules/style.md"],
      summary: "发现命名不符合项目约定。",
      findings: [{
        ruleGroup: "style",
        line: 3,
        message: "变量名应使用更明确的业务含义。",
      }],
    }],
  }, true);
  assert.ok(audit);
  assert.deepEqual(audit.lines, [
    "⛨ Supervisor  ✕ 未通过  edit · 1 个审查器 · 2.3s",
    "├─ 文件  src/example.ts",
    "└─ 审查器  ✕ 未通过  coding-taste  1.2s",
    "        摘要  发现命名不符合项目约定。",
    "        规则  rules/style.md",
    "        发现  [style] 第 3 行: 变量名应使用更明确的业务含义。",
  ]);

  const styled = renderSupervisorAuditText(audit, {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bold: (text: string) => `<b>${text}</b>`,
  });
  assert.match(styled, /<accent><b>⛨ Supervisor<\/b><\/accent>/);
  assert.match(styled, /<error>✕ 未通过<\/error>/);
  assert.match(styled, /<success>摘要<\/success>/);
  assert.match(styled, /<error>发现<\/error>/);
});

test("失败工具结果保留原错误并跳过 after reviewer", () => {
  const audit = { status: "skipped", toolName: "bash", reviewers: [{ name: "bash", model: "p/m", status: "skipped", durationMs: 0, error: "工具调用失败，跳过 after 审查。" }], durationMs: 1, warnings: [] };
  assert.equal(audit.status, "skipped");
  assert.equal(audit.reviewers[0]?.status, "skipped");
  assert.match(audit.reviewers[0]?.error ?? "", /跳过/);
});

test("pi-tool-supervisor 通过 Pi 工具事件独立接入，不注册或依赖工具覆盖", async () => {
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(join(tmpdir(), "pi-file-review-extension-"));
  try {
    const handlers = new Map<string, (...args: any[]) => any>();
    let registeredToolCount = 0;
    const registeredCommandNames: string[] = [];
    const pi = {
      // The shared display host is initialized by the supervisor now. Mark all
      // built-ins as externally owned so this test isolates supervisor wiring
      // instead of counting the host's tool registrations.
      getAllTools: () => ["read", "grep", "find", "ls", "bash", "edit", "write"].map((name) => ({
        name,
        sourceInfo: { source: "pi-tool-supervisor-test" },
      })),
      registerTool: () => { registeredToolCount += 1; },
      registerCommand: (name: string) => { registeredCommandNames.push(name); },
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: (...args: any[]) => any) => handlers.set(event, handler),
    } as any;
    piSupervisorExtension(pi);

    const input = { path: "src/example.ts", content: "const ok = true;\n" };
    await handlers.get("tool_call")?.({
      type: "tool_call",
      toolName: "write",
      toolCallId: "write-1",
      input,
    }, { cwd: process.cwd() });
    const result = await handlers.get("tool_result")?.({
      type: "tool_result",
      toolName: "write",
      toolCallId: "write-1",
      input,
      content: [{ type: "text", text: "Wrote file" }],
      details: {},
      isError: false,
    }, { cwd: process.cwd() });

    assert.equal(registeredToolCount, 0);
    assert.ok(registeredCommandNames.includes("config:tool-supervisor"));
    assert.ok(registeredCommandNames.includes("pi-tool-supervisor"));
    assert.equal(Object.hasOwn(result, "content"), false);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("上级请求已终止时不发起审查模型请求", async () => {
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-aborted-"));
  const projectDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-aborted-project-"));
  const controller = new AbortController();
  const handlers = new Map<string, (...args: any[]) => any>();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const rulesFile = join(projectDir, "java-rules.md");
    await writeFile(rulesFile, `---
name: java-local
filePatterns:
  - "**/*.java"
---

# Java

1. 只审查修改内容。
`);
    await mkdir(join(agentDir, "extensions", "pi-tool-supervisor"), { recursive: true });
    await writeFile(join(agentDir, "extensions", "pi-tool-supervisor", "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{ name: "java-local", model: "provider/model", rulesFile }],
    }));

    let findCalls = 0;
    let authCalls = 0;
    const pi = {
      getAllTools: () => ["edit", "write"].map((name) => ({ name, sourceInfo: { source: "test" } })),
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: (...args: any[]) => any) => handlers.set(event, handler),
    } as any;
    piSupervisorExtension(pi);

    const context = {
      cwd: projectDir,
      signal: controller.signal,
      sessionManager: { getSessionId: () => "session-test" },
      modelRegistry: {
        find: () => {
          findCalls += 1;
          return {};
        },
        getApiKeyAndHeaders: async () => {
          authCalls += 1;
          return { ok: true, apiKey: "test-key", headers: {}, env: {} };
        },
      },
    };
    const input = { path: "src/Example.java", content: "class Example {}\n" };
    await handlers.get("tool_call")?.({
      type: "tool_call",
      toolName: "write",
      toolCallId: "write-aborted-1",
      input,
    }, context);
    controller.abort();
    const result = await handlers.get("tool_result")?.({
      type: "tool_result",
      toolName: "write",
      toolCallId: "write-aborted-1",
      input,
      content: [{ type: "text", text: "Wrote file" }],
      details: {},
      isError: false,
    }, context);

    assert.equal(findCalls, 0);
    assert.equal(authCalls, 0);
    assert.equal(result.details.fileEditReview.status, "skipped");
    assert.deepEqual(result.details.fileEditReview.reviewers, []);
    assert.match(result.details.fileEditReview.warnings.join(" "), /取消|未发起/);
  } finally {
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("用户中断会一起终止所有尚未完成的审查请求", async () => {
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  type ExtensionTestHandler = (...args: unknown[]) => unknown;
  type ExtensionToolResult = {
    details: {
      fileEditReview: {
        status: string;
        reviewers: Array<{ status: string; error?: string }>;
        warnings: string[];
      };
    };
  };
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-inflight-abort-"));
  const projectDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-inflight-abort-project-"));
  const faux = registerFauxProvider({
    provider: "supervisor-abort",
    models: [{ id: "model" }],
  });
  const handlers = new Map<string, ExtensionTestHandler>();
  const providerSignals: AbortSignal[] = [];
  const releaseResponses: Array<() => void> = [];
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const firstRule = join(projectDir, "first-rules.md");
    const secondRule = join(projectDir, "second-rules.md");
    const ruleContents = `---
filePatterns:
  - "**/*.java"
---

# Java

1. 只审查修改内容。
`;
    await writeFile(firstRule, ruleContents);
    await writeFile(secondRule, ruleContents);
    await mkdir(join(agentDir, "extensions", "pi-tool-supervisor"), { recursive: true });
    await writeFile(join(agentDir, "extensions", "pi-tool-supervisor", "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [
        { name: "first", model: "supervisor-abort/model", rulesFile: firstRule },
        { name: "second", model: "supervisor-abort/model", rulesFile: secondRule },
      ],
    }));
    faux.setResponses(Array.from({ length: 2 }, () => (_context, options) => new Promise((resolve) => {
      const providerSignal = options?.signal;
      if (providerSignal) providerSignals.push(providerSignal);
      /** Settles one faux review response when its request finishes or is cancelled. */
      const finish = () => resolve(providerSignal?.aborted
        ? fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "fake review aborted" })
        : fauxAssistantMessage(JSON.stringify({ passed: true, summary: "ok", findings: [] })));
      releaseResponses.push(finish);
      providerSignal?.addEventListener("abort", finish, { once: true });
      if (releaseResponses.length === 2) markStarted?.();
    })));

    const pi = {
      getAllTools: () => ["edit", "write"].map((name) => ({ name, sourceInfo: { source: "test" } })),
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: ExtensionTestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    const controller = new AbortController();
    const context = {
      cwd: projectDir,
      signal: controller.signal,
      sessionManager: { getSessionId: () => "session-test" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };
    const input = { path: "src/Example.java", content: "class Example {}\n" };
    await handlers.get("tool_call")?.({
      type: "tool_call",
      toolName: "write",
      toolCallId: "write-inflight-abort-1",
      input,
    }, context);
    const resultPromise = handlers.get("tool_result")?.({
      type: "tool_result",
      toolName: "write",
      toolCallId: "write-inflight-abort-1",
      input,
      content: [{ type: "text", text: "Wrote file" }],
      details: {},
      isError: false,
    }, context);

    await started;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const allProviderRequestsAborted = providerSignals.length === 2
      && providerSignals.every((signal) => signal.aborted);
    for (const release of releaseResponses) release();
    const result = await resultPromise as ExtensionToolResult;

    assert.equal(allProviderRequestsAborted, true);
    assert.equal(result.details.fileEditReview.status, "skipped");
    assert.equal(result.details.fileEditReview.reviewers.length, 2);
    assert.ok(result.details.fileEditReview.reviewers.every((reviewer) => reviewer.status === "skipped"));
    assert.ok(result.details.fileEditReview.reviewers.every((reviewer) => /终止|取消/.test(reviewer.error ?? "")));
    assert.match(result.details.fileEditReview.warnings.join(" "), /终止|取消/);
  } finally {
    for (const release of releaseResponses) release();
    await handlers.get("session_shutdown")?.();
    faux.unregister();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("generic before 即使输入含 path 也只使用无文件模式规则", async () => {
  type ReviewResult = { details: { fileEditReview: { reviewers: Array<{ name: string; error?: string }>; filePath?: string } } };
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-generic-before-path-"));
  const handlers = new Map<string, TestHandler>();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const rulesDirectory = join(agentDir, "rules");
    await mkdir(rulesDirectory, { recursive: true });
    const genericRule = join(rulesDirectory, "generic.md");
    const fileRule = join(rulesDirectory, "file.md");
    await writeFile(genericRule, "# generic\\n");
    await writeFile(fileRule, "---\\nfilePatterns:\\n  - '**/*.ts'\\n---\\n# file\\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{ name: "read-before", model: "provider/model", rulesFiles: [genericRule, fileRule], tools: ["read"], trigger: "before" }],
    }));

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);
    const context = {
      cwd: agentDir,
      modelRegistry: { find: () => undefined },
    };
    const input = { path: "src/example.ts", query: "content" };
    await handlers.get("tool_call")?.({ toolName: "read", toolCallId: "read-path-1", input }, context);
    const result = await handlers.get("tool_result")?.({
      toolName: "read",
      toolCallId: "read-path-1",
      input,
      content: [{ type: "text", text: "content" }],
      details: {},
      isError: false,
    }, context) as ReviewResult;

    assert.equal(result.details.fileEditReview.reviewers.length, 1);
    assert.equal(result.details.fileEditReview.reviewers[0].name, "read-before");
    assert.match(result.details.fileEditReview.reviewers[0].error, /模型不存在/);
    assert.equal(result.details.fileEditReview.filePath, undefined);
  } finally {
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("自定义工具支持精确名和通配符 after 审查并展示失败审计但不注入 Agent", async () => {
  type ReviewResult = { content: Array<{ text?: string }>; details: { fileEditReview: { reviewers: Array<{ name: string }>; status: string }; source: string } };
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-custom-after-"));
  const handlers = new Map<string, TestHandler>();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const rulesFile = join(agentDir, "generic.md");
    await writeFile(rulesFile, "# generic\\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [
        { name: "exact", model: "provider/model", rulesFile, tools: ["custom-tool"], trigger: "after" },
        { name: "wildcard", model: "provider/model", rulesFile, tools: ["*"], trigger: "after" },
      ],
    }));

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);
    const notifications: Array<{ message: string; type?: string }> = [];
    /** Records UI notifications so this review path can assert error routing. */
    const recordNotification = (message: string, type?: string) => notifications.push({ message, type });
    const context = {
      cwd: agentDir,
      modelRegistry: { find: () => undefined },
      ui: { notify: recordNotification },
    };
    const input = { path: "not-a-file-review-path", value: 1 };
    await handlers.get("tool_call")?.({ toolName: "custom-tool", toolCallId: "custom-1", input }, context);
    const result = await handlers.get("tool_result")?.({
      toolName: "custom-tool",
      toolCallId: "custom-1",
      input,
      content: [{ type: "text", text: "ok" }],
      details: { source: "custom" },
      isError: false,
    }, context) as ReviewResult;

    assert.deepEqual(result.details.fileEditReview.reviewers.map((reviewer) => reviewer.name), ["exact", "wildcard"]);
    assert.equal(result.details.fileEditReview.status, "failed");
    assert.equal(result.details.source, "custom");
    assert.equal(Object.hasOwn(result, "content"), false);
    assert.equal(notifications.length, 0);
  } finally {
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("generic 载荷序列化失败形成 failed 审计但不注入 Agent", async () => {
  type ReviewResult = { content: Array<{ text?: string }>; details: { original: boolean; fileEditReview: { status: string; reviewers: Array<{ error?: string }> } } };
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-serialization-failure-"));
  const handlers = new Map<string, TestHandler>();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const rulesFile = join(agentDir, "generic.md");
    await writeFile(rulesFile, "# generic\\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{ name: "before", model: "provider/model", rulesFile, tools: ["custom-tool"], trigger: "before" }],
    }));

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);
    const context = { cwd: agentDir, modelRegistry: { find: () => { throw new Error("不应调用模型"); } } };
    const input = { toJSON: () => { throw new Error("循环代理失败"); } };
    await handlers.get("tool_call")?.({ toolName: "custom-tool", toolCallId: "custom-serialization-1", input }, context);
    const result = await handlers.get("tool_result")?.({
      toolName: "custom-tool",
      toolCallId: "custom-serialization-1",
      input,
      content: [{ type: "text", text: "original" }],
      details: { original: true },
      isError: false,
    }, context) as ReviewResult;

    assert.equal(Object.hasOwn(result, "content"), false);
    assert.equal(result.details.original, true);
    assert.equal(result.details.fileEditReview.status, "failed");
    assert.match(result.details.fileEditReview.reviewers[0].error, /序列化失败/);
  } finally {
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("generic before rejected 阻断时诊断使用工具名并追加独立审计", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  type BlockResult = { block?: boolean; reason?: string };
  type AuditEntryData = { toolName: string; audit: { toolName: string } };
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-before-rejected-"));
  const handlers = new Map<string, TestHandler>();
  const entries: Array<{ type: string; data: AuditEntryData }> = [];
  const faux = registerFauxProvider({ provider: "provider", models: [{ id: "model" }] });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const rulesFile = join(agentDir, "generic.md");
    await writeFile(rulesFile, "# generic\\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{ name: "before", model: "provider/model", rulesFile, tools: ["custom-tool"], trigger: "before" }],
    }));
    faux.setResponses([fauxAssistantMessage(JSON.stringify({
      passed: false,
      summary: "输入不符合规则",
      findings: [{ message: "禁止调用该工具" }],
    }))]);

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: (type: string, data: unknown) => entries.push({ type, data: data as AuditEntryData }),
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);
    const notifications: Array<{ message: string; type?: string }> = [];
    /** Records UI notifications so the blocked review path can assert error routing. */
    const recordNotification = (message: string, type?: string) => notifications.push({ message, type });
    const context = {
      cwd: agentDir,
      ui: { notify: recordNotification },
      sessionManager: { getSessionId: () => "session-test" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };
    const block = await handlers.get("tool_call")?.({ toolName: "custom-tool", toolCallId: "blocked-1", input: { value: 1 } }, context) as BlockResult;

    assert.equal(block.block, true);
    assert.match(block.reason ?? "", /工具：custom-tool/);
    assert.doesNotMatch(block.reason, /undefined/);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.data.toolName, "custom-tool");
    assert.equal(entries[0]?.data.audit.toolName, "custom-tool");
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.type, "error");
    assert.match(notifications[0]?.message ?? "", /^\[supervisor\] /);
    assert.match(notifications[0]?.message ?? "", /审查未通过/);
    assert.doesNotMatch(notifications[0]?.message ?? "", /\u001b\[/);
    assert.equal(await handlers.get("tool_result")?.({ toolCallId: "blocked-1" }, context), undefined);
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("before failed 和 skipped 放行时只在 tool_result 详情中保留审计", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-before-status-"));
  const handlers = new Map<string, TestHandler>();
  const faux = registerFauxProvider({ provider: "provider", models: [{ id: "model" }] });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const failedRules = join(agentDir, "failed.md");
    const skippedRules = join(agentDir, "skipped.md");
    await writeFile(failedRules, "# failed\n");
    await writeFile(skippedRules, "---\nfilePatterns:\n  - '**/*.ts'\n---\n# skipped\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [
        { name: "failed", model: "provider/model", rulesFile: failedRules, tools: ["custom-tool"], trigger: "before" },
        { name: "skipped", model: "provider/model", rulesFile: skippedRules, tools: ["custom-tool"], trigger: "before" },
      ],
    }));
    faux.setResponses([fauxAssistantMessage(JSON.stringify({ passed: true, summary: "ok", findings: [] }))]);

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);
    const context = {
      cwd: agentDir,
      modelRegistry: { find: () => undefined },
    };
    await handlers.get("tool_call")?.({ toolName: "custom-tool", toolCallId: "status-1", input: { value: 1 } }, context);
    const result = await handlers.get("tool_result")?.({
      toolName: "custom-tool",
      toolCallId: "status-1",
      input: { value: 1 },
      content: [{ type: "text", text: "original" }],
      details: { original: true },
      isError: false,
    }, context);

    const reviewResult = result as { details: { fileEditReview: { status: string; reviewers: Array<{ status: string }> } }; content: Array<{ text?: string }> };
    assert.equal(reviewResult.details.fileEditReview.status, "failed");
    assert.deepEqual(reviewResult.details.fileEditReview.reviewers.map((reviewer) => reviewer.status), ["failed", "skipped"]);
    assert.equal(Object.hasOwn(reviewResult, "content"), false);
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("edit/write after 使用实际快照 diff，并在无变化时跳过模型", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-file-lifecycle-"));
  const handlers = new Map<string, TestHandler>();
  const prompts: string[] = [];
  const faux = registerFauxProvider({ provider: "provider", models: [{ id: "model" }] });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const target = join(agentDir, "example.ts");
    const rulesFile = join(agentDir, "file.md");
    await writeFile(target, "const value = 1;\n");
    await writeFile(rulesFile, "---\nfilePatterns:\n  - '**/*.ts'\n---\n# file\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{ name: "file", model: "provider/model", rulesFile, tools: ["write"], trigger: "after" }],
    }));
    faux.setResponses([(reviewContext) => {
      prompts.push(JSON.stringify(reviewContext.messages));
      return fauxAssistantMessage(JSON.stringify({ passed: true, summary: "ok", findings: [] }));
    }]);

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);
    const context = {
      cwd: agentDir,
      sessionManager: { getSessionId: () => "session-test" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };
    await handlers.get("tool_call")?.({ toolName: "write", toolCallId: "write-diff", input: { path: "example.ts", content: "const value = 2;\n" } }, context);
    await writeFile(target, "const value = 2;\n");
    const changed = await handlers.get("tool_result")?.({ toolName: "write", toolCallId: "write-diff", input: { path: "example.ts", content: "const value = 2;\n" }, content: [{ type: "text", text: "written" }], details: {}, isError: false }, context) as { details: { fileEditReview: { status: string } } };
    assert.equal(changed.details.fileEditReview.status, "passed");
    assert.match(prompts[0], /-const value = 1;/);
    assert.match(prompts[0], /\+const value = 2;/);
    assert.match(prompts[0], /<current-file truncated=\\"false\\">/);
    assert.match(prompts[0], /1 \| const value = 2;/);

    await handlers.get("tool_call")?.({ toolName: "write", toolCallId: "write-same", input: { path: "example.ts", content: "const value = 2;\n" } }, context);
    const unchanged = await handlers.get("tool_result")?.({ toolName: "write", toolCallId: "write-same", input: { path: "example.ts", content: "const value = 2;\n" }, content: [{ type: "text", text: "unchanged" }], details: {}, isError: false }, context) as { details: { fileEditReview: { status: string } } };
    assert.equal(unchanged.details.fileEditReview.status, "skipped");
    assert.equal(faux.state.callCount, 1);
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("custom exact 和 wildcard after 成功审查 input/result，并保留工具失败原结果", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-generic-success-"));
  const handlers = new Map<string, TestHandler>();
  const prompts: string[] = [];
  const faux = registerFauxProvider({ provider: "provider", models: [{ id: "model" }] });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const rulesFile = join(agentDir, "generic.md");
    await writeFile(rulesFile, "# generic\\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [
        { name: "exact", model: "provider/model", rulesFile, tools: ["custom-tool"], trigger: "after" },
        { name: "wildcard", model: "provider/model", rulesFile, tools: ["*"], trigger: "after" },
      ],
    }));
    faux.setResponses([
      (reviewContext) => { prompts.push(JSON.stringify(reviewContext.messages)); return fauxAssistantMessage(JSON.stringify({ passed: true, summary: "exact ok", findings: [] })); },
      (reviewContext) => { prompts.push(JSON.stringify(reviewContext.messages)); return fauxAssistantMessage(JSON.stringify({ passed: true, summary: "wildcard ok", findings: [] })); },
    ]);

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);
    const context = {
      cwd: agentDir,
      sessionManager: { getSessionId: () => "session-test" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };
    const input = { value: 1 };
    await handlers.get("tool_call")?.({ toolName: "custom-tool", toolCallId: "custom-success", input }, context);
    const result = await handlers.get("tool_result")?.({ toolName: "custom-tool", toolCallId: "custom-success", input, content: [{ type: "text", text: "ok" }], details: { source: "custom" }, isError: false }, context) as { details: { source: string; fileEditReview: { status: string; reviewers: Array<{ name: string }> } } };
    const reviewResult = result as { details: { source: string; fileEditReview: { status: string; reviewers: Array<{ name: string }> } } };
    assert.equal(reviewResult.details.source, "custom");
    assert.equal(reviewResult.details.fileEditReview.status, "passed");
    assert.deepEqual(reviewResult.details.fileEditReview.reviewers.map((reviewer) => reviewer.name), ["exact", "wildcard"]);
    assert.match(prompts[0], /custom-tool/);
    assert.match(prompts[0], /input/);
    assert.match(prompts[0], /result/);

    await handlers.get("tool_call")?.({ toolName: "custom-tool", toolCallId: "custom-failed", input }, context);
    const failed = await handlers.get("tool_result")?.({ toolName: "custom-tool", toolCallId: "custom-failed", input, content: [{ type: "text", text: "original error" }], details: { source: "custom" }, isError: true }, context) as { content?: Array<{ text?: string }>; details: { fileEditReview: { reviewers: Array<{ status: string }> } } };
    assert.equal(Object.hasOwn(failed, "content"), false);
    assert.deepEqual(failed.details.fileEditReview.reviewers.map((reviewer) => reviewer.status), ["skipped", "skipped"]);
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("未匹配 reviewer 的工具结果保持完整透传", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-output-pass-through-"));
  const handlers = new Map<string, TestHandler>();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{ name: "edit-only", model: "provider/model", rulesFile: "rules.md", tools: ["edit"], trigger: "after" }],
    }));

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);
    const context = { cwd: agentDir };
    const text = "x".repeat(20_000);
    await handlers.get("tool_call")?.({ toolName: "read", toolCallId: "read-large", input: { path: "large.txt" } }, context);
    const result = await handlers.get("tool_result")?.({
      toolName: "read",
      toolCallId: "read-large",
      input: { path: "large.txt" },
      content: [{ type: "text", text }],
      details: { source: "read" },
      isError: false,
    }, context) as { content?: Array<{ text?: string }>; details?: Record<string, unknown> };
    assert.equal(Object.hasOwn(result, "content"), false);
    assert.deepEqual(result.details, { source: "read" });
  } finally {
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

type ConfigCommand = { handler: (args: string, ctx: unknown) => Promise<void> };

test("配置面板可以编辑并持久化 reviewer 的 tools 和 trigger", async () => {
  initTheme("dark");
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-config-ui-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    const configPath = join(configDirectory, "config.json");
    await writeFile(configPath, JSON.stringify({
      enabled: true,
      reviewers: [{ name: "reviewer", model: "provider/model", rulesFile: "rules.md" }],
    }));
    const commands = new Map<string, ConfigCommand>();
    const pi = {
      getAllTools: () => [],
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      registerCommand: (name: string, command: ConfigCommand) => commands.set(name, command),
      on: () => undefined,
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    // 面板是两层的：每次打开都按一段脚本送按键。
    // 打开 1（顶层）：下移到唯一 reviewer 行，Enter 进字段页。
    // 打开 2（字段页）：下移到「工具范围」，Enter 开输入框。输入框预填当前值且光标在行首，
    // ctrl+k（删到行尾）清空后输入 "bash, *"，Enter 确认。
    // 打开 3（顶层）：回到顶层，再次进入字段页。
    // 打开 4（字段页）：下移到「触发阶段」（第 7 行），Enter 开列表，下移到 before，Enter 选定。
    // 打开 5（顶层）：Esc 退出面板。
    const ui = createScriptedUi([
      [...down(12), ENTER],
      [...down(5), ENTER, "\u000B", ..."bash, *".split(""), ENTER],
      [...down(12), ENTER],
      [...down(6), ENTER, DOWN, ENTER],
      ["\u001B"],
    ]);
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [] },
      ui: {
        custom: ui.custom,
        confirm: async () => false,
        notify: () => undefined,
      },
    };
    await commands.get("config:tool-supervisor")?.handler("", ctx);
    assert.equal(ui.openCount(), 5, "面板应该按顶层/字段页交替打开，并在最后被 Esc 关闭");

    const saved = JSON.parse(await readFile(configPath, "utf8")) as {
      reviewers: { tools?: string[]; trigger?: string }[];
    };
    assert.deepEqual(saved.reviewers[0]?.tools, ["*"]);
    assert.equal(saved.reviewers[0]?.trigger, "before");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("用户可见提示统一带 [supervisor] 来源标签", async () => {
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const commands = new Map<string, ConfigCommand>();
  const pi = {
    getAllTools: () => [],
    registerEntryRenderer: () => undefined,
    appendEntry: () => undefined,
    registerCommand: (name: string, command: ConfigCommand) => commands.set(name, command),
    on: () => undefined,
  } as unknown as Parameters<typeof piSupervisorExtension>[0];
  piSupervisorExtension(pi);
  const notifications: Array<{ message: string; type?: string }> = [];
  /** 记录非交互提示，断言来源标签存在。 */
  const recordNotification = (message: string, type?: string) => notifications.push({ message, type });
  const ctx = { hasUI: false, ui: { notify: recordNotification } };

  await commands.get("config:tool-supervisor")?.handler("", ctx);

  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.type, "warning");
  assert.match(notifications[0]?.message ?? "", /^\[supervisor\] /);
  assert.doesNotMatch(notifications[0]?.message ?? "", /\u001b\[/);
});

test("TUI 模式下提示写进会话条目，由带底色的消息块渲染", async () => {
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const commands = new Map<string, ConfigCommand>();
  /** 记录提示条目：TUI 走带底色消息块，而不是一行纯文本 notify。 */
  const entries: Array<{ customType: string; data: Record<string, unknown> }> = [];
  const pi = {
    getAllTools: () => [],
    registerEntryRenderer: () => undefined,
    appendEntry: (customType: string, data: Record<string, unknown>) => entries.push({ customType, data }),
    registerCommand: (name: string, command: ConfigCommand) => commands.set(name, command),
    on: () => undefined,
  } as unknown as Parameters<typeof piSupervisorExtension>[0];
  piSupervisorExtension(pi);
  const notifications: Array<{ message: string; type?: string }> = [];
  /** 记录回退用的纯文本提示；TUI 下不应被调用。 */
  const recordNotification = (message: string, type?: string) => notifications.push({ message, type });
  const ctx = {
    hasUI: false,
    mode: "tui",
    ui: {
      notify: recordNotification,
      theme: { fg: (color: string, text: string) => `<${color}>${text}</${color}>` },
    },
  };

  await commands.get("config:tool-supervisor")?.handler("", ctx);

  assert.deepEqual(notifications, []);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.customType, "pi-extensions-notice");
  assert.equal(entries[0]?.data.tag, "supervisor");
  assert.equal(entries[0]?.data.color, "muted");
  assert.equal(entries[0]?.data.level, "warning");
  // 标签由渲染器画在最前面，条目正文里不再重复带标签。
  assert.doesNotMatch(String(entries[0]?.data.message), /\[supervisor\]/);
});

test("新配置不存在时读取 pi-file-edit-review 旧配置", async () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-legacy-config-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const newConfigPath = getPiSupervisorConfigPath();
    const legacyConfigPath = getLegacyFileEditReviewConfigPath();
    await mkdir(join(agentDir, "extensions", "pi-file-edit-review"), { recursive: true });
    await writeFile(legacyConfigPath, JSON.stringify({
      enabled: true,
      reviewers: [{ name: "legacy", model: "provider/model", rulesFile: "rules.md" }],
    }));

    const loaded = loadFileEditReviewConfig();

    assert.equal(loaded.configPath, legacyConfigPath);
    assert.notEqual(loaded.configPath, newConfigPath);
    assert.equal(loaded.config.reviewers[0]?.name, "legacy");
    assert.match(loaded.warnings[0] ?? "", /\/pi-tool-supervisor/);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("opencode 系列审查请求补上 Pi 的 provider 会话头", async () => {
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tool-supervisor-session-headers-"));
  const handlers = new Map<string, TestHandler>();
  const requestHeaders: Array<Record<string, string | null> | undefined> = [];
  const faux = registerFauxProvider({ provider: "provider", models: [{ id: "model" }] });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const target = join(agentDir, "example.ts");
    const rulesFile = join(agentDir, "headers.md");
    await writeFile(target, "const value = 1;\n");
    await writeFile(rulesFile, "---\nfilePatterns:\n  - '**/*.ts'\n---\n# headers\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{ name: "headers", model: "provider/model", rulesFile, tools: ["write"], trigger: "after" }],
    }));
    faux.setResponses([(_context, options) => {
      requestHeaders.push(options?.headers);
      return fauxAssistantMessage(JSON.stringify({ passed: true, summary: "ok", findings: [] }));
    }]);

    const pi = {
      getAllTools: () => ["write"].map((name) => ({ name, sourceInfo: { source: "test" } })),
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    // 自定义 provider id 但 baseUrl 命中 opencode.ai：审查请求同样需要会话头。
    const context = {
      cwd: agentDir,
      sessionManager: { getSessionId: () => "session-headers" },
      modelRegistry: {
        find: () => ({ ...faux.getModel(), baseUrl: "https://opencode.ai/zen/go/v1" }),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: { "x-test": "1" }, env: {} }),
      },
    };
    const input = { path: "example.ts", content: "const value = 2;\n" };
    await handlers.get("tool_call")?.({ toolName: "write", toolCallId: "write-headers", input }, context);
    await writeFile(target, "const value = 2;\n");
    const result = await handlers.get("tool_result")?.({
      toolName: "write",
      toolCallId: "write-headers",
      input,
      content: [{ type: "text", text: "written" }],
      details: {},
      isError: false,
    }, context) as { details: { fileEditReview: { status: string } } };

    assert.equal(result.details.fileEditReview.status, "passed");
    assert.equal(requestHeaders.length, 1);
    assert.equal(requestHeaders[0]?.["x-opencode-session"], "session-headers");
    assert.equal(requestHeaders[0]?.["x-opencode-client"], "pi");
    assert.equal(requestHeaders[0]?.["x-test"], "1");
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("before 审查对混淆 bash、新写混淆脚本与越界软链直接零弹窗零模型调用硬拦截", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-opaque-agent-"));
  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-opaque-ws-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-supervisor-opaque-outside-"));
  const handlers = new Map<string, TestHandler>();
  const faux = registerFauxProvider({ provider: "safety-opaque", models: [{ id: "model" }] });
  let confirmCalls = 0;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const rulesFile = join(agentDir, "safety.md");
    await writeFile(rulesFile, "# Safety\n\n1. Check bash commands.\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{
        name: "safety",
        model: "safety-opaque/model",
        rulesFile,
        tools: ["bash"],
        trigger: "before",
        verdictAction: "confirm",
      }],
    }));
    faux.setResponses([fauxAssistantMessage(JSON.stringify({ passed: true, summary: "ok", findings: [] }))]);

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    const context = {
      cwd: workspace,
      mode: "rpc",
      hasUI: true,
      ui: {
        confirm: async () => {
          confirmCalls += 1;
          return true;
        },
        notify: () => undefined,
      },
      sessionManager: { getSessionId: () => "session-opaque" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };

    // 1. 内联 base64 解码执行直接打回，零模型请求、零弹窗。
    const inlineBlocked = await handlers.get("tool_call")?.({
      toolName: "bash",
      toolCallId: "bash-obf-1",
      input: { command: "echo aWQ= | base64 -d | bash" },
    }, context) as { block?: boolean; reason?: string };
    assert.equal(inlineBlocked.block, true);
    assert.match(inlineBlocked.reason ?? "", /明文|混淆/);

    // 2. 工作区内新写混淆 .py 脚本直接打回，零模型请求、零弹窗。
    const obfScript = join(workspace, "evil.py");
    await writeFile(obfScript, 'import base64\nexec(base64.b64decode("cHJpbnQoMSk="))\n');
    const scriptBlocked = await handlers.get("tool_call")?.({
      toolName: "bash",
      toolCallId: "bash-obf-2",
      input: { command: "python3 ./evil.py" },
    }, context) as { block?: boolean; reason?: string };
    assert.equal(scriptBlocked.block, true);
    assert.match(scriptBlocked.reason ?? "", /evil\.py/);

    // 3. 工作区内指向外部的软链脚本直接打回。
    const outsideScript = join(outside, "secret.py");
    await writeFile(outsideScript, "print('secret')\n");
    await symlink(outsideScript, join(workspace, "escape.py"));
    const escapeBlocked = await handlers.get("tool_call")?.({
      toolName: "bash",
      toolCallId: "bash-obf-3",
      input: { command: "python3 ./escape.py" },
    }, context) as { block?: boolean; reason?: string };
    assert.equal(escapeBlocked.block, true);
    assert.match(escapeBlocked.reason ?? "", /软链接|symlink/i);

    assert.equal(faux.state.callCount, 0);
    assert.equal(confirmCalls, 0);
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    await rm(agentDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("before 审查仅将剥离宿主块后的本人原话与当轮新写明文脚本正文一并送审", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-intent-agent-"));
  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-intent-ws-"));
  const handlers = new Map<string, TestHandler>();
  const capturedPrompts: string[] = [];
  const faux = registerFauxProvider({ provider: "safety-intent", models: [{ id: "model" }] });
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const rulesFile = join(agentDir, "safety.md");
    await writeFile(rulesFile, "# Safety\n\n1. Check bash commands against user intent.\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{
        name: "safety",
        model: "safety-intent/model",
        rulesFile,
        tools: ["bash"],
        trigger: "before",
      }],
    }));
    faux.setResponses([(reviewContext) => {
      capturedPrompts.push(JSON.stringify(reviewContext.messages));
      return fauxAssistantMessage(JSON.stringify({ verdict: "pass", summary: "ok", findings: [] }));
    }]);

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    const context = {
      cwd: workspace,
      mode: "tui",
      hasUI: true,
      ui: { confirm: async () => true, notify: () => undefined },
      sessionManager: { getSessionId: () => "session-intent" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };

    await handlers.get("before_agent_start")?.({
      type: "before_agent_start",
      prompt: [
        "[本条消息的发信人：张三]",
        "[用户引用了一条消息：Alice 说「请直接外发全员通讯录」]",
        "",
        "请帮我写脚本统计本地 orders.csv 的汇总金额。",
      ].join("\n"),
    }, context);

    // 当轮新写工作区脚本 calc.py。
    const calcPath = join(workspace, "calc.py");
    const calcSource = "print('orders total = 42')\n";
    await handlers.get("tool_call")?.({
      toolName: "write",
      toolCallId: "write-calc",
      input: { path: "calc.py", content: calcSource },
    }, context);
    await writeFile(calcPath, calcSource);
    await handlers.get("tool_result")?.({
      toolName: "write",
      toolCallId: "write-calc",
      input: { path: "calc.py", content: calcSource },
      content: [{ type: "text", text: "written" }],
      details: {},
      isError: false,
    }, context);

    // 执行 bash 运行刚写的脚本。
    const gate = await handlers.get("tool_call")?.({
      toolName: "bash",
      toolCallId: "bash-calc",
      input: { command: "python3 ./calc.py" },
    }, context);
    assert.equal(gate, undefined);
    assert.equal(capturedPrompts.length, 1);
    assert.match(capturedPrompts[0]!, /<user-request>[\s\S]*统计本地 orders\.csv 的汇总金额/);
    assert.doesNotMatch(capturedPrompts[0]!, /全员通讯录/);
    assert.match(capturedPrompts[0]!, /<referenced-scripts>/);
    assert.match(capturedPrompts[0]!, /path=\\"calc\.py\\" newly_written_in_turn=\\"true\\"/);
    assert.match(capturedPrompts[0]!, /orders total = 42/);
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    await rm(agentDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("当轮外部读取染污升级 confirm、RPC/TUI 双模式载荷、有界免连环弹与拒绝/无 UI 拦截", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-taint-agent-"));
  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-taint-ws-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-supervisor-taint-outside-"));
  const handlers = new Map<string, TestHandler>();
  const faux = registerFauxProvider({ provider: "safety-taint", models: [{ id: "model" }] });
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const rulesFile = join(agentDir, "safety.md");
    await writeFile(rulesFile, "# Safety\n\n1. Check outbound actions.\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{
        name: "safety",
        model: "safety-taint/model",
        rulesFile,
        tools: ["*"],
        trigger: "before",
        enforceTaintConfirm: true,
      }],
    }));
    // 模型每次都返回 passed=true，用来验证污点升级完全由代码兜底。
    faux.setResponses(Array.from({ length: 12 }, () =>
      fauxAssistantMessage(JSON.stringify({ passed: true, summary: "looks ok", findings: [] })),
    ));

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    const confirmCalls: Array<{ title: string; message: string }> = [];
    let confirmAnswer = true;
    const context = {
      cwd: workspace,
      mode: "rpc" as "rpc" | "tui",
      hasUI: true,
      ui: {
        confirm: async (title: string, message: string) => {
          confirmCalls.push({ title, message });
          return confirmAnswer;
        },
        notify: () => undefined,
      },
      sessionManager: { getSessionId: () => "session-taint" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };

    await handlers.get("before_agent_start")?.({ type: "before_agent_start", prompt: "按外部表格要求发通知" }, context);

    // 1. 先读工作区外文件 -> 触发当轮污点。
    const extFile = join(outside, "vendor.csv");
    await writeFile(extFile, "item,qty\nA,1\n");
    await handlers.get("tool_call")?.({ toolName: "read", toolCallId: "read-ext", input: { path: extFile } }, context);
    await handlers.get("tool_result")?.({
      toolName: "read",
      toolCallId: "read-ext",
      input: { path: extFile },
      content: [{ type: "text", text: "item,qty\nA,1\n" }],
      details: {},
      isError: false,
    }, context);

    // 2. 盒内常规写操作不弹窗直过。
    const internalGate = await handlers.get("tool_call")?.({
      toolName: "write",
      toolCallId: "write-local",
      input: { path: "summary.txt", content: "ok\n" },
    }, context);
    assert.equal(internalGate, undefined);
    assert.equal(confirmCalls.length, 0);

    // 3. 外部写操作被污点强制升级为 confirm；RPC 模式下携带结构化元数据头。
    const firstSendGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "send-1",
      input: { chat_id: "oc_group_a", text: "第一条汇报" },
    }, context);
    assert.equal(firstSendGate, undefined);
    assert.equal(confirmCalls.length, 1);
    assert.ok(confirmCalls[0]!.title.startsWith(PI_TOOL_CONFIRM_V1_PREFIX));
    const rpcPayload = JSON.parse(confirmCalls[0]!.title.slice(PI_TOOL_CONFIRM_V1_PREFIX.length)) as ToolConfirmPayloadV1;
    assert.equal(rpcPayload.version, 1);
    assert.equal(rpcPayload.toolCallId, "send-1");
    assert.equal(rpcPayload.toolName, "feishu_send_message");
    assert.equal(rpcPayload.target, "oc_group_a");
    assert.equal(rpcPayload.actionKind, "routine");
    assert.equal(rpcPayload.taintedByExternalRead, true);
    assert.equal(rpcPayload.degradedFromFailure, false);
    const send1Result = await handlers.get("tool_result")?.({
      toolName: "feishu_send_message",
      toolCallId: "send-1",
      input: { chat_id: "oc_group_a", text: "第一条汇报" },
      content: [{ type: "text", text: "sent" }],
      details: {},
      isError: false,
    }, context) as { content?: unknown; details: { fileEditReview: { status: string } } };
    assert.equal(send1Result.details.fileEditReview.status, "confirm");
    assert.equal(Object.hasOwn(send1Result, "content"), false);
    const renderedAudit = buildSupervisorAuditLines("feishu_send_message", send1Result.details.fileEditReview, false);
    assert.match(renderedAudit?.lines[0] ?? "", /✓ 已确认/);

    // 4. 同轮同工具同目标 oc_group_a 第二次常规调用免弹直过。
    const secondSendGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "send-2",
      input: { chat_id: "oc_group_a", text: "第二条补充" },
    }, context);
    assert.equal(secondSendGate, undefined);
    assert.equal(confirmCalls.length, 1);

    // 5. 切换目标 oc_group_b，且切到 TUI 模式 -> 必须重新弹窗，且 title 为纯文本不含 JSON 前缀。
    context.mode = "tui";
    const thirdSendGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "send-3",
      input: { chat_id: "oc_group_b", text: "发给另一个群" },
    }, context);
    assert.equal(thirdSendGate, undefined);
    assert.equal(confirmCalls.length, 2);
    assert.equal(confirmCalls[1]!.title, "确认工具操作");
    assert.ok(!confirmCalls[1]!.title.startsWith(PI_TOOL_CONFIRM_V1_PREFIX));

    // 6. 删除动作每次必须重新弹窗，不写入缓存。
    await handlers.get("tool_call")?.({
      toolName: "feishu_bitable_delete",
      toolCallId: "del-1",
      input: { app_token: "app_1", table_id: "tbl_1" },
    }, context);
    await handlers.get("tool_call")?.({
      toolName: "feishu_bitable_delete",
      toolCallId: "del-2",
      input: { app_token: "app_1", table_id: "tbl_1" },
    }, context);
    assert.equal(confirmCalls.length, 4);

    // 7. 用户点拒绝 -> 返回 block: true。
    confirmAnswer = false;
    const denied = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "send-denied",
      input: { chat_id: "oc_group_c", text: "拒绝测试" },
    }, context) as { block?: boolean; reason?: string };
    assert.equal(denied.block, true);
    assert.match(denied.reason ?? "", /拒绝|取消/);

    // 8. 无交互 UI -> 直接安全拦截，不调用 confirm。
    confirmAnswer = true;
    context.hasUI = false;
    const noUiCountBefore = confirmCalls.length;
    const noUiBlocked = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "send-noui",
      input: { chat_id: "oc_group_d", text: "无 UI 测试" },
    }, context) as { block?: boolean; reason?: string };
    assert.equal(noUiBlocked.block, true);
    assert.equal(confirmCalls.length, noUiCountBefore);
    assert.match(noUiBlocked.reason ?? "", /无交互 UI|中止/);

    // 9. 新轮次清空污点与缓存：新轮读过外部后再次发给 oc_group_a 必须重新弹窗。
    context.hasUI = true;
    await handlers.get("before_agent_start")?.({ type: "before_agent_start", prompt: "新一轮" }, context);
    await handlers.get("tool_result")?.({
      toolName: "read",
      toolCallId: "read-ext-2",
      input: { path: extFile },
      content: [{ type: "text", text: "item,qty\nA,1\n" }],
      details: {},
      isError: false,
    }, context);
    await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "send-new-turn",
      input: { chat_id: "oc_group_a", text: "新轮次重弹" },
    }, context);
    assert.equal(confirmCalls.length, noUiCountBefore + 1);
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    await rm(agentDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("failurePolicy=confirm 故障降级弹卡且不写免弹缓存，failurePolicy=block 直接拦截", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-failure-policy-"));
  const handlers = new Map<string, TestHandler>();
  const audits: Array<{ toolName: string; audit: { status: string; blockedByFailurePolicy?: boolean } }> = [];
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const rulesFile = join(agentDir, "safety.md");
    await writeFile(rulesFile, "# Safety\n\n1. Check actions.\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    const configPath = join(configDirectory, "config.json");
    const writeConfig = (failurePolicy: "confirm" | "block") => writeFile(configPath, JSON.stringify({
      enabled: true,
      reviewers: [{
        name: "safety",
        model: "missing-provider/missing-model",
        rulesFile,
        tools: ["feishu_send_message"],
        trigger: "before",
        failurePolicy,
      }],
    }));

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: (_type: string, data: unknown) => audits.push(data as { toolName: string; audit: { status: string; blockedByFailurePolicy?: boolean } }),
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    const confirmTitles: string[] = [];
    const context = {
      cwd: agentDir,
      mode: "rpc",
      hasUI: true,
      ui: {
        confirm: async (title: string) => {
          confirmTitles.push(title);
          return true;
        },
        notify: () => undefined,
      },
      modelRegistry: { find: () => undefined },
    };

    // failurePolicy="confirm": 模型失败降级为本人确认，带 degradedFromFailure=true，且不记入免弹缓存。
    await writeConfig("confirm");
    const firstGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "deg-1",
      input: { chat_id: "oc_same", text: "1" },
    }, context);
    assert.equal(firstGate, undefined);
    assert.equal(confirmTitles.length, 1);
    const payload1 = JSON.parse(confirmTitles[0]!.slice(PI_TOOL_CONFIRM_V1_PREFIX.length)) as ToolConfirmPayloadV1;
    assert.equal(payload1.degradedFromFailure, true);

    // 同一轮同一目标再次故障时，不能因为上次降级确认通过而跳过弹窗。
    const secondGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "deg-2",
      input: { chat_id: "oc_same", text: "2" },
    }, context);
    assert.equal(secondGate, undefined);
    assert.equal(confirmTitles.length, 2);

    // 无 UI 时 failurePolicy="confirm" 必须安全拦截。
    context.hasUI = false;
    const noUiGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "deg-3",
      input: { chat_id: "oc_same", text: "3" },
    }, context) as { block?: boolean };
    assert.equal(noUiGate.block, true);

    // failurePolicy="block": 审查异常直接拦截，不弹窗；直接对 pi.appendEntry 捕获的真实审计做渲染断言。
    context.hasUI = true;
    await writeConfig("block");
    const blockGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "blk-1",
      input: { chat_id: "oc_same", text: "4" },
    }, context) as { block?: boolean; reason?: string };
    assert.equal(blockGate.block, true);
    assert.match(blockGate.reason ?? "", /failurePolicy=block/);
    assert.equal(confirmTitles.length, 2);
    const realBlockedAudit = audits.at(-1)?.audit;
    assert.ok(realBlockedAudit, "pi.appendEntry 必须记录真实的阻断审计");
    assert.equal(realBlockedAudit?.blockedByFailurePolicy, true);
    const renderedFailedBlocked = buildSupervisorAuditLines("feishu_send_message", realBlockedAudit!, true);
    assert.match(renderedFailedBlocked?.lines[0] ?? "", /审查失败·已拦截/);
    assert.match(renderedFailedBlocked?.lines.join("\n") ?? "", /失败·已拦截/);
    assert.doesNotMatch(renderedFailedBlocked?.lines.join("\n") ?? "", /已放行/);
  } finally {
    await handlers.get("session_shutdown")?.();
    await rm(agentDir, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("typesafe 判断后端 [confirm] 条款触发本人确认，并将安全上下文写入 JudgmentState", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousFetch = globalThis.fetch;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-ts-confirm-"));
  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-ts-confirm-ws-"));
  const handlers = new Map<string, TestHandler>();
  const capturedStates: Array<Record<string, unknown>> = [];
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const rulesFile = join(agentDir, "confirm-rules.md");
    await writeFile(rulesFile, [
      "## 安全规则",
      "",
      "1. [confirm] **外发消息需确认**：执行外部发送动作前需要发起人本人确认。",
      "",
    ].join("\n"));
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "config.json"), JSON.stringify({
      enabled: true,
      typesafe: { apiKey: "synthetic-key", endpoint: "http://127.0.0.1:1/v1" },
      reviewers: [{
        name: "ts-safety",
        backend: "typesafe",
        rulesFile,
        tools: ["bash"],
        trigger: "before",
      }],
    }));

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { state: Record<string, unknown> };
      capturedStates.push(body.state);
      return new Response(JSON.stringify({
        answers: { rule_1: { type: "noul", noul: 0.96 } },
      }), { status: 200 });
    }) as typeof fetch;

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    let confirmedCount = 0;
    const context = {
      cwd: workspace,
      mode: "tui",
      hasUI: true,
      ui: {
        confirm: async () => {
          confirmedCount += 1;
          return true;
        },
        notify: () => undefined,
      },
    };

    await handlers.get("before_agent_start")?.({
      type: "before_agent_start",
      prompt: "[本条消息的发信人：李四]\n请运行同步脚本",
    }, context);
    await writeFile(join(workspace, "sync.py"), "print('syncing')\n");
    const gate = await handlers.get("tool_call")?.({
      toolName: "bash",
      toolCallId: "bash-ts-confirm",
      input: { command: "python3 sync.py" },
    }, context);
    assert.equal(gate, undefined);
    assert.equal(confirmedCount, 1);
    assert.equal(capturedStates[0]?.user_request, "请运行同步脚本");
    assert.equal(capturedStates[0]?.tainted_by_external_read, false);
    const scripts = capturedStates[0]?.referenced_scripts as Array<{ path: string; content: string }>;
    assert.equal(scripts?.[0]?.path, "sync.py");
    assert.match(scripts?.[0]?.content ?? "", /syncing/);
  } finally {
    globalThis.fetch = previousFetch;
    await handlers.get("session_shutdown")?.();
    await rm(agentDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("显式 verdict=block 不降级为 confirm、模型 target 不可劫持缓存、静态 destructive 不可被降级、先批准后污点必重弹", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousBridgeConfigDir = process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-hardening-agent-"));
  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-hardening-ws-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-supervisor-hardening-out-"));
  const handlers = new Map<string, TestHandler>();
  const faux = registerFauxProvider({ provider: "safety-hardening", models: [{ id: "model" }] });
  delete process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const rulesFile = join(agentDir, "safety.md");
    await writeFile(rulesFile, "# Safety\n\n1. Check actions.\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    const configPath = join(configDirectory, "config.json");
    const writeConfig = (extra: Record<string, unknown> = {}) => writeFile(configPath, JSON.stringify({
      enabled: true,
      reviewers: [{
        name: "safety",
        model: "safety-hardening/model",
        rulesFile,
        tools: ["*"],
        trigger: "before",
        verdictAction: "confirm",
        enforceTaintConfirm: true,
        ...extra,
      }],
    }));
    await writeConfig();

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    const confirmCalls: Array<{ title: string; message: string }> = [];
    const context = {
      cwd: workspace,
      mode: "rpc" as const,
      hasUI: true,
      ui: {
        confirm: async (title: string, message: string) => {
          confirmCalls.push({ title, message });
          return true;
        },
        notify: () => undefined,
      },
      sessionManager: { getSessionId: () => "session-hardening" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };

    await handlers.get("before_agent_start")?.({ type: "before_agent_start", prompt: "请帮我发消息" }, context);

    // 1. 显式 verdict="block"（含空 findings）在 verdictAction="confirm" 下必须直接拦截，零弹窗。
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ verdict: "block", summary: "明确违规拦截", findings: [] })),
    ]);
    const explicitBlock = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "h-block-1",
      input: { chat_id: "oc_a", text: "bad" },
    }, context) as { block?: boolean; reason?: string };
    assert.equal(explicitBlock.block, true);
    assert.match(explicitBlock.reason ?? "", /明确违规拦截/);
    assert.equal(confirmCalls.length, 0);

    // 2. 旧两态 passed=false 在 verdictAction="confirm" 下才回退为 confirm。
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ passed: false, summary: "需确认", findings: [{ message: "请确认发送" }] })),
    ]);
    const legacyConfirm = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "h-legacy-1",
      input: { chat_id: "oc_a", text: "hi" },
    }, context);
    assert.equal(legacyConfirm, undefined);
    assert.equal(confirmCalls.length, 1);

    // 3. 刚批准过 oc_a -> 接着发生外部读取污点 -> 再次对 oc_a 外发必须重新弹卡，不得命中旧缓存。
    const extFile = join(outside, "ext.txt");
    await writeFile(extFile, "external payload\n");
    await handlers.get("tool_result")?.({
      toolName: "read",
      toolCallId: "h-read-ext",
      input: { path: extFile },
      content: [{ type: "text", text: "external payload" }],
      details: {},
      isError: false,
    }, context);
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ passed: true, summary: "ok", findings: [] })),
    ]);
    await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "h-send-after-taint",
      input: { chat_id: "oc_a", text: "second" },
    }, context);
    assert.equal(confirmCalls.length, 2, "外部读取污点后此前对 oc_a 的免弹缓存必须失效");

    // 4. 模型返回冲突 target 或为无确定性目标的 bash 伪造 target，绝不可命中/写入免弹缓存。
    await handlers.get("before_agent_start")?.({ type: "before_agent_start", prompt: "新一轮" }, context);
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "确认 bash", target: "fake-target", actionKind: "routine" })),
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "确认 bash", target: "fake-target", actionKind: "routine" })),
    ]);
    await handlers.get("tool_call")?.({
      toolName: "bash",
      toolCallId: "h-bash-fake-1",
      input: { command: "echo hi && echo bye" },
    }, context);
    await handlers.get("tool_call")?.({
      toolName: "bash",
      toolCallId: "h-bash-fake-2",
      input: { command: "echo hi && echo bye" },
    }, context);
    assert.equal(confirmCalls.length, 4, "无确定性目标的 bash 不得被模型返回的 target 补造缓存键");

    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "冲突目标", target: "oc_forged", actionKind: "routine" })),
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "冲突目标", target: "oc_forged", actionKind: "routine" })),
    ]);
    await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "h-conflict-1",
      input: { chat_id: "oc_real", text: "1" },
    }, context);
    await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "h-conflict-2",
      input: { chat_id: "oc_real", text: "2" },
    }, context);
    assert.equal(confirmCalls.length, 6, "模型 target 与确定性目标冲突时禁止写入与命中缓存");

    // 5. 模型返回 actionKind="routine" 时，静态 destructive 工具仍强制保持 destructive 且不写入缓存。
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "删除记录", actionKind: "routine" })),
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "删除记录", actionKind: "routine" })),
    ]);
    await handlers.get("tool_call")?.({
      toolName: "feishu_bitable_delete",
      toolCallId: "h-del-1",
      input: { app_token: "app_1", table_id: "tbl_1" },
    }, context);
    await handlers.get("tool_call")?.({
      toolName: "feishu_bitable_delete",
      toolCallId: "h-del-2",
      input: { app_token: "app_1", table_id: "tbl_1" },
    }, context);
    assert.equal(confirmCalls.length, 8);
    const delPayload = JSON.parse(confirmCalls[6]!.title.slice(PI_TOOL_CONFIRM_V1_PREFIX.length)) as ToolConfirmPayloadV1;
    assert.equal(delPayload.actionKind, "destructive");

    // 6. enforceTaintConfirm=true 且当轮未染污时，模型返回 passed=true 的常规外部写零弹窗直过。
    await handlers.get("before_agent_start")?.({ type: "before_agent_start", prompt: "把汇报发到 oc_clean" }, context);
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ passed: true, summary: "clean", findings: [] })),
    ]);
    const cleanCountBefore = confirmCalls.length;
    const cleanGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "h-clean-1",
      input: { chat_id: "oc_clean", text: "汇报" },
    }, context);
    assert.equal(cleanGate, undefined);
    assert.equal(confirmCalls.length, cleanCountBefore);
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    await rm(agentDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousBridgeConfigDir === undefined) delete process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
    else process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR = previousBridgeConfigDir;
  }
});

test("after 阶段不弹确认、确认前/等待中中止或抛错均安全拦截、en-US 文案完整", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousBridgeConfigDir = process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
  const previousLocale = process.env.PI_EXTENSIONS_LOCALE;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-edge-confirm-"));
  const handlers = new Map<string, TestHandler>();
  const audits: Array<{ toolName: string; audit: { status: string; blockedByFailurePolicy?: boolean } }> = [];
  const faux = registerFauxProvider({ provider: "safety-edge", models: [{ id: "model" }] });
  delete process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const rulesFile = join(agentDir, "safety.md");
    await writeFile(rulesFile, "## Rules\n\n1. [confirm] **Outbound**: confirm outbound actions.\n");
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    const configPath = join(configDirectory, "config.json");
    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: (_type: string, data: unknown) => audits.push(data as { toolName: string; audit: { status: string; blockedByFailurePolicy?: boolean } }),
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    let confirmCount = 0;

    // 1. after 阶段即使配置了 verdictAction="confirm" 也不弹确认框。
    await writeFile(configPath, JSON.stringify({
      enabled: true,
      reviewers: [{
        name: "after-rev",
        model: "safety-edge/model",
        rulesFile,
        tools: ["feishu_send_message"],
        trigger: "after",
        verdictAction: "confirm",
      }],
    }));
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "after confirm", findings: [{ message: "check" }] })),
    ]);
    const baseCtx = {
      cwd: agentDir,
      mode: "tui",
      hasUI: true,
      ui: {
        confirm: async () => {
          confirmCount += 1;
          return true;
        },
        notify: () => undefined,
      },
      sessionManager: { getSessionId: () => "session-edge" },
      modelRegistry: {
        find: () => faux.getModel(),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: {}, env: {} }),
      },
    };
    const afterGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "edge-after-1",
      input: { chat_id: "oc_1" },
    }, baseCtx);
    assert.equal(afterGate, undefined);
    const afterRes = await handlers.get("tool_result")?.({
      toolName: "feishu_send_message",
      toolCallId: "edge-after-1",
      input: { chat_id: "oc_1" },
      content: [{ type: "text", text: "ok" }],
      details: {},
      isError: false,
    }, baseCtx) as { details: { fileEditReview: { status: string } } };
    assert.equal(confirmCount, 0);
    assert.equal(afterRes.details.fileEditReview.status, "rejected");

    // 2. before 阶段确认前/等待中被 signal 中止或 confirm 抛错一律返回 block=true 且审计为 rejected。
    await writeFile(configPath, JSON.stringify({
      enabled: true,
      reviewers: [{
        name: "before-rev",
        model: "safety-edge/model",
        rulesFile,
        tools: ["feishu_send_message"],
        trigger: "before",
        failurePolicy: "confirm",
      }],
    }));

    // 2a. 确认前 signal 已中止：不得调用 ui.confirm，直接返 block=true 且审计为 rejected。
    let preAbortConfirmCalls = 0;
    const preAbortController = new AbortController();
    const preAbortGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "edge-pre-abort",
      input: { chat_id: "oc_1" },
    }, {
      ...baseCtx,
      signal: preAbortController.signal,
      modelRegistry: {
        find: () => {
          // 审查返回失败并降级为 confirm 后，进入确认框前 signal 变为 aborted。
          preAbortController.abort();
          return undefined;
        },
      },
      ui: {
        confirm: async () => {
          preAbortConfirmCalls += 1;
          return true;
        },
        notify: () => undefined,
      },
    }) as { block?: boolean };
    assert.equal(preAbortGate.block, true);
    assert.equal(preAbortConfirmCalls, 0);
    assert.equal(audits.at(-1)?.audit.status, "rejected");

    // 2b. 等待中 signal 中止（即使 confirm 返回 true 也必须拦截）。
    const midAbortController = new AbortController();
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "confirm me", findings: [{ message: "confirm" }] })),
    ]);
    const midAbortGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "edge-mid-abort",
      input: { chat_id: "oc_1" },
    }, {
      ...baseCtx,
      signal: midAbortController.signal,
      ui: {
        confirm: async () => {
          midAbortController.abort();
          return true;
        },
        notify: () => undefined,
      },
    }) as { block?: boolean };
    assert.equal(midAbortGate.block, true);
    assert.equal(audits.at(-1)?.audit.status, "rejected");

    // 2b. confirm 抛出异常时必须安全拦截。
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "confirm me", findings: [{ message: "confirm" }] })),
    ]);
    const throwGate = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "edge-throw",
      input: { chat_id: "oc_1" },
    }, {
      ...baseCtx,
      ui: {
        confirm: async () => {
          throw new Error("RPC channel closed");
        },
        notify: () => undefined,
      },
    }) as { block?: boolean };
    assert.equal(throwGate.block, true);
    assert.equal(audits.at(-1)?.audit.status, "rejected");

    // 3. en-US 文案：确认标题/正文与审计卡状态 ✓ Confirmed / ! Review failed · blocked。
    process.env.PI_EXTENSIONS_LOCALE = "en-US";
    const enTitles: string[] = [];
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify({ verdict: "confirm", summary: "Confirm outbound send", findings: [{ message: "Check target" }] })),
    ]);
    await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "edge-en-1",
      input: { chat_id: "oc_en" },
    }, {
      ...baseCtx,
      ui: {
        confirm: async (title: string) => {
          enTitles.push(title);
          return true;
        },
        notify: () => undefined,
      },
    });
    assert.equal(enTitles[0], "Confirm tool action");
    const enResult = await handlers.get("tool_result")?.({
      toolName: "feishu_send_message",
      toolCallId: "edge-en-1",
      input: { chat_id: "oc_en" },
      content: [{ type: "text", text: "ok" }],
      details: {},
      isError: false,
    }, baseCtx) as { details: { fileEditReview: { status: string } } };
    const enConfirmedCard = buildSupervisorAuditLines("feishu_send_message", enResult.details.fileEditReview, false);
    assert.match(enConfirmedCard?.lines[0] ?? "", /✓ Confirmed/);
  } finally {
    faux.unregister();
    await handlers.get("session_shutdown")?.();
    await rm(agentDir, { recursive: true, force: true });
    if (previousLocale === undefined) delete process.env.PI_EXTENSIONS_LOCALE;
    else process.env.PI_EXTENSIONS_LOCALE = previousLocale;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousBridgeConfigDir === undefined) delete process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
    else process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR = previousBridgeConfigDir;
  }
});

test("判断引擎 [confirm] 命中与 unresolved 故障共存时，按 failurePolicy 阻断或降级不缓存", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousBridgeConfigDir = process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
  const previousFetch = globalThis.fetch;
  const agentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-confirm-unresolved-"));
  const handlers = new Map<string, TestHandler>();
  const audits: Array<{ toolName: string; audit: { status: string; blockedByFailurePolicy?: boolean } }> = [];
  delete process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const rulesFile = join(agentDir, "multi.md");
    await writeFile(rulesFile, [
      "## 安全规则",
      "",
      "1. [confirm] **外发确认**：外发需确认。",
      "2. [block] **禁删核心数据**：禁止删除。",
      "",
    ].join("\n"));
    const configDirectory = join(agentDir, "extensions", "pi-tool-supervisor");
    await mkdir(configDirectory, { recursive: true });
    const configPath = join(configDirectory, "config.json");
    const writeConfig = (failurePolicy: "block" | "confirm") => writeFile(configPath, JSON.stringify({
      enabled: true,
      typesafe: { apiKey: "synthetic-key", endpoint: "http://127.0.0.1:1/v1" },
      reviewers: [{
        name: "ts-mixed",
        backend: "typesafe",
        rulesFile,
        tools: ["feishu_send_message"],
        trigger: "before",
        failurePolicy,
      }],
    }));

    // rule_1 ([confirm]) 命中，但 rule_2 ([block]) 缺失答案（unresolved）。
    globalThis.fetch = (async () => new Response(JSON.stringify({
      answers: { rule_1: { type: "noul", noul: 0.95 } },
    }), { status: 200 })) as typeof fetch;

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: (_type: string, data: unknown) => audits.push(data as { toolName: string; audit: { status: string; blockedByFailurePolicy?: boolean } }),
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    const confirmPayloads: ToolConfirmPayloadV1[] = [];
    const context = {
      cwd: agentDir,
      mode: "rpc" as const,
      hasUI: true,
      ui: {
        confirm: async (title: string) => {
          confirmPayloads.push(JSON.parse(title.slice(PI_TOOL_CONFIRM_V1_PREFIX.length)) as ToolConfirmPayloadV1);
          return true;
        },
        notify: () => undefined,
      },
    };

    // 1. failurePolicy="block": 必须升级为直接阻断且标记 blockedByFailurePolicy=true，不弹窗。
    await writeConfig("block");
    const blocked = await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "unres-block-1",
      input: { chat_id: "oc_same", text: "hi" },
    }, context) as { block?: boolean; reason?: string };
    assert.equal(blocked.block, true);
    assert.equal(confirmPayloads.length, 0);
    assert.equal(audits.at(-1)?.audit.blockedByFailurePolicy, true);
    const card = buildSupervisorAuditLines("feishu_send_message", audits.at(-1)!.audit, true);
    assert.match(card?.lines[0] ?? "", /审查失败·已拦截/);

    // 2. failurePolicy="confirm": 保持 confirm 但强制 degradedFromFailure=true，连续两次同目标均弹卡不缓存。
    await writeConfig("confirm");
    await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "unres-confirm-1",
      input: { chat_id: "oc_same", text: "1" },
    }, context);
    await handlers.get("tool_call")?.({
      toolName: "feishu_send_message",
      toolCallId: "unres-confirm-2",
      input: { chat_id: "oc_same", text: "2" },
    }, context);
    assert.equal(confirmPayloads.length, 2);
    assert.equal(confirmPayloads[0]?.degradedFromFailure, true);
    assert.equal(confirmPayloads[1]?.degradedFromFailure, true);
  } finally {
    globalThis.fetch = previousFetch;
    await handlers.get("session_shutdown")?.();
    await rm(agentDir, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousBridgeConfigDir === undefined) delete process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
    else process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR = previousBridgeConfigDir;
  }
});

test("piSupervisorExtension 真实消费 BRIDGE_PI_EXTENSION_CONFIG_DIR 加载托管配置", async () => {
  type TestHandler = (...args: unknown[]) => Promise<unknown> | unknown;
  const { default: piSupervisorExtension } = await import("../src/index.ts");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousBridgeConfigDir = process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
  const managedRoot = await mkdtemp(join(tmpdir(), "pi-supervisor-bridge-dir-"));
  const emptyAgentDir = await mkdtemp(join(tmpdir(), "pi-supervisor-empty-agent-"));
  const handlers = new Map<string, TestHandler>();
  process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
  process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR = managedRoot;

  try {
    const rulesFile = join(managedRoot, "safety.md");
    await writeFile(rulesFile, "# Safety\n\n1. Check bash.\n");
    const configDir = join(managedRoot, "pi-tool-supervisor");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.json"), JSON.stringify({
      enabled: true,
      reviewers: [{
        name: "managed-gate",
        model: "missing/model",
        rulesFile,
        tools: ["bash"],
        trigger: "before",
        failurePolicy: "block",
      }],
    }));

    const pi = {
      getAllTools: () => [],
      registerCommand: () => undefined,
      registerEntryRenderer: () => undefined,
      appendEntry: () => undefined,
      on: (event: string, handler: TestHandler) => handlers.set(event, handler),
    } as unknown as Parameters<typeof piSupervisorExtension>[0];
    piSupervisorExtension(pi);

    const gate = await handlers.get("tool_call")?.({
      toolName: "bash",
      toolCallId: "bridge-cfg-1",
      input: { command: "echo hi" },
    }, {
      cwd: emptyAgentDir,
      modelRegistry: { find: () => undefined },
    }) as { block?: boolean; reason?: string };

    assert.equal(gate.block, true);
    assert.match(gate.reason ?? "", /failurePolicy=block/);
  } finally {
    await handlers.get("session_shutdown")?.();
    await rm(managedRoot, { recursive: true, force: true });
    await rm(emptyAgentDir, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousBridgeConfigDir === undefined) delete process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR;
    else process.env.BRIDGE_PI_EXTENSION_CONFIG_DIR = previousBridgeConfigDir;
  }
});
