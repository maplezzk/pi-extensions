import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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
import type { ModelsStoreEntry, RefreshModelsContext } from "@earendil-works/pi-ai";
import discoveryExtension from "../src/index.ts";
import { createScriptedUi, down, ENTER } from "./panel-driver.ts";

async function createRuntimeHarness(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-models-discovery-store-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(async () => {
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	const storePath = join(dir, "models-store.json");
	const modelsPath = join(dir, "models.json");
	const authPath = join(dir, "auth.json");
	const registrations = new Map<string, ProviderConfig>();
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	let runtime: ModelRuntime | undefined;
	let registry: ModelRegistry | undefined;

	return {
		dir,
		storePath,
		modelsPath,
		registrations,
		commands,
		get runtime() {
			if (!runtime) throw new Error("call start() first");
			return runtime;
		},
		get registry() {
			if (!registry) throw new Error("call start() first");
			return registry;
		},
		configure: (providers: Record<string, unknown>) =>
			writeFile(modelsPath, JSON.stringify({ providers })),
		readStoreRaw: () => readFile(storePath, "utf8"),
		readStore: async () => JSON.parse(await readFile(storePath, "utf8")) as Record<string, ModelsStoreEntry>,
		start: async () => {
			registrations.clear();
			commands.clear();
			const queued: Array<{ id: string; config: ProviderConfig }> = [];
			let boundRuntime: ModelRuntime | undefined;
			const pi = {
				registerProvider: (id: string, config: ProviderConfig) => {
					registrations.set(id, config);
					if (boundRuntime) boundRuntime.registerProvider(id, config);
					else queued.push({ id, config });
				},
				unregisterProvider: (id: string) => {
					registrations.delete(id);
					boundRuntime?.unregisterProvider(id);
				},
				registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
					commands.set(name, command);
				},
				registerEntryRenderer: () => {},
				on: () => {},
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

test("models-store.json never persists plaintext apiKey or header secrets and invalidates when they change", async (t) => {
	const h = await createRuntimeHarness(t);
	let fetchCount = 0;
	t.mock.method(globalThis, "fetch", async () => {
		fetchCount++;
		return Response.json({ data: [{ id: `model-${fetchCount}` }] });
	});

	const secretKey = "sk-super-secret-literal-key-12345";
	const secretHeader = "tok-super-secret-header-67890";
	await h.configure({
		proxy: {
			baseUrl: "https://proxy.example.com/v1",
			api: "openai-completions",
			apiKey: secretKey,
			headers: { "X-Secret-Token": secretHeader },
			discoverModels: true,
		},
	});

	await h.start();
	assert.equal(fetchCount, 0);
	const online = await h.runtime.refresh({ allowNetwork: true });
	assert.equal(online.errors.size, 0);
	assert.equal(fetchCount, 1);

	assert.equal(existsSync(join(h.dir, "extensions/pi-models-discovery/cache.json")), false);
	const rawStore = await h.readStoreRaw();
	assert.equal(rawStore.includes(secretKey), false, "plaintext apiKey must never appear in models-store.json");
	assert.equal(rawStore.includes(secretHeader), false, "plaintext header secret must never appear in models-store.json");

	const store = await h.readStore() as Record<string, ModelsStoreEntry & { discoveryFingerprint?: string }>;
	assert.match(store.proxy.discoveryFingerprint ?? "", /^pi-models-discovery:v1:[0-9a-f]{64}$/);
	assert.equal(store.proxy.etag, undefined, "must not overload ModelsStoreEntry.etag with config fingerprint");
	assert.equal(store.proxy.lastModified, undefined, "must not set pi.dev lastModified on custom discovery entries");
	assert.equal(typeof store.proxy.checkedAt, "number");

	// Fresh startup restores offline via getAvailable() (as used by `pi --list-models`).
	await h.start();
	assert.equal(fetchCount, 1);
	const available = await h.runtime.getAvailable("proxy");
	assert.deepEqual(available.map((m) => m.id), ["model-1"]);

	// Changing apiKey invalidates stored fingerprint.
	await h.configure({
		proxy: {
			baseUrl: "https://proxy.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-rotated-key",
			headers: { "X-Secret-Token": secretHeader },
			discoverModels: true,
		},
	});
	await h.start();
	assert.deepEqual(h.runtime.getModels("proxy"), [], "rotated apiKey must invalidate previous store entry");
	assert.equal(fetchCount, 1);
	await h.runtime.refresh({ allowNetwork: true });
	assert.equal(fetchCount, 2);
	assert.deepEqual(h.runtime.getModels("proxy").map((m) => m.id), ["model-2"]);

	// Changing headers also invalidates stored fingerprint.
	await h.configure({
		proxy: {
			baseUrl: "https://proxy.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-rotated-key",
			headers: { "X-Secret-Token": "tok-rotated-header" },
			discoverModels: true,
		},
	});
	await h.start();
	assert.deepEqual(h.runtime.getModels("proxy"), [], "changed headers must invalidate previous store entry");
	assert.equal(fetchCount, 2);
	await h.runtime.refresh({ allowNetwork: true });
	assert.equal(fetchCount, 3);
	assert.deepEqual(h.runtime.getModels("proxy").map((m) => m.id), ["model-3"]);
});

test("online refresh failure preserves previously stored models without corrupting models-store.json", async (t) => {
	const h = await createRuntimeHarness(t);
	let shouldFail = false;
	t.mock.method(globalThis, "fetch", async () => {
		if (shouldFail) return new Response(null, { status: 503 });
		return Response.json({ data: [{ id: "stable-model" }] });
	});

	await h.configure({
		proxy: {
			baseUrl: "https://proxy.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			discoverModels: true,
			models: [{ id: "handwritten" }],
		},
	});
	await h.start();
	await h.runtime.refresh({ allowNetwork: true });
	assert.deepEqual(h.runtime.getModels("proxy").map((m) => m.id), ["stable-model"]);

	// Fresh session where server is now down: offline restore succeeds, online phase fails while keeping stored catalog.
	shouldFail = true;
	await h.start();
	assert.deepEqual(h.runtime.getModels("proxy").map((m) => m.id), ["stable-model"]);
	const failedOnline = await h.runtime.refresh({ allowNetwork: true });
	assert.ok(failedOnline.errors.has("proxy"));
	assert.deepEqual(h.runtime.getModels("proxy").map((m) => m.id), ["stable-model"]);
	const store = await h.readStore();
	assert.deepEqual(store.proxy.models.map((m) => m.id), ["stable-model"]);
});

test("panel remove deletes provider from models.json and ModelRuntime", async (t) => {
	initTheme("dark");
	const h = await createRuntimeHarness(t);
	t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: "m1" }] }));

	await h.configure({
		foo: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			discoverModels: true,
		},
	});
	await h.start();
	await h.runtime.refresh({ allowNetwork: true });
	assert.ok((await h.readStore()).foo);

	// Root: Enter on foo; Provider page: 7x down to Remove, Enter; then root: Esc.
	const ui = createScriptedUi([[ENTER], [...down(7), ENTER], ["\u001B"]]);
	await h.commands.get("config:model-discovery")!.handler("", {
		hasUI: true,
		modelRegistry: h.registry,
		ui: {
			custom: ui.custom,
			confirm: async () => true,
			notify: () => {},
		},
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);

	const modelsJson = JSON.parse(await readFile(h.modelsPath, "utf8")) as { providers: Record<string, unknown> };
	assert.equal("foo" in modelsJson.providers, false);
	assert.deepEqual(h.runtime.getModels("foo"), []);
});

test("context.signal aborts pre-aborted and mid-flight refreshModels without persisting", async (t) => {
	const h = await createRuntimeHarness(t);
	let fetchCalls = 0;
	let capturedSignal: AbortSignal | undefined;
	let publishCalls = 0;
	let onFetchStarted: (() => void) | undefined;

	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		fetchCalls++;
		capturedSignal = init.signal ?? undefined;
		onFetchStarted?.();
		return await new Promise<Response>((_resolve, reject) => {
			init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
		});
	});

	await h.configure({
		foo: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			discoverModels: true,
		},
	});
	await h.start();
	const refreshModels = h.registrations.get("foo")!.refreshModels!;

	// 1. Pre-aborted signal must not call fetch or publish.
	const preAborted = new AbortController();
	preAborted.abort(new Error("already cancelled"));
	await assert.rejects(() => refreshModels({
		allowNetwork: true,
		signal: preAborted.signal,
		publish: async () => {
			publishCalls++;
			return true;
		},
	} as RefreshModelsContext), /already cancelled/);
	assert.equal(fetchCalls, 0);
	assert.equal(publishCalls, 0);

	// 2. Mid-flight abort must abort fetch's signal immediately and skip publish.
	const midFlight = new AbortController();
	const fetchStarted = new Promise<void>((resolve) => {
		onFetchStarted = resolve;
	});
	const pending = refreshModels({
		allowNetwork: true,
		signal: midFlight.signal,
		publish: async () => {
			publishCalls++;
			return true;
		},
	} as RefreshModelsContext);
	await fetchStarted;
	assert.equal(fetchCalls, 1);
	assert.equal(capturedSignal?.aborted, false);
	midFlight.abort(new Error("cancelled mid-flight"));
	await assert.rejects(() => pending, /cancelled mid-flight/);
	assert.equal(capturedSignal?.aborted, true, "underlying fetch signal must abort when sole caller aborts");
	assert.equal(publishCalls, 0);
	if (existsSync(h.storePath)) {
		const raw = (await h.readStoreRaw()).trim();
		const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
		assert.equal("foo" in parsed, false, "aborted refresh must not persist foo to models-store.json");
	}
});

test("ModelRuntime.refresh abort returns aborted=true with empty errors and preserves stored catalog", async (t) => {
	const h = await createRuntimeHarness(t);
	let blockFetch = false;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		if (!blockFetch) return Response.json({ data: [{ id: "cached-model" }] });
		return await new Promise<Response>((_resolve, reject) => {
			init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
		});
	});

	await h.configure({
		foo: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			discoverModels: true,
		},
	});
	await h.start();
	await h.runtime.refresh({ allowNetwork: true });
	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["cached-model"]);

	blockFetch = true;
	const controller = new AbortController();
	const refreshPromise = h.runtime.refresh({ allowNetwork: true, signal: controller.signal });
	setTimeout(() => controller.abort(), 15);
	const result = await refreshPromise;
	assert.equal(result.aborted, true);
	assert.equal(result.errors.size, 0);
	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["cached-model"]);
});

test("panel baseUrl edit rediscovers, and failing new baseUrl clears stale models to handwritten fallback", async (t) => {
	initTheme("dark");
	const h = await createRuntimeHarness(t);
	t.mock.method(globalThis, "fetch", async (url: string) => {
		if (url.startsWith("https://old.example.com")) {
			return Response.json({ data: [{ id: "old-model" }] });
		}
		return new Response(null, { status: 502 });
	});

	await h.configure({
		foo: {
			baseUrl: "https://old.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			discoverModels: true,
			models: [{ id: "handwritten-fallback" }],
		},
	});
	await h.start();
	await h.runtime.refresh({ allowNetwork: true });
	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["old-model"]);

	// Root: Enter on foo; Provider page: 2x down to baseUrl, Enter, replace with failing URL, Enter, Esc.
	const ui = createScriptedUi([
		[ENTER],
		[...down(2), ENTER, "\u0001", "\u000b", "https://broken.example.com/v1", ENTER, "\u001B"],
		["\u001B"],
	]);
	await h.commands.get("config:model-discovery")!.handler("", {
		hasUI: true,
		modelRegistry: h.registry,
		ui: { custom: ui.custom, notify: () => {} },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);

	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["handwritten-fallback"]);
});

test("panel rediscover action fetches fresh models and updates models-store.json", async (t) => {
	initTheme("dark");
	const h = await createRuntimeHarness(t);
	let version = 0;
	t.mock.method(globalThis, "fetch", async () => {
		version++;
		return Response.json({ data: [{ id: `model-v${version}` }] });
	});

	await h.configure({
		foo: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			discoverModels: true,
		},
	});
	await h.start();
	await h.runtime.refresh({ allowNetwork: true });
	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["model-v1"]);

	// Root: Enter on foo; Provider page: 6x down to Rediscover, Enter; returns to provider page -> Esc; root -> Esc.
	const ui = createScriptedUi([[ENTER], [...down(6), ENTER], ["\u001B"], ["\u001B"]]);
	await h.commands.get("config:model-discovery")!.handler("", {
		hasUI: true,
		modelRegistry: h.registry,
		ui: { custom: ui.custom, notify: () => {} },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);

	assert.equal(version, 2);
	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["model-v2"]);
	assert.deepEqual((await h.readStore()).foo.models.map((m) => m.id), ["model-v2"]);
});

test("signal aborted after fetch resolves before json parsing skips publish", async (t) => {
	const h = await createRuntimeHarness(t);
	const controller = new AbortController();
	let publishCalls = 0;

	t.mock.method(globalThis, "fetch", async () => ({
		ok: true,
		status: 200,
		json: async () => {
			controller.abort(new Error("aborted during body read"));
			return { data: [{ id: "late-model" }] };
		},
	} as unknown as Response));

	await h.configure({
		foo: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			discoverModels: true,
		},
	});
	await h.start();
	const refreshModels = h.registrations.get("foo")!.refreshModels!;

	await assert.rejects(() => refreshModels({
		allowNetwork: true,
		signal: controller.signal,
		publish: async () => {
			publishCalls++;
			return true;
		},
	} as RefreshModelsContext), /aborted during body read/);
	assert.equal(publishCalls, 0);
});

test("non-owned store entries (without discoveryFingerprint) are never restored or deleted", async (t) => {
	initTheme("dark");
	const h = await createRuntimeHarness(t);
	await h.configure({
		foo: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			discoverModels: true,
		},
	});
	// Seed an entry owned by another catalog source (uses etag/lastModified, no discoveryFingerprint).
	await writeFile(h.storePath, JSON.stringify({
		foo: {
			etag: "\"remote-catalog-etag\"",
			lastModified: Date.now(),
			checkedAt: Date.now(),
			models: [{
				id: "foreign-model",
				name: "Foreign",
				api: "openai-completions",
				provider: "foo",
				baseUrl: "https://api.example.com/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			}],
		},
	}, null, 2));

	await h.start();
	assert.deepEqual(h.runtime.getModels("foo"), [], "must not restore a store entry not owned by pi-models-discovery");

	// Removing foo from the panel must not delete the foreign store entry.
	const ui = createScriptedUi([[ENTER], [...down(7), ENTER], ["\u001B"]]);
	await h.commands.get("config:model-discovery")!.handler("", {
		hasUI: true,
		modelRegistry: h.registry,
		ui: { custom: ui.custom, confirm: async () => true, notify: () => {} },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);

	const store = await h.readStore();
	assert.equal(store.foo?.etag, "\"remote-catalog-etag\"", "must not delete foreign ModelsStore entry");
});

test("command refresh uses Pi generation safety so a superseded refresh cannot overwrite a newer credential's catalog", async (t) => {
	const h = await createRuntimeHarness(t);
	let releaseFirst!: (response: Response) => void;
	let firstStarted!: () => void;
	const firstFetchStarted = new Promise<void>((resolve) => {
		firstStarted = resolve;
	});

	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const auth = (init.headers as Record<string, string>).Authorization;
		if (auth === "Bearer sk-old") {
			firstStarted();
			return await new Promise<Response>((resolve, reject) => {
				releaseFirst = resolve;
				init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
			});
		}
		return Response.json({ data: [{ id: "new-cred-model" }] });
	});

	await h.configure({
		foo: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-old",
			discoverModels: true,
		},
	});
	await h.start();

	// 1. Start /config:model-discovery-refresh using old credential.
	const oldRefreshCmd = h.commands.get("config:model-discovery-refresh")!.handler("", {
		hasUI: true,
		modelRegistry: h.registry,
		ui: { notify: () => {} },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);
	await firstFetchStarted;

	// 2. Rotate runtime API key and complete a newer native Pi refresh while old command is in flight.
	await h.runtime.setRuntimeApiKey("foo", "sk-new");
	const newerRefresh = await h.runtime.refresh({ providers: ["foo"], allowNetwork: true });
	assert.equal(newerRefresh.errors.size, 0);
	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["new-cred-model"]);

	// 3. Even if old fetch tries to settle afterwards, Pi superseded its generation so new catalog stays intact.
	releaseFirst(Response.json({ data: [{ id: "stale-old-model" }] }));
	await oldRefreshCmd;
	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["new-cred-model"]);
});

test("hand-editing both endpoint URL and apiKey in models.json never sends the new credential to the old URL", async (t) => {
	const h = await createRuntimeHarness(t);
	const requests: Array<{ url: string; auth?: string }> = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		requests.push({ url, auth: (init.headers as Record<string, string>).Authorization });
		return Response.json({ data: [{ id: url.includes("new-host") ? "new-model" : "old-model" }] });
	});

	await h.configure({
		proxy: {
			baseUrl: "https://old-host.example.test/v1",
			api: "openai-completions",
			apiKey: "sk-old-token",
			discoverModels: true,
		},
	});
	await h.start();
	await h.runtime.refresh({ allowNetwork: true });
	assert.deepEqual(requests, [{ url: "https://old-host.example.test/v1/models", auth: "Bearer sk-old-token" }]);

	// Hand-edit models.json without /reload: change BOTH modelsUrl/baseUrl AND apiKey.
	await h.configure({
		proxy: {
			baseUrl: "https://new-host.example.test/v1",
			api: "openai-completions",
			apiKey: "sk-new-secret-token",
			discoverModels: true,
		},
	});
	await h.runtime.refresh({ allowNetwork: true });
	assert.deepEqual(requests, [
		{ url: "https://old-host.example.test/v1/models", auth: "Bearer sk-old-token" },
		{ url: "https://new-host.example.test/v1/models", auth: "Bearer sk-new-secret-token" },
	]);
	assert.equal(
		h.runtime.getModel("proxy", "new-model")?.baseUrl,
		"https://new-host.example.test/v1",
		"refreshed model inference baseUrl must match the updated models.json endpoint",
	);

	// Removing discoverModels without /reload stops sending credentials altogether.
	await h.configure({
		proxy: {
			baseUrl: "https://new-host.example.test/v1",
			api: "openai-completions",
			apiKey: "sk-never-send",
		},
	});
	await h.runtime.refresh({ allowNetwork: true });
	assert.equal(requests.length, 2, "provider without discoverModels must not send requests");
});

test("built-in openai provider with discoverModels never overwrites or deletes Pi's native store entry", async (t) => {
	const h = await createRuntimeHarness(t);
	t.mock.method(globalThis, "fetch", async (url: string) => {
		if (url.startsWith("https://proxy.example.test")) {
			return Response.json({ data: [{ id: "proxy-gpt" }] });
		}
		// Pi's built-in withRemoteCatalog (pi.dev) returns 304 Not Modified matching its native etag.
		return new Response(null, { status: 304 });
	});

	await h.configure({
		openai: {
			baseUrl: "https://proxy.example.test/v1",
			api: "openai-completions",
			apiKey: "sk-openai-proxy",
			discoverModels: true,
		},
	});
	await writeFile(h.storePath, JSON.stringify({
		openai: {
			etag: "\"pi-native-openai-etag\"",
			lastModified: Date.now() + 60_000,
			checkedAt: Date.now(),
			models: [{
				id: "gpt-native",
				name: "GPT Native",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://api.openai.com/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 16_384,
			}],
		},
	}, null, 2));

	await h.start();
	const online = await h.runtime.refresh({ providers: ["openai"], allowNetwork: true });
	assert.equal(online.errors.size, 0);
	assert.deepEqual(h.runtime.getModels("openai").map((m) => m.id), ["proxy-gpt"]);

	const store = await h.readStore();
	assert.equal(store.openai.etag, "\"pi-native-openai-etag\"", "built-in openai etag must never be overwritten");
	assert.deepEqual(store.openai.models.map((m) => m.id), ["gpt-native"], "built-in openai catalog must never be overwritten");
});

test("built-in openai provider on cold start (initially empty store) preserves Pi's freshly persisted native catalog", async (t) => {
	const h = await createRuntimeHarness(t);
	t.mock.method(globalThis, "fetch", async (url: string | URL) => {
		if (String(url).startsWith("https://proxy.example.test")) {
			return Response.json({ data: [{ id: "proxy-gpt-cold" }] });
		}
		// Simulate Pi's built-in withRemoteCatalog fetching from pi.dev on cold start.
		return new Response(JSON.stringify({
			models: [{
				id: "gpt-remote-native",
				name: "GPT Remote Native",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://api.openai.com/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 16_384,
			}],
		}), {
			status: 200,
			headers: {
				"content-type": "application/json",
				etag: "\"cold-pi-dev-etag\"",
				"last-modified": new Date(Date.now() + 60_000).toUTCString(),
			},
		});
	});

	await h.configure({
		openai: {
			baseUrl: "https://proxy.example.test/v1",
			api: "openai-completions",
			apiKey: "sk-openai-proxy",
			discoverModels: true,
		},
	});

	await h.start();
	const online = await h.runtime.refresh({ providers: ["openai"], allowNetwork: true });
	assert.equal(online.errors.size, 0);
	assert.deepEqual(h.runtime.getModels("openai").map((m) => m.id), ["proxy-gpt-cold"]);

	const store = await h.readStore();
	assert.equal(store.openai.etag, "\"cold-pi-dev-etag\"", "cold-start built-in etag must not be overwritten");
	assert.deepEqual(store.openai.models.map((m) => m.id), ["gpt-remote-native"], "cold-start built-in catalog must not be overwritten");
});

test("removing a temporary runtime API key never exposes its catalog to the static account", async (t) => {
	const h = await createRuntimeHarness(t);
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const auth = (init.headers as Record<string, string>).Authorization;
		return Response.json({ data: [{ id: auth === "Bearer sk-temp-b" ? "account-b-model" : "account-a-model" }] });
	});

	await h.configure({
		foo: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-static-a",
			discoverModels: true,
		},
	});
	await h.start();
	await h.runtime.refresh({ allowNetwork: true });
	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["account-a-model"]);

	await h.runtime.setRuntimeApiKey("foo", "sk-temp-b");
	await h.runtime.refresh({ providers: ["foo"], allowNetwork: true });
	assert.deepEqual(h.runtime.getModels("foo").map((m) => m.id), ["account-b-model"]);

	await h.runtime.removeRuntimeApiKey("foo");
	assert.equal(h.runtime.getModels("foo").some((m) => m.id === "account-b-model"), false, "account A must never see account B's catalog");
});

test("refresh command does not report false success when Pi skips online refresh", async (t) => {
	const h = await createRuntimeHarness(t);
	await h.configure({
		foo: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			discoverModels: true,
			models: [{ id: "handwritten" }],
		},
	});
	await h.start();

	// Fake a modelRegistry whose refresh() returns no errors while silently skipping refreshModels (e.g. superseded).
	const notices: Array<{ message: string; level?: string }> = [];
	await h.commands.get("config:model-discovery-refresh")!.handler("", {
		hasUI: true,
		modelRegistry: {
			getProviderAuthStatus: () => ({ configured: true, source: "models_json_key" }),
			getProviderAuth: async () => ({ auth: { apiKey: "sk-test" }, source: "models_json_key" }),
			getAll: () => h.runtime.getModels(),
			refresh: async () => ({ aborted: false, errors: new Map() }),
		},
		ui: { notify: (message: string, level?: string) => notices.push({ message, level }) },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);

	assert.ok(notices.some((n) => n.level === "warning" && n.message.includes("0/1")), "must report 0/1 when online publication did not happen");
});
