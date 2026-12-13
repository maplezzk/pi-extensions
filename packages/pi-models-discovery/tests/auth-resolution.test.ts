import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	ModelRegistry,
	ModelRuntime,
	type ExtensionAPI,
	type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import discoveryExtension from "../src/index.ts";

async function createAuthHarness(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-models-discovery-auth-"));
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
	let runtime: ModelRuntime | undefined;
	let registry: ModelRegistry | undefined;

	return {
		dir,
		modelsPath,
		authPath,
		storePath,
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
		configureModels: (providers: Record<string, unknown>) =>
			writeFile(modelsPath, JSON.stringify({ providers })),
		configureAuth: (credentials: Record<string, unknown>) =>
			writeFile(authPath, JSON.stringify(credentials, null, 2)),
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
		runRefreshCommand: async (options?: { withRegistry?: boolean }) => {
			const notices: Array<{ message: string; level?: string }> = [];
			await commands.get("config:model-discovery-refresh")!.handler("", {
				hasUI: true,
				...(options?.withRegistry === false ? {} : { modelRegistry: registry }),
				ui: {
					notify: (message: string, level?: string) => notices.push({ message, level }),
				},
			} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]);
			return notices;
		},
	};
}

test("auth.json api_key overrides unset $ENV_VAR in models.json across refreshModels and refresh command", async (t) => {
	const h = await createAuthHarness(t);
	const prev = process.env.MAGPIE_UNSET_TEST_KEY;
	delete process.env.MAGPIE_UNSET_TEST_KEY;
	t.after(() => {
		if (prev === undefined) delete process.env.MAGPIE_UNSET_TEST_KEY;
		else process.env.MAGPIE_UNSET_TEST_KEY = prev;
	});

	const seenAuthHeaders: Array<string | undefined> = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const headers = init.headers as Record<string, string>;
		seenAuthHeaders.push(headers.Authorization);
		return Response.json({ data: [{ id: "magpie-model" }] });
	});

	await h.configureModels({
		magpie: {
			baseUrl: "https://magpie.example.test/v1",
			api: "openai-completions",
			apiKey: "$MAGPIE_UNSET_TEST_KEY",
			discoverModels: true,
		},
	});
	await h.configureAuth({
		magpie: { type: "api_key", key: "sk-auth-json-secret" },
	});

	await h.start();
	const online = await h.runtime.refresh({ allowNetwork: true });
	assert.equal(online.errors.size, 0);
	assert.deepEqual(h.runtime.getModels("magpie").map((m) => m.id), ["magpie-model"]);

	// Also works via /config:model-discovery-refresh with and without modelRegistry.
	await h.runRefreshCommand({ withRegistry: true });
	await h.runRefreshCommand({ withRegistry: false });

	assert.deepEqual(seenAuthHeaders, [
		"Bearer sk-auth-json-secret",
		"Bearer sk-auth-json-secret",
		"Bearer sk-auth-json-secret",
	]);

	// Verify plaintext auth.json key never leaks into models-store.json.
	const rawStore = await readFile(h.storePath, "utf8");
	assert.equal(rawStore.includes("sk-auth-json-secret"), false);
});

test("auth.json api_key works when models.json omits apiKey and makes models available", async (t) => {
	const h = await createAuthHarness(t);
	const seenAuthHeaders: Array<string | undefined> = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		seenAuthHeaders.push((init.headers as Record<string, string>).Authorization);
		return Response.json({ data: [{ id: "auth-only-model" }] });
	});

	await h.configureModels({
		gateway: {
			baseUrl: "https://gateway.example.test/v1",
			api: "openai-completions",
			discoverModels: true,
		},
	});
	await h.configureAuth({
		gateway: { type: "api_key", key: "sk-stored-only" },
	});

	await h.start();
	const online = await h.runtime.refresh({ allowNetwork: true });
	assert.equal(online.errors.size, 0);
	assert.deepEqual(seenAuthHeaders, ["Bearer sk-stored-only"]);
	assert.deepEqual((await h.runtime.getAvailable("gateway")).map((m) => m.id), ["auth-only-model"]);
});

test("auth.json api_key supports env interpolation and rejects !command without executing it", async (t) => {
	const h = await createAuthHarness(t);
	const prev = process.env.AUTH_JSON_INTERP_KEY;
	process.env.AUTH_JSON_INTERP_KEY = "sk-from-process-env";
	t.after(() => {
		if (prev === undefined) delete process.env.AUTH_JSON_INTERP_KEY;
		else process.env.AUTH_JSON_INTERP_KEY = prev;
	});

	const seenHeaders: Array<Record<string, string>> = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		seenHeaders.push(init.headers as Record<string, string>);
		return Response.json({ data: [{ id: "m1" }] });
	});

	await h.configureModels({
		envProvider: {
			baseUrl: "https://env.example.test/v1",
			api: "openai-completions",
			headers: { "X-Region": "$CRED_REGION" },
			discoverModels: true,
		},
		cmdProvider: {
			baseUrl: "https://cmd.example.test/v1",
			api: "openai-completions",
			discoverModels: true,
		},
	});
	await h.configureAuth({
		envProvider: {
			type: "api_key",
			key: "${AUTH_JSON_INTERP_KEY}",
			env: { CRED_REGION: "ap-east" },
		},
		cmdProvider: {
			type: "api_key",
			key: "!echo should-never-run",
		},
	});

	await h.start();
	const notices = await h.runRefreshCommand();
	assert.equal(seenHeaders.length, 1);
	assert.deepEqual(seenHeaders[0], {
		"X-Region": "ap-east",
		Authorization: "Bearer sk-from-process-env",
	});
	assert.equal(h.runtime.getModels("envProvider")[0]?.id, "m1");
	assert.deepEqual(h.runtime.getModels("cmdProvider"), []);
	assert.ok(notices.some((n) => n.level === "warning" && n.message.includes("cmdProvider")));
});

test("auth.json oauth access token is used in refresh command and direct refreshModels", async (t) => {
	const h = await createAuthHarness(t);
	const seenAuthHeaders: Array<string | undefined> = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		seenAuthHeaders.push((init.headers as Record<string, string>).Authorization);
		return Response.json({ data: [{ id: "oauth-model" }] });
	});

	await h.configureModels({
		sso: {
			baseUrl: "https://sso.example.test/v1",
			api: "openai-completions",
			apiKey: "$UNSET_SSO_FALLBACK",
			discoverModels: true,
		},
	});
	await h.configureAuth({
		sso: {
			type: "oauth",
			access: "oauth-access-token-123",
			refresh: "oauth-refresh-token-456",
			expires: Date.now() + 3_600_000,
		},
	});

	await h.start();
	await h.runRefreshCommand();
	assert.deepEqual(seenAuthHeaders, ["Bearer oauth-access-token-123"]);
	assert.deepEqual(h.runtime.getModels("sso").map((m) => m.id), ["oauth-model"]);

	// Direct refreshModels with context.credential (as supplied by Pi after OAuth refresh).
	const refreshModels = h.registrations.get("sso")!.refreshModels!;
	const refreshed = await refreshModels({
		allowNetwork: true,
		credential: {
			type: "oauth",
			access: "oauth-refreshed-access-999",
			refresh: "oauth-refresh-token-456",
			expires: Date.now() + 7_200_000,
		},
		signal: new AbortController().signal,
		publish: async () => true,
	} as RefreshModelsContext);
	assert.deepEqual(refreshed.map((m) => m.id), ["oauth-model"]);
	assert.equal(seenAuthHeaders[1], "Bearer oauth-refreshed-access-999");

	const rawStore = await readFile(h.storePath, "utf8");
	assert.equal(rawStore.includes("oauth-access-token-123"), false);
	assert.equal(rawStore.includes("oauth-refresh-token-456"), false);
});

test("falls back to models.json apiKey when auth.json has no entry for provider", async (t) => {
	const h = await createAuthHarness(t);
	const prev = process.env.MODELS_JSON_FALLBACK_KEY;
	process.env.MODELS_JSON_FALLBACK_KEY = "sk-models-json-env";
	t.after(() => {
		if (prev === undefined) delete process.env.MODELS_JSON_FALLBACK_KEY;
		else process.env.MODELS_JSON_FALLBACK_KEY = prev;
	});

	const seenAuthHeaders: Array<string | undefined> = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		seenAuthHeaders.push((init.headers as Record<string, string>).Authorization);
		return Response.json({ data: [{ id: "fallback-model" }] });
	});

	await h.configureModels({
		fallback: {
			baseUrl: "https://fallback.example.test/v1",
			api: "openai-completions",
			apiKey: "$MODELS_JSON_FALLBACK_KEY",
			discoverModels: true,
		},
	});
	await h.configureAuth({
		otherProvider: { type: "api_key", key: "sk-other" },
	});

	await h.start();
	await h.runtime.refresh({ allowNetwork: true });
	await h.runRefreshCommand();
	assert.deepEqual(seenAuthHeaders, ["Bearer sk-models-json-env", "Bearer sk-models-json-env"]);
});

test("keyless local provider sends no Authorization header and works via refresh command and direct refreshModels", async (t) => {
	const h = await createAuthHarness(t);
	const seenHeaders: Array<Record<string, string>> = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		seenHeaders.push(init.headers as Record<string, string>);
		return Response.json({ data: [{ id: "llama3.3" }] });
	});

	await h.configureModels({
		ollama: {
			baseUrl: "http://127.0.0.1:11434/v1",
			api: "openai-completions",
			discoverModels: true,
		},
	});

	await h.start();
	await h.runRefreshCommand();
	assert.equal(seenHeaders.length, 1);
	assert.equal("Authorization" in seenHeaders[0], false);
	assert.deepEqual(h.runtime.getModels("ollama").map((m) => m.id), ["llama3.3"]);

	const refreshModels = h.registrations.get("ollama")!.refreshModels!;
	await refreshModels({
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async () => true,
	} as RefreshModelsContext);
	assert.equal(seenHeaders.length, 2);
	assert.equal("Authorization" in seenHeaders[1], false);
});

test("shared modelsUrl with different auth.json credentials does not share requests and invalidates store on rotation", async (t) => {
	const h = await createAuthHarness(t);
	const seenAuthHeaders: Array<string | undefined> = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const auth = (init.headers as Record<string, string>).Authorization;
		seenAuthHeaders.push(auth);
		const suffix = auth?.replace("Bearer ", "") ?? "none";
		return Response.json({ data: [{ id: `model-${suffix}` }] });
	});

	const sharedUrl = "https://shared-gateway.example.test/v1/models";
	await h.configureModels({
		acctA: { baseUrl: "https://a.example.test/v1", modelsUrl: sharedUrl, api: "openai-completions", discoverModels: true },
		acctB: { baseUrl: "https://b.example.test/v1", modelsUrl: sharedUrl, api: "openai-completions", discoverModels: true },
		acctSame: { baseUrl: "https://c.example.test/v1", modelsUrl: sharedUrl, api: "openai-completions", discoverModels: true },
	});
	await h.configureAuth({
		acctA: { type: "api_key", key: "token-a" },
		acctB: { type: "api_key", key: "token-b" },
		acctSame: { type: "api_key", key: "token-a" },
	});

	await h.start();
	await h.runRefreshCommand();
	// acctA and acctSame share token-a (1 request); acctB has token-b (2nd request).
	assert.deepEqual(seenAuthHeaders, ["Bearer token-a", "Bearer token-b"]);
	assert.deepEqual(h.runtime.getModels("acctA").map((m) => m.id), ["model-token-a"]);
	assert.deepEqual(h.runtime.getModels("acctB").map((m) => m.id), ["model-token-b"]);
	assert.deepEqual(h.runtime.getModels("acctSame").map((m) => m.id), ["model-token-a"]);

	// Rotating acctA's auth.json key invalidates its stored entry in models-store.json.
	await h.configureAuth({
		acctA: { type: "api_key", key: "token-a-v2" },
		acctB: { type: "api_key", key: "token-b" },
		acctSame: { type: "api_key", key: "token-a" },
	});
	await h.start();
	assert.deepEqual(h.runtime.getModels("acctA"), [], "rotated auth.json credential must invalidate stored entry");
	assert.deepEqual(h.runtime.getModels("acctB").map((m) => m.id), ["model-token-b"], "unrelated provider stays cached");
});

test("PI_CODING_AGENT_DIR isolates auth.json reads across agent directories", async (t) => {
	const dir1 = await mkdtemp(join(tmpdir(), "pi-models-discovery-dir1-"));
	const dir2 = await mkdtemp(join(tmpdir(), "pi-models-discovery-dir2-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	t.after(async () => {
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		await rm(dir1, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		await rm(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	const seenAuthHeaders: Array<string | undefined> = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		seenAuthHeaders.push((init.headers as Record<string, string>).Authorization);
		return Response.json({ data: [{ id: "isolated-model" }] });
	});

	const providerConfig = {
		providers: {
			isolated: {
				baseUrl: "https://isolated.example.test/v1",
				api: "openai-completions",
				discoverModels: true,
			},
		},
	};
	await writeFile(join(dir1, "models.json"), JSON.stringify(providerConfig));
	await writeFile(join(dir1, "auth.json"), JSON.stringify({ isolated: { type: "api_key", key: "sk-dir-1" } }));
	await writeFile(join(dir2, "models.json"), JSON.stringify(providerConfig));
	await writeFile(join(dir2, "auth.json"), JSON.stringify({ isolated: { type: "api_key", key: "sk-dir-2" } }));

	for (const dir of [dir1, dir2]) {
		process.env.PI_CODING_AGENT_DIR = dir;
		const registrations = new Map<string, ProviderConfig>();
		const pi = {
			registerProvider: (id: string, config: ProviderConfig) => registrations.set(id, config),
			unregisterProvider: () => {},
			registerCommand: () => {},
			registerEntryRenderer: () => {},
			on: () => {},
		} as unknown as ExtensionAPI;
		await discoveryExtension(pi);
		await registrations.get("isolated")!.refreshModels!({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		} as RefreshModelsContext);
	}

	assert.deepEqual(seenAuthHeaders, ["Bearer sk-dir-1", "Bearer sk-dir-2"]);
});
