import assert from "node:assert/strict";
import test from "node:test";
import { i18n } from "../src/i18n.ts";
import { createJudgeUiTool } from "../src/judge-tool.ts";
import { JUDGE_SATISFIED_THRESHOLD, judgeUi } from "../src/judge.ts";
import { normalizeConfig } from "../src/config.ts";

const spec = {
  root: "root",
  elements: {
    root: { type: "Box", props: { flexDirection: "column" }, children: ["title", "status"] },
    title: { type: "Heading", props: { text: "Deployments" }, children: [] },
    status: { type: "KeyValue", props: { label: "Status", value: "ok" }, children: [] },
  },
} as never;

const fakeDecisions = (options: { probabilities?: number[]; requests?: unknown[]; status?: number } = {}) =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    options.requests?.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
    if (options.status) return new Response("nope", { status: options.status });
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string; questions?: Record<string, unknown> };
    const probabilities = options.probabilities ?? Object.keys(body.questions ?? {}).map(() => 0.9);
    const answers = Object.fromEntries(
      Object.keys(body.questions ?? {}).map((id, index) => [
        id,
        { type: "noul", noul: probabilities[index] ?? 0.9 },
      ]),
    );
    return Response.json({
      model: body.model,
      answers,
      usage: { input_tokens: 123 },
    });
  }) as unknown as typeof globalThis.fetch;

test("judgeUi renders a spec to text and turns noul answers into verdicts", async () => {
  const requests: unknown[] = [];
  const outcome = await judgeUi({
    spec,
    requirements: ["has a title", "shows a status"],
    apiKey: "k",
    model: "pplx-decider-latest",
    endpoint: "https://api.perplexity.ai/v1/decisions",
    fetchImpl: fakeDecisions({ probabilities: [0.95, 0.4], requests }),
  });
  assert.equal(outcome.model, "pplx-decider-latest");
  assert.equal(outcome.allSatisfied, false);
  assert.equal(outcome.requirements[0]?.satisfied, true);
  assert.equal(outcome.requirements[1]?.satisfied, false);
  assert.equal(outcome.requirements[0]?.probability, 0.95);
  assert.equal(outcome.inputTokens, 123);
  const request = requests[0] as { body: { state: { ui: string }; questions: Record<string, { type: string }> } };
  assert.match(request.body.state.ui, /Deployments/);
  assert.match(request.body.state.ui, /Status: ok/);
  assert.equal(request.body.questions.req_0?.type, "noul");
  assert.ok(outcome.requirements[1]!.probability < JUDGE_SATISFIED_THRESHOLD);
});

test("judgeUi rejects missing requirements or UI input", async () => {
  await assert.rejects(
    () =>
      judgeUi({
        artifact: "x",
        requirements: [],
        apiKey: "k",
        model: "m",
        endpoint: "https://example.test/decisions",
      }),
    /No requirements/,
  );
  await assert.rejects(
    () =>
      judgeUi({
        requirements: ["x"],
        apiKey: "k",
        model: "m",
        endpoint: "https://example.test/decisions",
      }),
    /Provide either artifact text or a spec/,
  );
});

test("a failed decision makes exactly one request even when the server returns 500", async () => {
  const requests: unknown[] = [];
  await assert.rejects(
    () =>
      judgeUi({
        artifact: "x",
        requirements: ["x"],
        apiKey: "k",
        model: "m",
        endpoint: "https://example.test/decisions",
        fetchImpl: fakeDecisions({ status: 500, requests }),
      }),
    /Decision request failed \(HTTP 500\)/,
  );
  assert.equal(requests.length, 1);
});

test("judge_ui tool uses the escalation model without requiring the experimental composer", async () => {
  const config = normalizeConfig({
    enabled: true,
    composition: {
      enabled: true,
      provider: "typesafe",
      model: "pplx-decider-flash-latest",
      escalateModel: "pplx-decider-latest",
      apiKeyEnv: "JUDGE_TEST_KEY",
      endpoint: "https://api.perplexity.ai/v1/decisions",
    },
  });
  const tool = createJudgeUiTool({
    getConfig: () => config,
  });
  process.env.JUDGE_TEST_KEY = "k";
  const originalFetch = globalThis.fetch;
  const requests: unknown[] = [];
  globalThis.fetch = fakeDecisions({ probabilities: [0.8], requests }) as typeof globalThis.fetch;
  try {
    const result = await tool.execute(
      "call-1",
      { artifact: "Status: ok", requirements: ["shows a status"] },
      undefined,
      undefined,
      {} as never,
    );
    assert.equal(result.details.allSatisfied, true);
    assert.equal(result.details.model, "pplx-decider-latest");
    const request = requests[0] as { body: { model: string } };
    assert.equal(request.body.model, "pplx-decider-latest");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.JUDGE_TEST_KEY;
  }
});

test("invalid specs fail before any decision request", async () => {
  const requests: unknown[] = [];
  for (const invalid of [
    42, {}, { root: "missing", elements: {} }, { root: "a", elements: { a: null } },
    { root: "a", elements: { a: { type: "Text", props: { text: "  " }, children: [] } } },
    { root: "a", elements: { a: { type: "Box", props: {}, children: ["missing"] } } },
  ]) {
    await assert.rejects(judgeUi({
      spec: invalid, requirements: ["title"], apiKey: "k", model: "m",
      endpoint: "https://example.test", fetchImpl: fakeDecisions({ requests }),
    }), { message: i18n.t("judgeInvalidSpec") });
  }
  assert.equal(requests.length, 0);
});

test("judge_ui is opt-in and refuses unavailable transports without a request", async () => {
  const requests: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fakeDecisions({ requests });
  try {
    for (const [enabled, compositionEnabled, provider, reason] of [
      [false, true, "typesafe", "judgeDisabled"],
      [true, false, "typesafe", "judgeDisabled"],
      [true, true, "gateway", "judgeUnsupportedProvider"],
      [true, true, "typesafe", "judgeMissingKey"],
    ] as const) {
      const config = normalizeConfig({
        enabled, composition: { enabled: compositionEnabled, provider, apiKeyEnv: "PI_GEN_UI_ABSENT_TEST_KEY" },
      });
      const tool = createJudgeUiTool({ getConfig: () => config });
      const guidance = tool.promptGuidelines?.join(" ") ?? "";
      assert.match(guidance, /explicitly requests|用户明确要求/);
      assert.match(guidance, /do not retry|不要重试/i);
      const result = await tool.execute("check", { artifact: "x", requirements: ["title"] }, undefined, undefined, {} as never);
      assert.match(result.details.error ?? "", /\bjudge_ui\b/);
      assert.equal(result.details.error, i18n.t(reason));
    }
    assert.equal(requests.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
