/**
 * Integration tests driven by sanitized request/response fixtures captured from real gateway endpoints.
 * Runs 100% deterministically offline with real Pi ModelRuntime, FileModelsStore, and auth.json.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	initTheme,
	ModelRegistry,
	ModelRuntime,
	type ExtensionAPI,
	type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import discoveryExtension from "../src/index.ts";
import { createScriptedUi, down, ENTER } from "./panel-driver.ts";

interface HttpFixture {
	request: {
		method: string;
		url: string;
		headers: Record<string, string>;
	};
	response: {
		status: number;
		headers: Record<string, string>;
		body: unknown;
	};
}

const gatewayModelsFixture = JSON.parse(
	readFileSync(new URL("./fixtures/gateway-a-models.json", import.meta.url), "utf8"),
) as HttpFixture;

const gatewayUnauthFixture = JSON.parse(
	readFileSync(new URL("./fixtures/gateway-a-unauth.json", import.meta.url), "utf8"),
) as HttpFixture;

async function createFixtureHarness(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-models-discovery-fixture-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(async () => {
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	const modelsPath = join(dir, "models.json");
	const authPath = join(dir, "auth.json");
	const storePath = join(dir, "models-store.json");
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	let runtime: ModelRuntime | undefined;
	let registry: ModelRegistry | undefined;

	return {
		dir,
		modelsPath,
		authPath,
		storePath,
		commands,
		handlers,
		get runtime() {
			if (!runtime) throw new Error("call start() first");
			return runtime;
		},
		get registry() {
			if (!registry) throw new Error("call start() first");
			return registry;
		},
		start: async () => {
			commands.clear();
			handlers.clear();
			const queued: Array<{ id: string; config: ProviderConfig }> = [];
			let boundRuntime: ModelRuntime | undefined;
			const pi = {
				registerProvider: (id: string, config: ProviderConfig) => {
					if (boundRuntime) boundRuntime.registerProvider(id, config);
					else queued.push({ id, config });
				},
				unregisterProvider: (id: string) => {
					boundRuntime?.unregisterProvider(id);
				},
				registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
					commands.set(name, command);
				},
				registerEntryRenderer: () => {},
				on: (event: string, fn: (...args: unknown[]) => unknown) => {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
				},
			} as unknown as ExtensionAPI;

			await discoveryExtension(pi);
			runtime = await ModelRuntime.create({
				modelsPath,
				authPath,
				modelsStorePath: storePath,
				refreshOnCreate: false,
			});
			boundRuntime = runtime;
			registry = new ModelRegistry(runtime);
			const origRefresh = runtime.refresh.bind(runtime);
			const startupRefreshes: Promise<unknown>[] = [];
			runtime.refresh = ((opts?: Parameters<ModelRuntime["refresh"]>[0]) => {
				const p = origRefresh(opts);
				startupRefreshes.push(p);
				return p;
			}) as typeof runtime.refresh;
			for (const { id, config } of queued) {
				runtime.registerProvider(id, config);
			}
			await Promise.all(startupRefreshes);
			runtime.refresh = origRefresh;
			return runtime.refresh({ allowNetwork: false });
		},
	};
}

test("replays sanitized real gateway /models fixture with auth.json, models-store.json persistence, and offline restore", async (t) => {
	const h = await createFixtureHarness(t);
	let fetchCalls = 0;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		fetchCalls++;
		assert.equal(url, gatewayModelsFixture.request.url);
		const headers = init.headers as Record<string, string>;
		if (headers.Authorization === "Bearer sk-fixture-token") {
			return new Response(JSON.stringify(gatewayModelsFixture.response.body), {
				status: gatewayModelsFixture.response.status,
				headers: gatewayModelsFixture.response.headers,
			});
		}
		return new Response(JSON.stringify(gatewayUnauthFixture.response.body), {
			status: gatewayUnauthFixture.response.status,
			headers: gatewayUnauthFixture.response.headers,
		});
	});

	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			gw: {
				baseUrl: "https://gateway-a.example.test/v1",
				api: "openai-completions",
				apiKey: "$UNSET_GATEWAY_FIXTURE_KEY",
				discoverModels: true,
			},
		},
	}));
	await writeFile(h.authPath, JSON.stringify({
		gw: { type: "api_key", key: "sk-fixture-token" },
	}));

	// Cold offline start performs 0 fetches.
	await h.start();
	assert.equal(fetchCalls, 0);
	assert.equal(h.runtime.getModels("gw").length, 0);

	// Online refresh replays the real gateway fixture and persists to models-store.json.
	const online = await h.runtime.refresh({ allowNetwork: true });
	assert.equal(online.errors.size, 0);
	assert.equal(fetchCalls, 1);

	const models = h.runtime.getModels("gw");
	assert.equal(models.length, 4);
	assert.equal(models[0].id, "opencode-zen/big-pickle");
	assert.equal(models[0].name, "Big Pickle");
	assert.equal(models[0].contextWindow, 160_000);
	assert.equal(models[0].reasoning, true);
	assert.equal(models[3].contextWindow, 262_144);

	// Secret never appears in models-store.json.
	const rawStore = await readFile(h.storePath, "utf8");
	assert.equal(rawStore.includes("sk-fixture-token"), false);

	// Warm offline start restores all 4 models via getAvailable() with 0 fetches.
	await h.start();
	assert.equal(fetchCalls, 1);
	const available = await h.runtime.getAvailable("gw");
	assert.equal(available.length, 4);
});

test("replays sanitized 401 unauthorized fixture and falls back to handwritten models", async (t) => {
	const h = await createFixtureHarness(t);
	t.mock.method(globalThis, "fetch", async () => {
		return new Response(JSON.stringify(gatewayUnauthFixture.response.body), {
			status: gatewayUnauthFixture.response.status,
			headers: gatewayUnauthFixture.response.headers,
		});
	});

	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			gw: {
				baseUrl: "https://gateway-a.example.test/v1",
				api: "openai-completions",
				apiKey: "sk-wrong-key",
				discoverModels: true,
				models: [{ id: "static-fallback" }],
			},
		},
	}));

	await h.start();
	const result = await h.runtime.refresh({ allowNetwork: true });
	assert.ok(result.errors.has("gw"));
	assert.match(result.errors.get("gw")!.message, /401/);
	assert.deepEqual(h.runtime.getModels("gw").map((m) => m.id), ["static-fallback"]);
});

test("panel add flow writes models.json, discovers fixture models, and handles initial failure cleanly", async (t) => {
	initTheme("dark");
	const h = await createFixtureHarness(t);
	let shouldFail = false;
	t.mock.method(globalThis, "fetch", async () => {
		if (shouldFail) {
			return new Response(JSON.stringify(gatewayUnauthFixture.response.body), {
				status: gatewayUnauthFixture.response.status,
				headers: gatewayUnauthFixture.response.headers,
			});
		}
		return new Response(JSON.stringify(gatewayModelsFixture.response.body), {
			status: gatewayModelsFixture.response.status,
			headers: gatewayModelsFixture.response.headers,
		});
	});

	await h.start();

	// Add first provider (succeeds): root has only "Add provider" row at index 0.
	const inputs1 = ["gw-ok", "https://gateway-a.example.test/v1", "sk-fixture-token", "Gateway OK"];
	let inputIdx1 = 0;
	const notices1: Array<{ message: string; level?: string }> = [];
	const ui1 = createScriptedUi([[ENTER], ["\u001B"]]);
	await h.commands.get("config:model-discovery")!.handler("", {
		hasUI: true,
		modelRegistry: h.registry,
		ui: {
			custom: ui1.custom,
			input: async () => inputs1[inputIdx1++],
			select: async () => "openai-completions",
			confirm: async () => false,
			notify: (message: string, level?: string) => notices1.push({ message, level }),
		},
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);

	assert.equal(h.runtime.getModels("gw-ok").length, 4);
	assert.ok(notices1.some((n) => n.level === "info" && n.message.includes("gw-ok")));

	// Add second provider (initial discovery returns 401 -> warns with firstFailed).
	shouldFail = true;
	const inputs2 = ["gw-fail", "https://gateway-a.example.test/v1", "sk-bad", ""];
	let inputIdx2 = 0;
	const notices2: Array<{ message: string; level?: string }> = [];
	// Root now has [gw-ok, Add provider] -> down(1), Enter, then Esc.
	const ui2 = createScriptedUi([[...down(1), ENTER], ["\u001B"]]);
	await h.commands.get("config:model-discovery")!.handler("", {
		hasUI: true,
		modelRegistry: h.registry,
		ui: {
			custom: ui2.custom,
			input: async () => inputs2[inputIdx2++],
			select: async () => "openai-completions",
			confirm: async () => false,
			notify: (message: string, level?: string) => notices2.push({ message, level }),
		},
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);

	assert.deepEqual(h.runtime.getModels("gw-fail"), []);
	assert.ok(notices2.some((n) => n.level === "warning" && n.message.includes("gw-fail")));
});
