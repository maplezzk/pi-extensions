/**
 * 通用模型发现插件
 *
 * 读取 models.json 中带 "discoverModels": true 的 provider，请求
 * GET modelsUrl（缺省为 {baseUrl}/models）自动发现模型并注册，无需手写 models 数组。
 *
 * 行为约定：
 * - 统一以 Pi 原生刷新生命周期（ModelRuntime.refresh → refreshModels）为模型发现与持久化入口：
 *   每次 refreshModels 重读当前 models.json 配置，并全程复用 Pi 的代次、并发取消（context.signal）
 *   与发布队列（context.publish）。
 * - 持久化走 Pi 原生 ModelsStore（context.stored + context.publish({ persist })，落盘到 models-store.json）。
 *   配置指纹（baseUrl+api+modelsUrl+解析后 headers+compat 及当前 api_key/凭据环境，不含易变 OAuth token）
 *   以 SHA-256 保存于扩展专用的 discoveryFingerprint 字段，不占用远端 HTTP 校验用的 etag/lastModified，
 *   也不落盘明文密钥；若 store 中已存在非本扩展写入的条目（如 Pi 内置远端目录），不覆盖也不删除。
 * - 离线阶段（allowNetwork=false，含启动、pi --list-models、pi -p、PI_OFFLINE）直接从 context.stored 恢复，
 *   不发起网络请求；无匹配缓存时返回 undefined，保留 models.json 手写 models 回退，同时不阻断后续在线阶段。
 * - 在线阶段（allowNetwork=true，含交互/RPC 后台刷新、打开 /model、/config:model-discovery-refresh 与面板刷新）
 *   统一使用 Pi 核心已解析传入的 context.credential（涵盖运行期 key、auth.json api_key/oauth 及自动刷新、
 *   models.json 的 $ENV_VAR 与 !command）；按 Pi 鉴权规则，本地无鉴权服务可配置占位 apiKey（如 "ollama"）
 *   或通过 /login 接入完整刷新与 /model 可用列表。
 * - 错误提示中的 URL 会脱敏用户信息与常见密钥查询参数，不泄露凭据。
 * - provider 级 compat 会被合并进每个发现的模型；发现模型默认隐藏 xhigh/max，可用 provider.compat 覆盖。
 * - modelApis 按模型 ID 精确覆盖协议，未匹配的沿用 provider.api；覆盖值不写入持久化目录，改映射无需联网。
 * - 本插件不使用 console.*：所有用户可见消息走 notifyWithSource；
 *   加载期（无 ctx）产生的消息收集到 pendingNotices，session_start 时统一 flush。
 */

import type { Api, Credential, Model, ModelCostRates, ModelsStoreEntry, RefreshModelsContext } from "@earendil-works/pi-ai";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NOTICE_TAG_COLOR, createTranslator, installNoticeRenderer, loadCatalog, notifyWithSource, type NoticeColor, type NoticeSource } from "pi-extensions-i18n";
import { openDiscoveryPanel, type PanelProvider } from "./config-panel.ts";
import { applyModelApis, isModelApis } from "./model-apis.ts";

const i18n = createTranslator(loadCatalog(new URL("../locales/index.json", import.meta.url)));

const FETCH_TIMEOUT_MS = 5000;
const REGISTRATION_SYNC_WAIT_MS = 100;
const DISCOVERY_MARKER = "discoverModels";
const STORE_FINGERPRINT_PREFIX = "pi-models-discovery:v1:";
const SENSITIVE_QUERY_PARAM = /^(?:api[_-]?key|key|token|access[_-]?token|auth|secret|password|sig|signature)$/i;
const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set<string>([...getBuiltinProviders(), "radius"]);
const NOTICE_TAG = "models";
const NOTICE_COLOR: NoticeColor = NOTICE_TAG_COLOR;
const NOTICE_SOURCE: NoticeSource = { tag: NOTICE_TAG, color: NOTICE_COLOR };

interface Notice {
	level: "info" | "warning" | "error";
	message: string;
}

type NoticeSink = (notice: Notice, ctx?: CommandCtx) => void;

/** models.json 中 provider 条目的读取形态（含发现标记） */
export interface DiscoveryProviderEntry {
	id: string;
	name?: string;
	baseUrl?: string;
	modelsUrl?: string;
	apiKey?: string;
	api?: string;
	/** Exact model ID → API mapping; validated before discovery or cache registration. */
	modelApis?: unknown;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	oauth?: string;
	/** 发现标记；面板关闭发现时写 false（实际会删掉这个键）。 */
	discoverModels?: boolean;
}

type ValidDiscoveryProviderEntry = DiscoveryProviderEntry & { baseUrl: string; api: string };

interface DiscoveryStoreEntry extends ModelsStoreEntry {
	discoveryFingerprint?: string;
}

/** 模型列表条目按别名归一后的元数据；缺失字段由 buildModel 补默认值。 */
export interface ModelMetadata {
	id: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	input?: ProviderModelConfig["input"];
	reasoning?: boolean;
	cost?: Partial<ModelCostRates>;
}

/** 扩展实例内共享的轻量运行期状态。 */
interface DiscoveryRuntime {
	/** 当前已知的有效发现 provider 配置（供面板快速比对指纹；refreshModels 每次仍会重读 models.json）。 */
	entries: Map<string, ValidDiscoveryProviderEntry>;
	/** 已调用 pi.registerProvider 的基础元数据，仅在新增或 baseUrl/api 变化时重新注册。 */
	registeredSpecs: Map<string, { baseUrl: string; api: string }>;
	/** 等待 registerProvider 触发的内部离线 refresh 完成的通知回调，避免打断随后的在线 refresh。 */
	registrationWaiters: Map<string, Array<() => void>>;
	/** 记录每次真实在线发现成功发布的递增序号与模型列表，避免跳过/竞态误报。 */
	onlineSuccessSeq: Map<string, number>;
	lastOnlineModels: Map<string, ProviderModelConfig[]>;
	/** 加载期提示队列。 */
	pendingNotices: Notice[];
}

/** 与 pi dist/utils/json.js 的 stripJsonComments 一致：去 // 行注释与尾随逗号，保留字符串字面量 */
function stripJsonComments(input: string): string {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail) => tail ?? (m[0] === '"' ? m : ""));
}

function modelsJsonPath(): string {
	return join(getAgentDir(), "models.json");
}

function canonicalizeJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeJson);
	if (value && typeof value === "object") {
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const nested = (value as Record<string, unknown>)[key];
			if (nested !== undefined) sorted[key] = canonicalizeJson(nested);
		}
		return sorted;
	}
	return value;
}

/** 脱敏诊断消息里的 URL：隐藏 userinfo 与常见密钥类查询参数。 */
export function sanitizeUrlForNotice(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.username || parsed.password) {
			parsed.username = parsed.username ? "[REDACTED]" : "";
			parsed.password = parsed.password ? "[REDACTED]" : "";
		}
		for (const key of [...parsed.searchParams.keys()]) {
			if (SENSITIVE_QUERY_PARAM.test(key)) {
				parsed.searchParams.set(key, "[REDACTED]");
			}
		}
		return parsed.toString();
	} catch {
		return rawUrl;
	}
}

function sanitizeErrorReason(
	reason: string,
	request: PreparedFetchRequest,
	safeUrl: string,
): string {
	let out = reason
		.replaceAll(request.url, safeUrl)
		.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => sanitizeUrlForNotice(match));
	for (const value of Object.values(request.headers)) {
		if (!value) continue;
		for (const secret of value.startsWith("Bearer ") && value.length > 7 ? [value, value.slice(7)] : [value]) {
			out = out.replaceAll(secret, "[REDACTED]");
			const escaped = JSON.stringify(secret).slice(1, -1);
			if (escaped && escaped !== secret) out = out.replaceAll(escaped, "[REDACTED]");
		}
	}
	return out.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
}

function sanitizeRefreshError(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err);
	return raw.replace(/(from shell command:\s*).+$/i, "$1[REDACTED]");
}

function resolveFingerprintAuth(
	entry: DiscoveryProviderEntry,
	credential?: Credential,
): { authInput: unknown; env?: Record<string, string> } {
	if (credential) {
		if (credential.type === "oauth") {
			// 仅绑定鉴权类型，不纳入易变的 access/refresh token，避免 OAuth 例行刷新误失效离线缓存。
			return { authInput: ["oauth"] };
		}
		if (credential.type === "api_key") {
			return {
				authInput: ["api_key", credential.key ?? "", canonicalizeJson(credential.env ?? {})],
				env: credential.env,
			};
		}
	}
	if (entry.apiKey !== undefined) {
		const resolved = resolveEnvValue(entry.apiKey);
		const effectiveKey = resolved.error ? entry.apiKey : (resolved.value ?? "");
		return { authInput: ["api_key", effectiveKey, {}] };
	}
	return { authInput: undefined };
}

function resolveHeadersForFingerprint(
	headers: Record<string, string> | undefined,
	extraEnv?: Record<string, string>,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, rawValue] of Object.entries(headers ?? {})) {
		const resolved = resolveEnvValue(rawValue, extraEnv);
		out[key] = resolved.error ? rawValue : (resolved.value ?? "");
	}
	return out;
}

/**
 * 缓存失效指纹：对影响发现结果的配置字段、解析后 headers 与当前鉴权摘要做 SHA-256，
 * 存入扩展专用的 discoveryFingerprint 字段，避免明文密钥落盘，也不随 OAuth token 刷新误失效。
 */
export function providerFingerprint(entry: DiscoveryProviderEntry, credential?: Credential): string {
	const { authInput, env } = resolveFingerprintAuth(entry, credential);
	const payload = JSON.stringify([
		entry.baseUrl ?? "",
		entry.api ?? "",
		canonicalizeJson(resolveHeadersForFingerprint(entry.headers, env)),
		canonicalizeJson(entry.compat ?? {}),
		...(entry.modelsUrl ? [entry.modelsUrl] : []),
		...(authInput !== undefined ? [authInput] : []),
	]);
	const digest = createHash("sha256").update(payload).digest("hex");
	return `${STORE_FINGERPRINT_PREFIX}${digest}`;
}

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return new DOMException("The operation was aborted.", "AbortError");
}

/** 读取 models.json 完整内容（保留所有顶层字段与其他 provider 原样） */
async function readModelsFile(): Promise<{ data: Record<string, unknown>; error: string | null }> {
	let raw: string;
	try {
		raw = await readFile(modelsJsonPath(), "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return { data: {}, error: null };
		}
		return { data: {}, error: i18n.t("readFailed", { reason: err instanceof Error ? err.message : String(err) }) };
	}
	try {
		const parsed = JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
		return { data: parsed, error: null };
	} catch (err) {
		return { data: {}, error: i18n.t("parseFailed", { reason: err instanceof Error ? err.message : String(err) }) };
	}
}

/** 读取当前 models.json 中指定 provider 的最新合法配置，避免把新凭据发往旧端点。 */
async function readFreshProviderEntry(
	providerId: string,
	runtime: DiscoveryRuntime,
): Promise<ValidDiscoveryProviderEntry | undefined> {
	const { data, error } = await readModelsFile();
	if (error) return undefined;
	const found = pickDiscoveryProviders(data).find((entry) => entry.id === providerId);
	if (!found || !validateEntry(found, [])) return undefined;
	runtime.entries.set(providerId, found);
	return found;
}

/** 写回 models.json；写前备份到 models.json.discovery-bak。注意：注释与键序格式不被保留 */
async function writeModelsFile(data: Record<string, unknown>): Promise<{ backup: string }> {
	const path = modelsJsonPath();
	const backup = `${path}.discovery-bak`;
	try {
		await writeFile(backup, await readFile(path, "utf-8"), "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new Error(i18n.t("backupFailed", { reason: err instanceof Error ? err.message : String(err) }));
		}
	}
	await writeFile(path, `${JSON.stringify(data, null, 4)}\n`, "utf-8");
	return { backup };
}

/** 从完整 models.json 数据中筛出带发现标记的 provider */
function pickDiscoveryProviders(data: Record<string, unknown>): DiscoveryProviderEntry[] {
	const rawProviders = (data.providers ?? {}) as Record<string, Record<string, unknown>>;
	const providers: DiscoveryProviderEntry[] = [];
	for (const [id, value] of Object.entries(rawProviders)) {
		if (value?.[DISCOVERY_MARKER] !== true) continue;
		providers.push({
			id,
			name: typeof value.name === "string" ? value.name : undefined,
			baseUrl: typeof value.baseUrl === "string" ? value.baseUrl : undefined,
			modelsUrl: typeof value.modelsUrl === "string" ? value.modelsUrl : undefined,
			apiKey: typeof value.apiKey === "string" ? value.apiKey : undefined,
			api: typeof value.api === "string" ? value.api : undefined,
			modelApis: value.modelApis,
			headers:
				value.headers && typeof value.headers === "object"
					? (value.headers as Record<string, string>)
					: undefined,
			compat:
				value.compat && typeof value.compat === "object"
					? (value.compat as Record<string, unknown>)
					: undefined,
			oauth: typeof value.oauth === "string" ? value.oauth : undefined,
		});
	}
	return providers;
}

/**
 * 解析发现请求用的配置值：字面量、$ENV_VAR / ${ENV_VAR} 插值、$$ 与 $! 转义。
 * 不主动执行 "!command"（models.json 中的 !command 由 Pi 核心在进入 refreshModels 前解析）。
 */
function resolveEnvValue(
	raw: string,
	extraEnv?: Record<string, string>,
): { value: string | null; error: string | null } {
	if (raw.startsWith("!")) {
		return { value: null, error: i18n.t("commandValueUnsupported") };
	}
	const missing: string[] = [];
	const value = raw
		.replace(/\$\$|\$!|\$\{([^}]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braceName, plainName) => {
			if (match === "$$") return "\0DOLLAR\0";
			if (match === "$!") return "\0BANG\0";
			const name = (braceName ?? plainName) as string;
			const envValue = extraEnv?.[name] ?? process.env[name];
			if (envValue === undefined) {
				missing.push(name);
				return "";
			}
			return envValue;
		})
		.replaceAll("\0DOLLAR\0", "$")
		.replaceAll("\0BANG\0", "!");
	if (missing.length > 0) {
		return { value: null, error: i18n.t("envMissing", { names: missing.join(", ") }) };
	}
	return { value, error: null };
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 扩展专用的推理默认值从 compat 提取，不作为请求兼容字段转发。 */
function modelThinking(providerCompat: Record<string, unknown> | undefined, discoveredReasoning?: boolean) {
	const { reasoning, thinkingLevelMap, ...compat } = providerCompat ?? {};
	return {
		reasoning: typeof reasoning === "boolean" ? reasoning : (discoveredReasoning ?? true),
		thinkingLevelMap: {
			xhigh: null,
			max: null,
			...(asRecord(thinkingLevelMap) as Model<Api>["thinkingLevelMap"]),
		},
		compat: { supportsDeveloperRole: false, ...compat },
	};
}

function nonEmptyString(...values: unknown[]): string | undefined {
	return values.find((value): value is string => typeof value === "string" && value.trim().length > 0);
}

function positiveTokenLimit(...values: unknown[]): number | undefined {
	return values.find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function nonNegativeCost(...values: unknown[]): number | undefined {
	return values.find((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function capabilitySupported(value: unknown): boolean | undefined {
	const supported = typeof value === "boolean" ? value : asRecord(value).supported;
	return typeof supported === "boolean" ? supported : undefined;
}

/** 聊天模型始终接受 text；显式 input 数组或 vision 能力只决定是否加上 image。 */
function modelInput(input: unknown, capabilities: Record<string, unknown>): ProviderModelConfig["input"] | undefined {
	const image = Array.isArray(input) && (input.includes("text") || input.includes("image"))
		? input.includes("image")
		: capabilitySupported(capabilities.vision) ?? capabilitySupported(capabilities.image_input);
	return image === undefined ? undefined : image ? ["text", "image"] : ["text"];
}

/** 按 README「模型元数据」表的别名优先级归一单个模型列表条目；无有效 id 时返回 undefined。 */
function canonicalizeModel(value: unknown): ModelMetadata | undefined {
	const raw = asRecord(value);
	if (typeof raw.id !== "string" || raw.id.length === 0) return undefined;
	const capabilities = asRecord(raw.capabilities);
	const cost = asRecord(raw.cost);
	const pricing = asRecord(raw.pricing);
	return {
		id: raw.id,
		name: nonEmptyString(raw.name, raw.display_name),
		contextWindow: positiveTokenLimit(raw.context_window, raw.contextWindow, raw.max_model_len, raw.context_length, raw.max_context_length, raw.max_input_tokens),
		maxTokens: positiveTokenLimit(raw.max_tokens, raw.maxTokens, raw.max_output_tokens, raw.max_completion_tokens),
		input: modelInput(raw.input, capabilities),
		reasoning: capabilitySupported(raw.reasoning)
			?? capabilitySupported(capabilities.reasoning)
			?? capabilitySupported(capabilities.thinking),
		cost: {
			input: nonNegativeCost(cost.input, pricing.input_per_million),
			output: nonNegativeCost(cost.output, pricing.output_per_million),
			cacheRead: nonNegativeCost(cost.cacheRead, cost.cache_read, pricing.cache_read_input_per_million),
			cacheWrite: nonNegativeCost(cost.cacheWrite, cost.cache_write, pricing.cache_creation_input_per_million),
		},
	};
}

export function buildModel(model: ModelMetadata, providerCompat?: Record<string, unknown>): ProviderModelConfig {
	return {
		id: model.id,
		name: model.name ?? model.id,
		...modelThinking(providerCompat, model.reasoning),
		input: model.input ?? ["text", "image"],
		cost: {
			input: model.cost?.input ?? 0,
			output: model.cost?.output ?? 0,
			cacheRead: model.cost?.cacheRead ?? 0,
			cacheWrite: model.cost?.cacheWrite ?? 0,
		},
		contextWindow: model.contextWindow ?? 1_000_000,
		maxTokens: model.maxTokens ?? 65_536,
	};
}

/** 判断 store entry 是否归本扩展所有（避免误读、覆盖或删除 Pi 内置远端目录条目）。 */
function isOwnedStoreEntry(stored: Readonly<ModelsStoreEntry> | undefined): stored is Readonly<DiscoveryStoreEntry> {
	if (!stored || typeof stored !== "object") return false;
	const fp = (stored as DiscoveryStoreEntry).discoveryFingerprint;
	return typeof fp === "string" && fp.startsWith(STORE_FINGERPRINT_PREFIX);
}

/**
 * 判断 store 槽位是否归其他来源（Pi 内置 provider 的 remote catalog、radius oauth、
 * 或已存在无 discoveryFingerprint 的外部条目）所有。
 */
function isForeignStoreOwner(
	providerId: string,
	stored: Readonly<ModelsStoreEntry> | undefined,
	entry?: DiscoveryProviderEntry,
): boolean {
	if (BUILTIN_PROVIDER_IDS.has(providerId) || entry?.oauth === "radius") return true;
	if (!stored || typeof stored !== "object") return false;
	return !isOwnedStoreEntry(stored);
}

/** 为返回给 Pi 的模型统一应用当前 provider 的 baseUrl 与 modelApis，确保手改 baseUrl 后推理地址同步生效。 */
function applyProviderDefaults(
	models: ProviderModelConfig[],
	entry: ValidDiscoveryProviderEntry,
): ProviderModelConfig[] {
	const modelApis = isModelApis(entry.modelApis) ? entry.modelApis : undefined;
	return applyModelApis(models, entry.api, modelApis).map((model) => ({
		...model,
		baseUrl: entry.baseUrl,
	}));
}

/** 将基础模型列表包装为 Pi ModelsStoreEntry（使用 provider 默认 api，不持久化 modelApis 覆盖值）。 */
function toStoreEntry(
	entry: ValidDiscoveryProviderEntry,
	models: readonly ProviderModelConfig[],
	credential?: Credential,
	checkedAt = Date.now(),
): DiscoveryStoreEntry {
	return {
		discoveryFingerprint: providerFingerprint(entry, credential),
		checkedAt,
		models: models.map((model) => ({
			...model,
			api: entry.api as Api,
			provider: entry.id,
			baseUrl: entry.baseUrl,
		})) as Model<Api>[],
	};
}

/** 校验并还原 Pi ModelsStore 中的持久化条目；复用 canonicalizeModel + buildModel 保证与在线发现归一化一致。 */
function restoreStoredModels(
	entry: ValidDiscoveryProviderEntry,
	stored: Readonly<ModelsStoreEntry> | undefined,
	credential?: Credential,
): ProviderModelConfig[] | undefined {
	if (!isOwnedStoreEntry(stored)) return undefined;
	if (stored.discoveryFingerprint !== providerFingerprint(entry, credential)) return undefined;
	if (!Array.isArray(stored.models) || stored.models.length === 0) return undefined;
	const restored = stored.models
		.filter((model) => {
			const record = asRecord(model);
			return typeof record.provider !== "string" || record.provider === entry.id;
		})
		.map(canonicalizeModel)
		.filter((meta): meta is ModelMetadata => meta !== undefined)
		.map((meta) => buildModel(meta, entry.compat));
	return restored.length > 0 ? restored : undefined;
}

/** 模型列表的完整 URL；未配置时沿用 {baseUrl}/models。 */
function getModelsUrl(entry: DiscoveryProviderEntry): string {
	return entry.modelsUrl || `${(entry.baseUrl ?? "").replace(/\/+$/, "")}/models`;
}

interface PreparedFetchRequest {
	url: string;
	headers: Record<string, string>;
}

interface ResolvedDiscoveryAuth {
	apiKey?: string;
	env?: Record<string, string>;
}

/**
 * 解析发现请求的鉴权凭据：
 * 1. 优先使用 Pi 在 refreshModels(context) 中已解析传入的 context.credential
 *    （已涵盖运行期 key、auth.json api_key/oauth 及自动刷新、models.json 的 $ENV_VAR 与 !command）；
 * 2. 若直接收到未解析的 "!command" 字面量则拒绝发送；
 * 3. 无 context.credential 时（直接调用 refreshModels 的测试场景）回落到 entry.apiKey。
 */
function resolveDiscoveryAuth(
	entry: DiscoveryProviderEntry,
	contextCredential?: Credential,
): ResolvedDiscoveryAuth {
	if (contextCredential) {
		if (contextCredential.type === "oauth") {
			return { apiKey: contextCredential.access || undefined };
		}
		if (contextCredential.type === "api_key") {
			if (typeof contextCredential.key === "string" && contextCredential.key.startsWith("!")) {
				throw new Error(`apiKey ${i18n.t("commandValueUnsupported")}`);
			}
			return { apiKey: contextCredential.key || undefined, env: contextCredential.env };
		}
	}

	if (entry.apiKey !== undefined) {
		const resolved = resolveEnvValue(entry.apiKey);
		if (resolved.error) throw new Error(`apiKey ${resolved.error}`);
		return { apiKey: resolved.value || undefined };
	}

	return {};
}

function prepareFetchRequest(
	entry: DiscoveryProviderEntry,
	notices: Notice[],
	contextCredential?: Credential,
): PreparedFetchRequest {
	if (!entry.baseUrl) {
		throw new Error(i18n.t("missingBaseUrl"));
	}
	const auth = resolveDiscoveryAuth(entry, contextCredential);
	const headers: Record<string, string> = {};
	for (const [key, rawValue] of Object.entries(entry.headers ?? {})) {
		const resolved = resolveEnvValue(rawValue, auth.env);
		if (resolved.error) {
			notices.push({
				level: "warning",
				message: i18n.t("headerSkipped", { id: entry.id, key, reason: resolved.error }),
			});
			continue;
		}
		if (resolved.value !== null) headers[key] = resolved.value;
	}
	if (auth.apiKey) {
		for (const existingKey of Object.keys(headers)) {
			if (existingKey.toLowerCase() === "authorization") delete headers[existingKey];
		}
		headers.Authorization = `Bearer ${auth.apiKey}`;
	}
	return { url: getModelsUrl(entry), headers };
}

/** 请求模型列表并解析为模型配置；组合超时与调用方 signal，错误消息中的 URL 自动脱敏。 */
async function executeFetchRequest(
	request: PreparedFetchRequest,
	providerCompat: Record<string, unknown> | undefined,
	signal?: AbortSignal,
): Promise<ProviderModelConfig[]> {
	if (signal?.aborted) throw abortError(signal);
	const safeUrl = sanitizeUrlForNotice(request.url);
	const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	let response: Response;
	try {
		response = await fetch(request.url, { headers: request.headers, signal: requestSignal });
	} catch (err) {
		if (signal?.aborted) throw abortError(signal);
		const rawReason = err instanceof Error ? err.message : String(err);
		throw new Error(i18n.t("fetchFailed", { url: safeUrl, reason: sanitizeErrorReason(rawReason, request, safeUrl) }));
	}
	if (signal?.aborted) throw abortError(signal);
	if (!response.ok) {
		throw new Error(i18n.t("fetchHttpError", { url: safeUrl, status: response.status }));
	}
	let payload: unknown;
	try {
		payload = await response.json();
	} catch (err) {
		if (signal?.aborted) throw abortError(signal);
		const rawReason = err instanceof Error ? err.message : String(err);
		throw new Error(i18n.t("fetchFailed", { url: safeUrl, reason: sanitizeErrorReason(rawReason, request, safeUrl) }));
	}
	if (signal?.aborted) throw abortError(signal);
	const entries = Array.isArray(payload) ? payload : asRecord(payload).data;
	const models = (Array.isArray(entries) ? entries : [])
		.map(canonicalizeModel)
		.filter((model): model is ModelMetadata => model !== undefined)
		.map((model) => buildModel(model, providerCompat));
	if (models.length === 0) {
		throw new Error(i18n.t("emptyModelList", { url: safeUrl }));
	}
	return models;
}

function notifyRegistrationSettled(runtime: DiscoveryRuntime, providerId: string): void {
	const waiters = runtime.registrationWaiters.get(providerId);
	if (!waiters) return;
	runtime.registrationWaiters.delete(providerId);
	for (const resolve of waiters) resolve();
}

/**
 * 构造 refreshModels（本扩展唯一的发现与持久化入口）：
 * - 每次刷新重读当前 models.json 配置，确保新凭据只发往当前配置的端点；
 * - allowNetwork=false：从 context.stored 按指纹还原；无缓存返回 undefined，
 *   保留 models.json 手写回退且不阻断后续 allowNetwork=true 阶段；
 * - allowNetwork=true：用 Pi 传入的 context.credential 在线拉取，仅当 store 条目不属于其他来源时
 *   通过 context.publish({ persist }) 持久化，全程遵守 context.signal。
 */
function createRefreshModels(providerId: string, runtime: DiscoveryRuntime) {
	// 记录本次两阶段刷新里离线阶段是否收到存储/运行期凭据，用于区分 models.json "!command" 与外部凭据覆盖。
	let offlineSawCredential = false;
	return async (context: RefreshModelsContext): Promise<ProviderModelConfig[]> => {
		const signal = context.signal;
		if (signal?.aborted) throw abortError(signal);

		const entry = await readFreshProviderEntry(providerId, runtime);
		if (signal?.aborted) throw abortError(signal);
		if (!entry) {
			notifyRegistrationSettled(runtime, providerId);
			return undefined as unknown as ProviderModelConfig[];
		}

		if (!context.allowNetwork) {
			offlineSawCredential = context.credential !== undefined;
			try {
				const restored = restoreStoredModels(entry, context.stored, context.credential);
				return restored ? applyProviderDefaults(restored, entry) : (undefined as unknown as ProviderModelConfig[]);
			} finally {
				notifyRegistrationSettled(runtime, providerId);
			}
		}

		const request = prepareFetchRequest(entry, runtime.pendingNotices, context.credential);
		const refreshed = await executeFetchRequest(request, entry.compat, signal);
		if (signal?.aborted) throw abortError(signal);

		const applied = applyProviderDefaults(refreshed, entry);
		const shouldPersist = !isForeignStoreOwner(providerId, context.stored, entry);
		// models.json "!command" 在离线阶段无 context.credential，持久化时复用同一指纹输入以保证离线可恢复。
		const storeCredential = entry.apiKey?.startsWith("!") && !offlineSawCredential ? undefined : context.credential;
		const published = shouldPersist
			? await context.publish({ persist: toStoreEntry(entry, refreshed, storeCredential) })
			: await context.publish({});
		if (signal?.aborted) throw abortError(signal);
		if (published) {
			runtime.onlineSuccessSeq.set(providerId, (runtime.onlineSuccessSeq.get(providerId) ?? 0) + 1);
			runtime.lastOnlineModels.set(providerId, applied);
		}
		return applied;
	};
}

/** 校验 baseUrl/api/modelApis 齐备且合法；无效时推入警告并返回 false */
function validateEntry(entry: DiscoveryProviderEntry, notices: Notice[]): entry is ValidDiscoveryProviderEntry {
	if (entry.modelApis !== undefined && !isModelApis(entry.modelApis)) {
		notices.push({ level: "warning", message: `${entry.id}: ${i18n.t("invalidModelApis")}` });
		return false;
	}
	if (!entry.baseUrl || !entry.api) {
		notices.push({
			level: "warning",
			message: `${entry.id}: ${i18n.t("missingConfig", { field: !entry.baseUrl ? "baseUrl" : "api" })}`,
		});
		return false;
	}
	return true;
}

/**
 * 确保 provider 已向 Pi 注册；若已注册且 baseUrl/api 未变则仅热更新 entries。
 * 运行期新注册或变更 baseUrl/api 时，等待其伴随的离线刷新落地，
 * 防止随后的在线刷新被 Pi registerProvider 触发的 rebuildProviders/clearProviders 中断。
 */
async function ensureRegistered(options: {
	pi: ExtensionAPI;
	entry: ValidDiscoveryProviderEntry;
	runtime: DiscoveryRuntime;
	waitForSync?: boolean;
}): Promise<void> {
	const { pi, entry, runtime, waitForSync } = options;
	runtime.entries.set(entry.id, entry);
	const existing = runtime.registeredSpecs.get(entry.id);
	if (existing && existing.baseUrl === entry.baseUrl && existing.api === entry.api) {
		return;
	}
	let settledPromise: Promise<void> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	if (waitForSync) {
		settledPromise = new Promise<void>((resolve) => {
			const done = () => {
				if (timer) clearTimeout(timer);
				resolve();
			};
			const list = runtime.registrationWaiters.get(entry.id) ?? [];
			list.push(done);
			runtime.registrationWaiters.set(entry.id, list);
			timer = setTimeout(() => {
				const current = runtime.registrationWaiters.get(entry.id);
				if (current) {
					const next = current.filter((fn) => fn !== done);
					if (next.length > 0) runtime.registrationWaiters.set(entry.id, next);
					else runtime.registrationWaiters.delete(entry.id);
				}
				resolve();
			}, REGISTRATION_SYNC_WAIT_MS);
		});
	}
	runtime.registeredSpecs.set(entry.id, { baseUrl: entry.baseUrl, api: entry.api });
	pi.registerProvider(entry.id, {
		baseUrl: entry.baseUrl,
		api: entry.api as Api,
		refreshModels: createRefreshModels(entry.id, runtime),
	});
	if (settledPromise) await settledPromise;
}

interface RefreshOutcome {
	entry: ValidDiscoveryProviderEntry;
	models: ProviderModelConfig[] | null;
	error?: string;
}

/**
 * 统一的显式刷新调度器（供 /config:model-discovery-refresh 与配置面板动作共用）：
 * 全部合法 provider 统一直走 Pi 原生 ctx.modelRegistry.refresh({ providers, allowNetwork: true, force: true })，
 * 通过 onlineSuccessSeq 确认真实在线发布成功，避免 Pi 跳过无鉴权 provider 或刷新被取代时误报成功。
 */
async function refreshProviders(options: {
	pi: ExtensionAPI;
	rawEntries: readonly DiscoveryProviderEntry[];
	runtime: DiscoveryRuntime;
	ctx?: CommandCtx;
	notices: Notice[];
	signal?: AbortSignal;
}): Promise<Map<string, RefreshOutcome>> {
	const { pi, rawEntries, runtime, ctx, notices, signal } = options;
	const outcomes = new Map<string, RefreshOutcome>();
	const validEntries: ValidDiscoveryProviderEntry[] = [];

	for (const raw of rawEntries) {
		if (!validateEntry(raw, notices)) continue;
		validEntries.push(raw);
		await ensureRegistered({ pi, entry: raw, runtime, waitForSync: Boolean(ctx?.modelRegistry?.refresh) });
	}
	if (signal?.aborted || validEntries.length === 0) return outcomes;

	if (!ctx?.modelRegistry?.refresh) {
		for (const entry of validEntries) {
			const reason = i18n.t("refreshSkipped");
			notices.push({ level: "warning", message: i18n.t("discoveryFailed", { id: entry.id, reason }) });
			outcomes.set(entry.id, { entry, models: null, error: reason });
		}
		return outcomes;
	}

	const beforeSeq = new Map<string, number>();
	for (const entry of validEntries) {
		beforeSeq.set(entry.id, runtime.onlineSuccessSeq.get(entry.id) ?? 0);
	}

	const result = await ctx.modelRegistry.refresh({
		providers: validEntries.map((entry) => entry.id),
		allowNetwork: true,
		force: true,
		signal,
	});
	if (result.aborted || signal?.aborted) return outcomes;

	for (const entry of validEntries) {
		const err = result.errors.get(entry.id);
		if (err) {
			const reason = sanitizeRefreshError(err);
			notices.push({ level: "warning", message: i18n.t("discoveryFailed", { id: entry.id, reason }) });
			outcomes.set(entry.id, { entry, models: null, error: reason });
			continue;
		}
		const afterSeq = runtime.onlineSuccessSeq.get(entry.id) ?? 0;
		const publishedModels = runtime.lastOnlineModels.get(entry.id);
		if (afterSeq > (beforeSeq.get(entry.id) ?? 0) && publishedModels) {
			outcomes.set(entry.id, { entry, models: publishedModels });
		} else {
			const reason = i18n.t("refreshSkipped");
			notices.push({ level: "warning", message: i18n.t("discoveryFailed", { id: entry.id, reason }) });
			outcomes.set(entry.id, { entry, models: null, error: reason });
		}
	}
	return outcomes;
}

function toPanelProvider(entry: DiscoveryProviderEntry): PanelProvider {
	return {
		id: entry.id,
		baseUrl: entry.baseUrl ?? "",
		api: entry.api ?? "",
		...(isModelApis(entry.modelApis) && Object.keys(entry.modelApis).length ? { modelApis: entry.modelApis } : {}),
		apiKey: entry.apiKey ?? "",
		name: entry.name ?? "",
		enabled: true,
	};
}

async function readPanelProviders(): Promise<{ providers: PanelProvider[]; error: string | null }> {
	const { data, error } = await readModelsFile();
	if (error) return { providers: [], error };
	return { providers: pickDiscoveryProviders(data).map(toPanelProvider), error: null };
}

async function persistProvider(provider: PanelProvider): Promise<{ backup: string }> {
	const { data, error } = await readModelsFile();
	if (error) throw new Error(error);
	const providers = (data.providers ?? {}) as Record<string, Record<string, unknown>>;
	const existing = providers[provider.id];
	if (!existing) throw new Error(i18n.t("panelProviderMissing", { id: provider.id }));
	const entry: Record<string, unknown> = { ...existing, baseUrl: provider.baseUrl, api: provider.api };
	if (provider.modelApis && Object.keys(provider.modelApis).length) entry.modelApis = provider.modelApis;
	else delete entry.modelApis;
	if (provider.enabled) entry[DISCOVERY_MARKER] = true;
	else delete entry[DISCOVERY_MARKER];
	if (provider.apiKey) entry.apiKey = provider.apiKey;
	else delete entry.apiKey;
	if (provider.name) entry.name = provider.name;
	else delete entry.name;
	providers[provider.id] = entry;
	data.providers = providers;
	return writeModelsFile(data);
}

async function persistNewProvider(provider: PanelProvider): Promise<{ backup: string }> {
	const { data, error } = await readModelsFile();
	if (error) throw new Error(error);
	const providers = (data.providers ?? {}) as Record<string, Record<string, unknown>>;
	const entry: Record<string, unknown> = {
		baseUrl: provider.baseUrl,
		api: provider.api,
		[DISCOVERY_MARKER]: true,
	};
	if (provider.apiKey) entry.apiKey = provider.apiKey;
	if (provider.name) entry.name = provider.name;
	if (provider.modelApis && Object.keys(provider.modelApis).length) entry.modelApis = provider.modelApis;
	providers[provider.id] = entry;
	data.providers = providers;
	return writeModelsFile(data);
}

async function deleteProvider(id: string): Promise<{ backup: string }> {
	const { data, error } = await readModelsFile();
	if (error) throw new Error(error);
	const providers = (data.providers ?? {}) as Record<string, Record<string, unknown>>;
	delete providers[id];
	data.providers = providers;
	return writeModelsFile(data);
}

/** 面板字段改动后按当前 models.json 同步 provider：指纹未变走离线恢复，否则重新在线发现。 */
async function reloadProvider(options: {
	pi: ExtensionAPI;
	entry: DiscoveryProviderEntry;
	runtime: DiscoveryRuntime;
	notices: Notice[];
	ctx?: CommandCtx;
}): Promise<void> {
	const { pi, entry, runtime, notices, ctx } = options;
	if (entry.discoverModels === false) {
		runtime.entries.delete(entry.id);
		runtime.registeredSpecs.delete(entry.id);
		pi.unregisterProvider(entry.id);
		if (ctx?.modelRegistry?.refresh) {
			await ctx.modelRegistry.refresh({ providers: [entry.id], allowNetwork: false });
		}
		return;
	}
	if (!validateEntry(entry, notices)) return;
	const previousEntry = runtime.entries.get(entry.id);
	const fingerprintUnchanged = previousEntry !== undefined
		&& providerFingerprint(previousEntry) === providerFingerprint(entry);

	await ensureRegistered({ pi, entry, runtime, waitForSync: Boolean(ctx?.modelRegistry?.refresh) });

	if (fingerprintUnchanged && ctx?.modelRegistry?.refresh) {
		await ctx.modelRegistry.refresh({ providers: [entry.id], allowNetwork: false });
		if (ctx.modelRegistry.getAll().some((m) => m.provider === entry.id)) return;
	}

	await refreshProviders({ pi, rawEntries: [entry], runtime, ctx, notices, signal: ctx?.signal });
}

async function readProviderEntry(id: string): Promise<DiscoveryProviderEntry | undefined> {
	const { data } = await readModelsFile();
	return pickDiscoveryProviders(data).find((entry) => entry.id === id);
}

/** /config:model-discovery 交互式配置命令；旧名称保留为兼容别名。 */
function registerDiscoveryCommand(
	pi: ExtensionAPI,
	runtime: DiscoveryRuntime,
	sink: NoticeSink,
) {
	const openPanel = async (ctx: CommandCtx): Promise<void> => {
		const first = await readPanelProviders();
		if (first.error) {
			sink({ level: "error", message: first.error }, ctx);
			return;
		}
		let providers = first.providers;
		let pendingChange: Promise<void> = Promise.resolve();
		const enqueue = (change: () => Promise<void>): void => {
			pendingChange = pendingChange.then(change);
		};
		await openDiscoveryPanel(ctx, {
			getProviders: () => providers,
			onProviderChange: (provider) => {
				providers = providers.map((current) => (current.id === provider.id ? provider : current));
				enqueue(async () => {
					const notices: Notice[] = [];
					try {
						await persistProvider(provider);
					} catch (err) {
						flushNotices(ctx, [{
							level: "error",
							message: err instanceof Error ? err.message : String(err),
						}]);
						return;
					}
					const entry = await readProviderEntry(provider.id);
					if (!entry) {
						runtime.entries.delete(provider.id);
						runtime.registeredSpecs.delete(provider.id);
						pi.unregisterProvider(provider.id);
						if (ctx.modelRegistry?.refresh) {
							await ctx.modelRegistry.refresh({ providers: [provider.id], allowNetwork: false });
						}
					} else {
						await reloadProvider({ pi, entry, runtime, notices, ctx });
					}
					flushNotices(ctx, notices);
				});
			},
			onProviderRemoved: (id) => {
				providers = providers.filter((provider) => provider.id !== id);
			},
			onProviderAdd: (provider) => {
				providers = [...providers, provider];
				enqueue(() => addProviderFromPanel({ pi, ctx, provider, runtime, sink }));
			},
			actions: {
				rediscover: (provider) => {
					enqueue(async () => {
						const entry = await readProviderEntry(provider.id) ?? {
							id: provider.id,
							baseUrl: provider.baseUrl,
							api: provider.api,
							modelApis: provider.modelApis,
							apiKey: provider.apiKey || undefined,
							name: provider.name || undefined,
						};
						const notices: Notice[] = [];
						const outcomes = await refreshProviders({
							pi,
							rawEntries: [entry],
							runtime,
							ctx,
							notices,
							signal: ctx.signal,
						});
						flushNotices(ctx, notices);
						const outcome = outcomes.get(provider.id);
						if (outcome?.models) {
							sink({ level: "info", message: i18n.t("rediscovered", { id: provider.id, count: outcome.models.length }) }, ctx);
						}
					});
					return pendingChange;
				},
				remove: async (provider) => {
					let removed = false;
					enqueue(async () => {
						try {
							const { backup } = await deleteProvider(provider.id);
							runtime.entries.delete(provider.id);
							runtime.registeredSpecs.delete(provider.id);
							pi.unregisterProvider(provider.id);
							if (ctx.modelRegistry?.refresh) {
								await ctx.modelRegistry.refresh({ providers: [provider.id], allowNetwork: false });
							}
							sink({ level: "info", message: i18n.t("removed", { id: provider.id, backup }) }, ctx);
							removed = true;
						} catch (err) {
							sink({ level: "error", message: err instanceof Error ? err.message : String(err) }, ctx);
						}
					});
					await pendingChange;
					return removed;
				},
			},
		});
		await pendingChange;
	};

	const command = {
		description: i18n.t("commandDescription"),
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			await openPanel(ctx);
		},
	};
	for (const name of ["config:model-discovery", "model-discovery", "pi-model-discovery"] as const) {
		pi.registerCommand(name, command);
	}
}

/** /config:model-discovery-refresh 强制刷新命令；旧名称保留为兼容别名。 */
function registerRefreshCommand(
	pi: ExtensionAPI,
	runtime: DiscoveryRuntime,
	sink: NoticeSink,
) {
	const command = {
		description: i18n.t("refreshDescription"),
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			const { data, error } = await readModelsFile();
			if (error) {
				sink({ level: "error", message: error }, ctx);
				return;
			}
			const providers = pickDiscoveryProviders(data);
			if (providers.length === 0) {
				sink({ level: "info", message: i18n.t("refreshEmpty") }, ctx);
				return;
			}
			const notices: Notice[] = [];
			const outcomes = await refreshProviders({
				pi,
				rawEntries: providers,
				runtime,
				ctx,
				notices,
				signal: ctx.signal,
			});
			for (const notice of notices) sink(notice, ctx);
			if (ctx.signal?.aborted) return;

			let ok = 0;
			for (const entry of providers) {
				const outcome = outcomes.get(entry.id);
				if (outcome?.models) {
					sink(
						{
							level: "info",
							message: i18n.t("discoveredInfo", {
								id: entry.id,
								count: outcome.models.length,
								models: outcome.models.map((m) => m.id).join(", "),
							}),
						},
						ctx,
					);
					ok++;
				}
			}
			sink(
				{
					level: ok === providers.length ? "info" : "warning",
					message: i18n.t("refreshDone", { ok, total: providers.length }),
				},
				ctx,
			);
		},
	};
	for (const name of ["config:model-discovery-refresh", "model-discovery-refresh", "pi-model-discovery-refresh"] as const) {
		pi.registerCommand(name, command);
	}
}

type CommandCtx = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

function flushNotices(ctx: CommandCtx, notices: Notice[]): void {
	for (const notice of notices) notifyWithSource({ ctx, source: NOTICE_SOURCE, level: notice.level, message: notice.message });
}

async function addProviderFromPanel(options: {
	pi: ExtensionAPI;
	ctx: CommandCtx;
	provider: PanelProvider;
	runtime: DiscoveryRuntime;
	sink: NoticeSink;
}): Promise<void> {
	const { pi, ctx, provider, runtime, sink } = options;
	try {
		const { backup } = await persistNewProvider(provider);
		sink({ level: "info", message: i18n.t("written", { backup }) }, ctx);
	} catch (err) {
		sink({ level: "error", message: err instanceof Error ? err.message : String(err) }, ctx);
		return;
	}
	const entry: DiscoveryProviderEntry = {
		id: provider.id,
		name: provider.name || undefined,
		baseUrl: provider.baseUrl,
		apiKey: provider.apiKey || undefined,
		api: provider.api,
		modelApis: provider.modelApis,
	};
	const notices: Notice[] = [];
	const outcomes = await refreshProviders({
		pi,
		rawEntries: [entry],
		runtime,
		ctx,
		notices,
		signal: ctx.signal,
	});
	flushNotices(ctx, notices);
	const outcome = outcomes.get(provider.id);
	if (outcome?.models) {
		sink({ level: "info", message: i18n.t("discovered", { id: provider.id, count: outcome.models.length }) }, ctx);
	} else {
		sink({ level: "warning", message: i18n.t("firstFailed", { id: provider.id }) }, ctx);
	}
}

export default async function (pi: ExtensionAPI) {
	installNoticeRenderer(pi);
	const runtime: DiscoveryRuntime = {
		entries: new Map(),
		registeredSpecs: new Map(),
		registrationWaiters: new Map(),
		onlineSuccessSeq: new Map(),
		lastOnlineModels: new Map(),
		pendingNotices: [],
	};
	const sink: NoticeSink = (notice, ctx) => {
		if (ctx) notifyWithSource({ ctx, source: NOTICE_SOURCE, level: notice.level, message: notice.message });
		else runtime.pendingNotices.push(notice);
	};
	const { data, error } = await readModelsFile();
	if (error) {
		runtime.pendingNotices.push({ level: "warning", message: error });
	}
	const providers = pickDiscoveryProviders(data);

	for (const entry of providers) {
		if (!validateEntry(entry, runtime.pendingNotices)) continue;
		await ensureRegistered({ pi, entry, runtime, waitForSync: false });
	}

	registerDiscoveryCommand(pi, runtime, sink);
	registerRefreshCommand(pi, runtime, sink);

	pi.on("session_start", (_event, ctx) => {
		for (const notice of runtime.pendingNotices.splice(0)) {
			notifyWithSource({ ctx, source: NOTICE_SOURCE, level: notice.level, message: notice.message });
		}
	});
}
