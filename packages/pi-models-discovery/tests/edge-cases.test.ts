/**
 * Focused unit and branch-coverage tests for pi-models-discovery error paths,
 * JSONC parsing, env interpolation, command guards, and session_start notice flushing.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import discoveryExtension, { buildModel, providerFingerprint, sanitizeUrlForNotice } from "../src/index.ts";
import { createScriptedUi, down, ENTER } from "./panel-driver.ts";

async function createEdgeHarness(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-models-discovery-edge-"));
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
	const registrations = new Map<string, ProviderConfig>();
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();

	const load = async () => {
		registrations.clear();
		commands.clear();
		handlers.clear();
		const pi = {
			registerProvider: (id: string, config: ProviderConfig) => registrations.set(id, config),
			unregisterProvider: (id: string) => registrations.delete(id),
			registerCommand: (name: string, cmd: Parameters<ExtensionAPI["registerCommand"]>[1]) => commands.set(name, cmd),
			registerEntryRenderer: () => {},
			on: (event: string, fn: (...args: unknown[]) => unknown) => {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
		} as unknown as ExtensionAPI;
		await discoveryExtension(pi);
		return { pi };
	};

	return { dir, modelsPath, authPath, storePath, registrations, commands, handlers, load };
}

test("JSONC comments and trailing commas in models.json are parsed cleanly", async (t) => {
	const h = await createEdgeHarness(t);
	await writeFile(h.modelsPath, `{
		// top-level comment
		"providers": {
			"jsonc": {
				"baseUrl": "https://example.test/v1", // inline comment with // in string preserved
				"api": "openai-completions",
				"discoverModels": true,
			},
		},
	}`);
	await h.load();
	assert.ok(h.registrations.has("jsonc"));
	assert.equal(h.registrations.get("jsonc")!.baseUrl, "https://example.test/v1");
});

test("invalid models.json, unreadable models.json, and missing baseUrl/api flush warnings on session_start", async (t) => {
	const h = await createEdgeHarness(t);

	// 1. Parse error in models.json
	await writeFile(h.modelsPath, "{ broken json");
	await h.load();
	const parseNotices: Array<{ message: string; level?: string }> = [];
	for (const fn of h.handlers.get("session_start") ?? []) {
		fn({}, { hasUI: true, ui: { notify: (message: string, level?: string) => parseNotices.push({ message, level }) } });
	}
	assert.equal(parseNotices.length, 1);
	assert.equal(parseNotices[0].level, "warning");

	// Command handlers also report parse error and respect hasUI: false.
	const cmdNotices: Array<{ message: string; level?: string }> = [];
	for (const cmdName of ["config:model-discovery", "config:model-discovery-refresh"]) {
		const before = cmdNotices.length;
		await h.commands.get(cmdName)!.handler("", {
			hasUI: false,
			ui: { notify: (message: string, level?: string) => cmdNotices.push({ message, level }) },
		} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);
		assert.equal(cmdNotices.length, before, `${cmdName} must noop when hasUI is false`);
		await h.commands.get(cmdName)!.handler("", {
			hasUI: true,
			ui: { notify: (message: string, level?: string) => cmdNotices.push({ message, level }) },
		} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);
	}
	assert.equal(cmdNotices.length, 2);
	assert.ok(cmdNotices.every((n) => n.level === "error"));

	// 2. Missing baseUrl and missing api warnings
	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			noUrl: { api: "openai-completions", discoverModels: true },
			noApi: { baseUrl: "https://example.test/v1", discoverModels: true },
		},
	}));
	await h.load();
	assert.equal(h.registrations.size, 0);
	const missingNotices: Array<{ message: string; level?: string }> = [];
	for (const fn of h.handlers.get("session_start") ?? []) {
		fn({}, { hasUI: true, ui: { notify: (message: string, level?: string) => missingNotices.push({ message, level }) } });
	}
	assert.equal(missingNotices.length, 2);
	assert.ok(missingNotices.some((n) => n.message.includes("baseUrl")));
	assert.ok(missingNotices.some((n) => n.message.includes("api")));

	// 3. Unreadable models.json (directory instead of file)
	await rm(h.modelsPath, { force: true });
	await mkdir(h.modelsPath);
	await h.load();
	const readNotices: Array<{ message: string; level?: string }> = [];
	for (const fn of h.handlers.get("session_start") ?? []) {
		fn({}, { hasUI: true, ui: { notify: (message: string, level?: string) => readNotices.push({ message, level }) } });
	}
	assert.equal(readNotices.length, 1);
	assert.equal(readNotices[0].level, "warning");
});

test("refresh command reports empty when no discoverModels providers exist", async (t) => {
	const h = await createEdgeHarness(t);
	await writeFile(h.modelsPath, JSON.stringify({ providers: { plain: { baseUrl: "https://a.test/v1", api: "openai-completions" } } }));
	await h.load();
	const notices: Array<{ message: string; level?: string }> = [];
	await h.commands.get("config:model-discovery-refresh")!.handler("", {
		hasUI: true,
		ui: { notify: (message: string, level?: string) => notices.push({ message, level }) },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].level, "info");
});

test("env escapes ($$ and $!), skipped headers, lowercase authorization override, bare array responses, and fetch errors", async (t) => {
	const h = await createEdgeHarness(t);
	const seenHeaders: Array<Record<string, string>> = [];
	let mode: "array" | "empty" | "invalidJson" | "networkError" = "array";

	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		seenHeaders.push(init.headers as Record<string, string>);
		if (mode === "networkError") throw new Error("ECONNREFUSED");
		if (mode === "invalidJson") return new Response("not-json", { status: 200 });
		if (mode === "empty") return Response.json({ data: [] });
		// Bare JSON array response (no wrapping { data: [...] })
		return Response.json([{ id: "bare-1" }, { noId: true }]);
	});

	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			p: {
				baseUrl: "https://example.test/v1",
				api: "openai-completions",
				apiKey: "$$lit-$!bang",
				headers: {
					authorization: "Bearer stale-lower",
					"X-Good": "ok-$$1",
					"X-Cmd": "!echo nope",
					"X-Missing": "$TOTALLY_UNSET_HEADER_VAR",
				},
				discoverModels: true,
			},
		},
	}));
	await h.load();
	const refreshModels = h.registrations.get("p")!.refreshModels!;

	// Bare array succeeds, $$ and $! unescaped, lowercase authorization replaced, bad headers skipped with warnings.
	const models = await refreshModels({
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async () => true,
	} as RefreshModelsContext);
	assert.deepEqual(models.map((m) => m.id), ["bare-1"]);
	assert.deepEqual(seenHeaders[0], {
		"X-Good": "ok-$1",
		Authorization: "Bearer $lit-!bang",
	});
	const headerNotices: Array<{ message: string; level?: string }> = [];
	for (const fn of h.handlers.get("session_start") ?? []) {
		fn({}, { hasUI: true, ui: { notify: (message: string, level?: string) => headerNotices.push({ message, level }) } });
	}
	assert.equal(headerNotices.length, 2, "two invalid headers should emit headerSkipped warnings");

	// Empty model list rejects.
	mode = "empty";
	await assert.rejects(() => refreshModels({
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async () => true,
	} as RefreshModelsContext));

	// Invalid JSON body rejects.
	mode = "invalidJson";
	await assert.rejects(() => refreshModels({
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async () => true,
	} as RefreshModelsContext));

	// Network error rejects.
	mode = "networkError";
	await assert.rejects(() => refreshModels({
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async () => true,
	} as RefreshModelsContext), /ECONNREFUSED/);
});

test("!command apiKey is resolved by Pi Core on refresh command, rejected when passed unresolved, and overridden by runtime key", async (t) => {
	const h = await createEdgeHarness(t);
	let fetchCalls = 0;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		fetchCalls++;
		return Response.json({ data: [{ id: (init.headers as Record<string, string>).Authorization ?? "none" }] });
	});

	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			cmd: {
				baseUrl: "https://example.test/v1",
				api: "openai-completions",
				apiKey: "!echo resolved-from-cmd",
				discoverModels: true,
			},
		},
	}));

	const queued: Array<{ id: string; config: ProviderConfig }> = [];
	let boundRuntime: ModelRuntime | undefined;
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	await discoveryExtension({
		registerProvider: (id: string, config: ProviderConfig) => {
			if (boundRuntime) boundRuntime.registerProvider(id, config);
			else queued.push({ id, config });
		},
		unregisterProvider: (id: string) => boundRuntime?.unregisterProvider(id),
		registerCommand: (name: string, cmd: Parameters<ExtensionAPI["registerCommand"]>[1]) => commands.set(name, cmd),
		registerEntryRenderer: () => {},
		on: () => {},
	} as unknown as ExtensionAPI);

	const runtime = await ModelRuntime.create({
		modelsPath: h.modelsPath,
		authPath: h.authPath,
		modelsStorePath: h.storePath,
		refreshOnCreate: false,
	});
	boundRuntime = runtime;
	const registry = new ModelRegistry(runtime);
	const origRefresh = runtime.refresh.bind(runtime);
	const pending: Promise<unknown>[] = [];
	runtime.refresh = ((opts?: Parameters<ModelRuntime["refresh"]>[0]) => {
		const p = origRefresh(opts);
		pending.push(p);
		return p;
	}) as typeof runtime.refresh;
	for (const { id, config } of queued) runtime.registerProvider(id, config);
	await Promise.all(pending);
	runtime.refresh = origRefresh;
	await runtime.refresh({ allowNetwork: false });

	// 1. Direct refreshModels with an unresolved !command credential rejects without calling fetch.
	await assert.rejects(() => queued[0].config.refreshModels!({
		allowNetwork: true,
		credential: { type: "api_key", key: "!echo never-execute" },
		signal: new AbortController().signal,
		publish: async () => true,
	} as RefreshModelsContext));
	assert.equal(fetchCalls, 0);

	// 2. Refresh command delegates to Pi Core, which resolves !command natively.
	await commands.get("config:model-discovery-refresh")!.handler("", {
		hasUI: true,
		modelRegistry: registry,
		ui: { notify: () => {} },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);
	assert.equal(fetchCalls, 1);
	assert.equal(runtime.getModels("cmd")[0]?.id, "Bearer resolved-from-cmd");

	// 2b. Offline restore (allowNetwork: false on a fresh runtime) restores the persisted !command catalog with 0 fetches.
	const offlineQueued: Array<{ id: string; config: ProviderConfig }> = [];
	await discoveryExtension({
		registerProvider: (id: string, config: ProviderConfig) => offlineQueued.push({ id, config }),
		unregisterProvider: () => {},
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		on: () => {},
	} as unknown as ExtensionAPI);
	const offlineRuntime = await ModelRuntime.create({
		modelsPath: h.modelsPath,
		authPath: h.authPath,
		modelsStorePath: h.storePath,
		refreshOnCreate: false,
	});
	const origOfflineRefresh = offlineRuntime.refresh.bind(offlineRuntime);
	const offlinePending: Promise<unknown>[] = [];
	offlineRuntime.refresh = ((opts?: Parameters<ModelRuntime["refresh"]>[0]) => {
		const p = origOfflineRefresh(opts);
		offlinePending.push(p);
		return p;
	}) as typeof offlineRuntime.refresh;
	for (const { id, config } of offlineQueued) offlineRuntime.registerProvider(id, config);
	await Promise.all(offlinePending);
	offlineRuntime.refresh = origOfflineRefresh;
	await offlineRuntime.refresh({ allowNetwork: false });
	assert.equal(fetchCalls, 1, "offline restore for models.json !command must not make network requests");
	assert.equal(offlineRuntime.getModels("cmd")[0]?.id, "Bearer resolved-from-cmd");

	// 2c. Changing the !command string in models.json invalidates the stored offline entry.
	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			cmd: {
				baseUrl: "https://example.test/v1",
				api: "openai-completions",
				apiKey: "!echo different-cmd",
				discoverModels: true,
			},
		},
	}));
	await offlineRuntime.refresh({ allowNetwork: false });
	assert.deepEqual(offlineRuntime.getModels("cmd"), [], "changed !command must invalidate stored offline entry");

	// Restore original !command before testing runtime override.
	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			cmd: {
				baseUrl: "https://example.test/v1",
				api: "openai-completions",
				apiKey: "!echo resolved-from-cmd",
				discoverModels: true,
			},
		},
	}));

	// 3. Setting a runtime API key overrides !command in models.json directly and stays isolated after removal.
	await runtime.setRuntimeApiKey("cmd", "sk-runtime");
	await commands.get("config:model-discovery-refresh")!.handler("", {
		hasUI: true,
		modelRegistry: registry,
		ui: { notify: () => {} },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);
	assert.equal(fetchCalls, 2);
	assert.equal(runtime.getModels("cmd")[0]?.id, "Bearer sk-runtime");
	await runtime.removeRuntimeApiKey("cmd");
	assert.equal(runtime.getModels("cmd").some((m) => m.id === "Bearer sk-runtime"), false, "runtime key catalog must not leak back to !command");

	// 4. Failing !command in models.json redacts the shell command arguments in refresh notices.
	await runtime.removeRuntimeApiKey("cmd");
	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			cmd: {
				baseUrl: "https://example.test/v1",
				api: "openai-completions",
				apiKey: "!false --secret-flag=super-secret-arg",
				discoverModels: true,
			},
		},
	}));
	const failNotices: Array<{ message: string; level?: string }> = [];
	await commands.get("config:model-discovery-refresh")!.handler("", {
		hasUI: true,
		modelRegistry: registry,
		ui: { notify: (message: string, level?: string) => failNotices.push({ message, level }) },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);
	assert.ok(failNotices.some((n) => n.level === "warning" && n.message.includes("cmd")));
	assert.equal(failNotices.some((n) => n.message.includes("super-secret-arg")), false, "failed shell command args must be redacted");
});

test("sensitive URL credentials and query params are redacted in error notices", async (t) => {
	assert.equal(
		sanitizeUrlForNotice("https://alice:topsecret@gw.example.test/models?api_key=sk-123&token=abc&region=us"),
		"https://%5BREDACTED%5D:%5BREDACTED%5D@gw.example.test/models?api_key=%5BREDACTED%5D&token=%5BREDACTED%5D&region=us",
	);
	assert.equal(sanitizeUrlForNotice("not a url"), "not a url");

	const h = await createEdgeHarness(t);
	t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			q: {
				baseUrl: "https://gw.example.test/v1",
				modelsUrl: "https://user:pass99@gw.example.test/v1/models?api_key=secret_q_key&region=eu",
				api: "openai-completions",
				discoverModels: true,
			},
		},
	}));
	await h.load();
	let errorMessage = "";
	try {
		await h.registrations.get("q")!.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		} as RefreshModelsContext);
	} catch (err) {
		errorMessage = err instanceof Error ? err.message : String(err);
	}
	assert.match(errorMessage, /401/);
	assert.equal(errorMessage.includes("pass99"), false, "URL password must be redacted");
	assert.equal(errorMessage.includes("secret_q_key"), false, "sensitive query param must be redacted");
	assert.equal(errorMessage.includes("region=eu"), true, "non-sensitive query param remains visible");

	// Real native Node fetch rejection on embedded credentials must also redact the echoed URL in error.message.
	t.mock.restoreAll();
	let nativeFetchErr = "";
	try {
		await h.registrations.get("q")!.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		} as RefreshModelsContext);
	} catch (err) {
		nativeFetchErr = err instanceof Error ? err.message : String(err);
	}
	assert.ok(nativeFetchErr.length > 0);
	assert.equal(nativeFetchErr.includes("pass99"), false, "native fetch error must not leak URL password");
	assert.equal(nativeFetchErr.includes("secret_q_key"), false, "native fetch error must not leak sensitive query param");

	// Native Node fetch rejection on invalid multiline Authorization header must also redact the bearer token.
	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			badHeader: {
				baseUrl: "https://gw.example.test/v1",
				api: "openai-completions",
				apiKey: "sk-multiline-part1\nsk-multiline-part2",
				discoverModels: true,
			},
		},
	}));
	await h.load();
	let multilineErr = "";
	try {
		await h.registrations.get("badHeader")!.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		} as RefreshModelsContext);
	} catch (err) {
		multilineErr = err instanceof Error ? err.message : String(err);
	}
	assert.ok(multilineErr.length > 0);
	assert.equal(multilineErr.includes("sk-multiline-part1"), false, "native fetch error must not leak multiline bearer token");
	assert.equal(multilineErr.includes("sk-multiline-part2"), false, "native fetch error must not leak multiline bearer token");
});

test("panel edit clears optional fields (name, apiKey, modelApis) and reports error when provider vanishes from models.json", async (t) => {
	initTheme("dark");
	const h = await createEdgeHarness(t);
	t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: "m1" }] }));

	await writeFile(h.modelsPath, JSON.stringify({
		providers: {
			p: {
				baseUrl: "https://example.test/v1",
				api: "openai-completions",
				apiKey: "sk-key",
				name: "Display",
				modelApis: { m1: "openai-responses" },
				discoverModels: true,
			},
		},
	}));
	await h.load();

	// Edit name to empty (row 1), apiKey to empty (row 5), and change api via SelectList (row 3 -> down 1 -> Enter).
	const ui = createScriptedUi([
		[ENTER],
		[
			...down(1), ENTER, "\u0001", "\u000b", ENTER,
			...down(2), ENTER, ...down(1), ENTER,
			...down(2), ENTER, "\u0001", "\u000b", ENTER,
			"\u001B",
		],
		["\u001B"],
	]);
	await h.commands.get("config:model-discovery")!.handler("", {
		hasUI: true,
		ui: { custom: ui.custom, confirm: async () => false, notify: () => {} },
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);

	const saved = JSON.parse(await readFile(h.modelsPath, "utf8")) as { providers: Record<string, Record<string, unknown>> };
	assert.equal(saved.providers.p.name, undefined);
	assert.equal(saved.providers.p.apiKey, undefined);
	assert.equal(saved.providers.p.api, "anthropic-messages");

	// Also verify missing-provider persist error is surfaced via notify instead of throwing.
	const errorNotices: Array<{ message: string; level?: string }> = [];
	const uiVanished = createScriptedUi([
		[ENTER],
		[" ", "\u001B"],
		["\u001B"],
	]);
	let customCount = 0;
	await h.commands.get("config:model-discovery")!.handler("", {
		hasUI: true,
		ui: {
			custom: async (factory: unknown) => {
				customCount++;
				if (customCount === 2) {
					// Delete provider from models.json while panel is open.
					await writeFile(h.modelsPath, JSON.stringify({ providers: {} }));
				}
				return uiVanished.custom(factory);
			},
			notify: (message: string, level?: string) => errorNotices.push({ message, level }),
		},
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);
	assert.ok(errorNotices.some((n) => n.level === "error"));
});

test("providerFingerprint is deterministic regardless of header/compat key order", () => {
	const a = providerFingerprint({
		id: "fp-test",
		baseUrl: "https://example.test/v1",
		api: "openai-completions",
		headers: { b: "2", a: "1" },
		compat: { z: true, nested: { y: 2, x: 1 } },
	});
	const b = providerFingerprint({
		id: "fp-test",
		baseUrl: "https://example.test/v1",
		api: "openai-completions",
		headers: { a: "1", b: "2" },
		compat: { nested: { x: 1, y: 2 }, z: true },
	});
	assert.equal(a, b);
	assert.equal(buildModel({ id: "x" }).name, "x");
});
