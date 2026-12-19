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

	// Also works via /config:model-discovery-refresh through Pi's modelRegistry.
	await h.runRefreshCommand();

	assert.deepEqual(seenAuthHeaders, [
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

test("auth.json api_key env interpolation and !command are resolved natively by Pi Core", async (t) => {
	const h = await createAuthHarness(t);
	const prev = process.env.AUTH_JSON_INTERP_KEY;
	process.env.AUTH_JSON_INTERP_KEY = "sk-from-process-env";
	t.after(() => {
		if (prev === undefined) delete process.env.AUTH_JSON_INTERP_KEY;
		else process.env.AUTH_JSON_INTERP_KEY = prev;
	});

	const seenByUrl = new Map<string, Record<string, string>>();
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		seenByUrl.set(url, init.headers as Record<string, string>);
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
			key: "!echo sk-from-command",
		},
	});

	await h.start();
	await h.runRefreshCommand();
	assert.deepEqual(seenByUrl.get("https://env.example.test/v1/models"), {
		"X-Region": "ap-east",
		Authorization: "Bearer sk-from-process-env",
	});
	assert.deepEqual(seenByUrl.get("https://cmd.example.test/v1/models"), {
		Authorization: "Bearer sk-from-command",
	});
	assert.equal(h.runtime.getModels("envProvider")[0]?.id, "m1");
	assert.equal(h.runtime.getModels("cmdProvider")[0]?.id, "m1");

	// Rotating credential-scoped env in auth.json invalidates the stored catalog offline.
	await h.configureAuth({
		envProvider: {
			type: "api_key",
			key: "${AUTH_JSON_INTERP_KEY}",
			env: { CRED_REGION: "us-west" },
		},
		cmdProvider: {
			type: "api_key",
			key: "!echo sk-from-command",
		},
	});
	await h.start();
	assert.deepEqual(h.runtime.getModels("envProvider"), [], "changed credential env must invalidate stored catalog");
});

test("oauth context.credential is used in refreshModels and token refresh preserves offline cache", async (t) => {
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
	const refreshModels = h.registrations.get("sso")!.refreshModels!;
	let persisted: unknown;
	const refreshed = await refreshModels({
		allowNetwork: true,
		credential: {
			type: "oauth",
			access: "oauth-refreshed-access-999",
			refresh: "oauth-refresh-token-456",
			expires: Date.now() + 7_200_000,
		},
		signal: new AbortController().signal,
		publish: async (pub) => {
			persisted = pub.persist;
			return true;
		},
	} as RefreshModelsContext);
	assert.deepEqual(refreshed.map((m) => m.id), ["oauth-model"]);
	assert.deepEqual(seenAuthHeaders, ["Bearer oauth-refreshed-access-999"]);
	assert.ok(persisted);
	assert.equal(JSON.stringify(persisted).includes("oauth-refreshed-access-999"), false);

	// Rotating OAuth access token in auth.json must NOT invalidate offline stored catalog.
	await h.configureAuth({
		sso: {
			type: "oauth",
			access: "oauth-rotated-access-new",
			refresh: "oauth-refresh-token-456",
			expires: Date.now() + 10_800_000,
		},
	});
	const restored = await refreshModels({
		allowNetwork: false,
		credential: {
			type: "oauth",
			access: "oauth-rotated-access-new",
			refresh: "oauth-refresh-token-456",
			expires: Date.now() + 10_800_000,
		},
		stored: persisted,
		signal: new AbortController().signal,
		publish: async () => true,
	} as RefreshModelsContext);
	assert.deepEqual(restored.map((m) => m.id), ["oauth-model"]);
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

test("unauthenticated provider warns on refresh command; placeholder apiKey participates in Pi native refresh", async (t) => {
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
	const notices = await h.runRefreshCommand();
	assert.equal(seenHeaders.length, 0);
	assert.ok(notices.some((n) => n.level === "warning" && n.message.includes("0/1")));

	// Following Pi's models.md convention: placeholder apiKey enables both discovery and /model availability.
	await h.configureModels({
		ollama: {
			baseUrl: "http://127.0.0.1:11434/v1",
			api: "openai-completions",
			apiKey: "ollama",
			discoverModels: true,
		},
	});
	await h.start();
	await h.runRefreshCommand();
	assert.equal(seenHeaders.length, 1);
	assert.deepEqual((await h.runtime.getAvailable("ollama")).map((m) => m.id), ["llama3.3"]);
});

test("PI_CODING_AGENT_DIR isolates models.json and auth.json reads across agent directories", async (t) => {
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
		const queued: Array<{ id: string; config: ProviderConfig }> = [];
		await discoveryExtension({
			registerProvider: (id: string, config: ProviderConfig) => queued.push({ id, config }),
			unregisterProvider: () => {},
			registerCommand: () => {},
			registerEntryRenderer: () => {},
			on: () => {},
		} as unknown as ExtensionAPI);
		const rt = await ModelRuntime.create({
			modelsPath: join(dir, "models.json"),
			authPath: join(dir, "auth.json"),
			modelsStorePath: join(dir, "models-store.json"),
			refreshOnCreate: false,
		});
		for (const { id, config } of queued) rt.registerProvider(id, config);
		await rt.refresh({ providers: ["isolated"], allowNetwork: true });
	}

	assert.deepEqual(seenAuthHeaders, ["Bearer sk-dir-1", "Bearer sk-dir-2"]);
});
