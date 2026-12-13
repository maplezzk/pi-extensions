/**
 * 通用模型发现插件
 *
 * 读取 models.json 中带 "discoverModels": true 的 provider，请求
 * GET modelsUrl（缺省为 {baseUrl}/models）自动发现模型并注册，无需手写 models 数组。
 *
 * 配置方式（二选一）：
 * 1. pi 终端内执行 /config:model-discovery，交互式添加/删除/重新发现 provider（推荐）；
 * 2. 直接编辑 ~/.pi/agent/models.json：
 * {
 *   "providers": {
 *     "llm-proxy": {
 *       "name": "LLM Proxy",
 *       "baseUrl": "http://127.0.0.1:9000/pi/v1",
 *       "apiKey": "sk-1234",
 *       "api": "openai-completions",
 *       "discoverModels": true
 *     }
 *   }
 * }
 *
 * 行为约定：
 * - 统一以 Pi 原生刷新生命周期（ModelRuntime.refresh → refreshModels）为模型发现与持久化入口：
 *   每次 refreshModels 都会重读当前 models.json 配置，避免新凭据发送到旧端点；常规刷新与配置变更
 *   尽量复用 Pi 的代次、并发取消（context.signal）与发布队列（context.publish）。
 * - 持久化走 Pi 原生 ModelsStore（context.stored + context.publish({ persist })，落盘到 models-store.json）。
 *   配置指纹（baseUrl+api+modelsUrl+headers+compat 及静态鉴权凭据的解析摘要）以 SHA-256 保存于
 *   扩展专用的 discoveryFingerprint 字段，不占用远端 HTTP 校验用的 etag/lastModified，也不落盘明文密钥；
 *   若 store 中已存在非本扩展写入的条目（如 Pi 内置远端目录），不覆盖也不删除。
 * - 运行期临时覆盖凭据（如 setRuntimeApiKey）仅在内存返回发现结果，不写入持久化 store，避免撤销后误恢复。
 * - 离线阶段（allowNetwork=false，含启动、pi --list-models、pi -p、PI_OFFLINE）直接从 context.stored 恢复，
 *   不发起网络请求；无匹配缓存时返回 undefined，保留 models.json 手写 models 回退，同时不阻断后续在线阶段。
 * - 在线阶段（allowNetwork=true，如交互/RPC 后台刷新、打开 /model、/config:model-discovery-refresh）
 *   优先使用 Pi 解析传入的 context.credential（已涵盖运行期 key、auth.json api_key/oauth 及自动刷新、
 *   models.json apiKey 回落）；无鉴权本地服务（既无 auth.json 也无 models.json apiKey）在命令与面板中
 *   通过无 Authorization header 的发现路径拉取，并在整批未取消时经 allowNetwork=false 持久化。
 * - 命令/面板及直接 refreshModels（无 context.credential）遇到 "!command" 形式的 apiKey 会跳过并警告；
 *   Pi 自身的自动刷新在进入回调前由 Pi 核心解析凭据。
 * - 同一模型列表 URL+headers+compat 的多个 provider 共享进行中的发现请求，且单个调用方取消不会中断其他等待方。
 * - 错误提示中的 URL 会脱敏用户信息与常见密钥查询参数，不泄露凭据。
 * - provider 级 compat 会被合并进每个发现的模型；发现模型默认隐藏 xhigh/max，可用 provider.compat 覆盖。
 * - modelApis 按模型 ID 精确覆盖协议，未匹配的沿用 provider.api；覆盖值不写入持久化目录，改映射无需联网。
 * - 本插件不使用 console.*：所有用户可见消息走 notifyWithSource；
 *   加载期（无 ctx）产生的消息收集到 pendingNotices，session_start 时统一 flush。
 */

import type { Api, Credential, Model, ModelCostRates, ModelsStoreEntry, RefreshModelsContext } from "@earendil-works/pi-ai";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent";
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
const LOG_PREFIX = "[model-discovery]";
const STORE_FINGERPRINT_PREFIX = "pi-models-discovery:v1:";
const SENSITIVE_QUERY_PARAM = /^(?:api[_-]?key|key|token|access[_-]?token|auth|secret|password|sig|signature)$/i;
const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set<string>([...getBuiltinProviders(), "radius"]);
/** 本扩展的提示标签；短且唯一，便于在会话里定位来源。 */
const NOTICE_TAG = "models";
/** 提示标签颜色：所有扩展统一用弱化色，来源靠 tag 文本区分，不靠颜色。 */
const NOTICE_COLOR: NoticeColor = NOTICE_TAG_COLOR;
/** 本扩展的提示来源。 */
const NOTICE_SOURCE: NoticeSource = { tag: NOTICE_TAG, color: NOTICE_COLOR };

/** 用户可见消息（级别与 ctx.ui.notify 的 type 对齐）；供通知中继与无 ctx 的收集队列共用 */
interface Notice {
	level: "info" | "warning" | "error";
	message: string;
}

/** 用户可见消息的统一出口：带来源标签与颜色（有 UI 传入 ctx 时），否则交给外部回调转发 */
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

/**
 * 写入 Pi ModelsStore 的条目形态。
 * 不复用远端目录专用的 etag / lastModified，改用独立字段标识本扩展所有权与配置指纹。
 */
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

/** 进行中的共享发现请求；仅在所有等待方都取消后才中断底层 fetch。 */
interface InFlightFetch {
	controller: AbortController;
	promise: Promise<ProviderModelConfig[]>;
	waiters: number;
	settled: boolean;
}

type InFlightFetchMap = Map<string, InFlightFetch>;

/** 回退路径（无鉴权本地服务等）按单次操作隔离的待落盘条目，操作结束或取消后立即清理。 */
interface FallbackPersistItem {
	token: symbol;
	models: ProviderModelConfig[];
	storeEntry: DiscoveryStoreEntry;
}

/** 扩展实例内共享的运行期注册表；避免在 Pi 刷新生命周期之外维护第二套状态机。 */
interface DiscoveryRuntime {
	/** 当前已知的有效发现 provider 配置（供离线/面板快速比对，refreshModels 仍会重读 models.json）。 */
	entries: Map<string, ValidDiscoveryProviderEntry>;
	/** 已调用 pi.registerProvider 的基础元数据，仅在新增或 baseUrl/api 变化时重新注册。 */
	registeredSpecs: Map<string, { baseUrl: string; api: string }>;
	/** 进行中的共享发现请求映射。 */
	inFlight: InFlightFetchMap;
	/** 并发 refreshModels 共用一次 models.json 读取，确保同步进入 inFlight 去重。 */
	inFlightModelsRead?: Promise<{ data: Record<string, unknown>; error: string | null }>;
	/** 待从 models-store.json 清理（persist: null）的已删除 provider ID。 */
	pendingDeletes: Set<string>;
	/** 仅用于 Pi 跳过在线阶段的场景（无鉴权本地服务或自定义 OAuth）按操作隔离的待落盘队列。 */
	fallbackPendingPersist: Map<string, FallbackPersistItem>;
	/** 等待 registerProvider 触发的内部离线 refresh 完成的通知回调，避免打断随后的在线 refresh。 */
	registrationWaiters: Map<string, Array<() => void>>;
	/** 记录每次真实在线发现成功发布的递增序号与模型列表，避免刷新命令误报成功。 */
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

/** 脱敏底层 fetch/解析异常文本中可能回显的完整 URL 与请求头凭据（含多行 token 及其转义形态）。 */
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
		const candidates = [value];
		if (value.startsWith("Bearer ") && value.length > 7) {
			candidates.push(value.slice(7));
		}
		for (const secret of candidates) {
			out = out.replaceAll(secret, "[REDACTED]");
			const escaped = JSON.stringify(secret).slice(1, -1);
			if (escaped && escaped !== secret) {
				out = out.replaceAll(escaped, "[REDACTED]");
			}
		}
	}
	return out.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
}

function resolveStaticFingerprintAuth(entry: DiscoveryProviderEntry): { authInput: unknown; env?: Record<string, string> } {
	const stored = readStoredCredential(entry.id);
	if (stored) {
		if (stored.type === "api_key") {
			const resolved = typeof stored.key === "string" ? resolveEnvValue(stored.key, stored.env) : undefined;
			const effectiveKey = resolved ? (resolved.error ? stored.key : (resolved.value ?? "")) : "";
			return {
				authInput: ["auth_api_key", effectiveKey, canonicalizeJson(stored.env ?? {})],
				env: stored.env,
			};
		}
		if (stored.type === "oauth") {
			return { authInput: ["auth_oauth", stored.access ?? "", stored.refresh ?? ""] };
		}
	}
	if (entry.apiKey !== undefined) {
		const resolved = resolveEnvValue(entry.apiKey);
		const effectiveKey = resolved.error ? entry.apiKey : (resolved.value ?? "");
		return { authInput: ["models_api_key", effectiveKey] };
	}
	return { authInput: undefined };
}

function resolveStaticFingerprintHeaders(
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
 * 缓存失效指纹：对影响发现结果的配置字段、解析后的环境变量值与 auth.json 静态凭据做 SHA-256 摘要，
 * 存入扩展专用的 discoveryFingerprint 字段，避免明文 apiKey、OAuth token 或自定义 headers 落盘。
 */
export function providerFingerprint(entry: DiscoveryProviderEntry): string {
	const { authInput, env } = resolveStaticFingerprintAuth(entry);
	const resolvedHeaders = resolveStaticFingerprintHeaders(entry.headers, env);
	const payload = JSON.stringify([
		entry.baseUrl ?? "",
		entry.api ?? "",
		canonicalizeJson(resolvedHeaders),
		canonicalizeJson(entry.compat ?? {}),
		...(entry.modelsUrl ? [entry.modelsUrl] : []),
		...(authInput !== undefined ? [authInput] : []),
	]);
	const digest = createHash("sha256").update(payload).digest("hex");
	return `${STORE_FINGERPRINT_PREFIX}${digest}`;
}

/**
 * 判断 refreshModels 收到的是否为运行期临时覆盖凭据（如 setRuntimeApiKey）。
 * 临时凭据的发现结果仅在内存返回，不写入持久化 models-store.json，避免移除临时凭据后误恢复旧结果。
 */
function isTemporaryRuntimeCredential(
	entry: DiscoveryProviderEntry,
	contextCredential: Credential | undefined,
): boolean {
	if (!contextCredential || contextCredential.type !== "api_key") return false;
	const stored = readStoredCredential(entry.id);
	if (stored) {
		if (stored.type !== "api_key") return true;
		const resolved = typeof stored.key === "string" ? resolveEnvValue(stored.key, stored.env) : undefined;
		if (resolved?.error) return true;
		const expectedKey = resolved ? (resolved.value ?? undefined) : undefined;
		return contextCredential.key !== expectedKey;
	}
	if (entry.apiKey !== undefined) {
		const resolved = resolveEnvValue(entry.apiKey);
		if (resolved.error) return true;
		return contextCredential.key !== (resolved.value ?? undefined);
	}
	return Boolean(contextCredential.key);
}

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return new DOMException("The operation was aborted.", "AbortError");
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(abortError(signal));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(abortError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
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

/** 并发 refreshModels 共用一次进行中的 models.json 读取，减少重复磁盘 I/O 并保持同拍进入去重池。 */
function readModelsFileCoalesced(runtime: DiscoveryRuntime): Promise<{ data: Record<string, unknown>; error: string | null }> {
	if (!runtime.inFlightModelsRead) {
		const pending = readModelsFile().finally(() => {
			if (runtime.inFlightModelsRead === pending) {
				runtime.inFlightModelsRead = undefined;
			}
		});
		runtime.inFlightModelsRead = pending;
	}
	return runtime.inFlightModelsRead;
}

/** 读取当前 models.json 中指定 provider 的最新合法配置，避免把新凭据发往旧端点。 */
async function readFreshProviderEntry(
	providerId: string,
	runtime: DiscoveryRuntime,
): Promise<ValidDiscoveryProviderEntry | undefined> {
	const { data, error } = await readModelsFileCoalesced(runtime);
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
 * 不执行 "!command"，遇到时返回 error。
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
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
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
 * 内置 provider 即便冷启动时 context.stored 为空，也绝不覆盖 Pi 在同一次 refresh 中写入的原生目录。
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

/** 将基础模型列表包装为 Pi ModelsStoreEntry（使用 provider 默认 api，不持久化 modelApis 覆盖值，不写 etag/lastModified）。 */
function toStoreEntry(
	entry: ValidDiscoveryProviderEntry,
	models: readonly ProviderModelConfig[],
	checkedAt = Date.now(),
): DiscoveryStoreEntry {
	return {
		discoveryFingerprint: providerFingerprint(entry),
		checkedAt,
		models: models.map((model) => ({
			...model,
			api: entry.api as Api,
			provider: entry.id,
			baseUrl: entry.baseUrl,
		})) as Model<Api>[],
	};
}

function isValidStoredModel(value: unknown, providerId: string): value is Model<Api> {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.id !== "string" || candidate.id.length === 0) return false;
	if (typeof candidate.provider === "string" && candidate.provider !== providerId) return false;
	return true;
}

function normalizeStoredModels(
	models: readonly Model<Api>[],
	providerCompat: Record<string, unknown> | undefined,
): ProviderModelConfig[] {
	return models.map((model) => {
		const validInput = Array.isArray(model.input)
			? model.input.filter((item): item is "text" | "image" => item === "text" || item === "image")
			: [];
		const input: ProviderModelConfig["input"] = validInput.length > 0
			? (validInput.includes("text") ? validInput : ["text", ...validInput])
			: ["text", "image"];
		return {
			id: model.id,
			name: nonEmptyString(model.name) ?? model.id,
			// 按当前 provider.compat 重建推理/thinkingLevelMap/compat，保持离线可用并兼容旧缓存条目。
			...modelThinking(providerCompat, typeof model.reasoning === "boolean" ? model.reasoning : undefined),
			input,
			cost: {
				input: nonNegativeCost(model.cost?.input) ?? 0,
				output: nonNegativeCost(model.cost?.output) ?? 0,
				cacheRead: nonNegativeCost(model.cost?.cacheRead) ?? 0,
				cacheWrite: nonNegativeCost(model.cost?.cacheWrite) ?? 0,
			},
			contextWindow: positiveTokenLimit(model.contextWindow) ?? 1_000_000,
			maxTokens: positiveTokenLimit(model.maxTokens) ?? 65_536,
		};
	});
}

/** 校验并还原 Pi ModelsStore 中的持久化条目；非本扩展条目、指纹不匹配或内容为空时返回 undefined。 */
function restoreStoredModels(
	entry: ValidDiscoveryProviderEntry,
	stored: Readonly<ModelsStoreEntry> | undefined,
): ProviderModelConfig[] | undefined {
	if (!isOwnedStoreEntry(stored)) return undefined;
	if (stored.discoveryFingerprint !== providerFingerprint(entry)) return undefined;
	if (!Array.isArray(stored.models) || stored.models.length === 0) return undefined;
	const valid = stored.models.filter((model) => isValidStoredModel(model, entry.id));
	if (valid.length === 0) return undefined;
	return normalizeStoredModels(valid, entry.compat);
}

/** 模型列表的完整 URL；未配置时沿用 {baseUrl}/models。 */
function getModelsUrl(entry: DiscoveryProviderEntry): string {
	return entry.modelsUrl || `${(entry.baseUrl ?? "").replace(/\/+$/, "")}/models`;
}

/** 检查该 provider 在命令/面板路径下生效的静态 apiKey 是否为本扩展不主动执行的 "!command"。 */
function hasUnsupportedCommandKey(entry: DiscoveryProviderEntry, ctx?: CommandCtx): boolean {
	if (ctx?.modelRegistry?.getProviderAuthStatus?.(entry.id)?.source === "runtime") {
		return false;
	}
	const stored = readStoredCredential(entry.id);
	if (stored) {
		return stored.type === "api_key" && typeof stored.key === "string" && stored.key.startsWith("!");
	}
	return typeof entry.apiKey === "string" && entry.apiKey.startsWith("!");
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
 * 同步解析发现请求的鉴权凭据：
 * 1. 优先使用 Pi 在 refreshModels(context) 中已解析好的 context.credential（含运行期 key、auth.json、刷新后的 OAuth）；
 * 2. 无 context.credential 时（如直接调用 refreshModels 或无鉴权/自定义 OAuth 回退路径），
 *    依次读取 auth.json（api_key / oauth）再回落到 models.json 的 apiKey；无鉴权本地服务返回空。
 */
function resolveDiscoveryAuthSync(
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

	const stored = readStoredCredential(entry.id);
	if (stored) {
		if (stored.type === "oauth") {
			return { apiKey: stored.access || undefined };
		}
		if (stored.type === "api_key") {
			if (typeof stored.key === "string") {
				const resolved = resolveEnvValue(stored.key, stored.env);
				if (resolved.error) {
					throw new Error(`apiKey ${resolved.error}`);
				}
				return { apiKey: resolved.value || undefined, env: stored.env };
			}
			return { env: stored.env };
		}
	}

	if (entry.apiKey !== undefined) {
		const resolved = resolveEnvValue(entry.apiKey);
		if (resolved.error) {
			throw new Error(`apiKey ${resolved.error}`);
		}
		return { apiKey: resolved.value || undefined };
	}

	return {};
}

/** 逐 provider 同步组装发现请求的 URL 与 header，确保并发 refreshModels 在同一微任务内共享去重键。 */
function prepareFetchRequest(
	entry: DiscoveryProviderEntry,
	notices: Notice[],
	contextCredential?: Credential,
): PreparedFetchRequest {
	if (!entry.baseUrl) {
		throw new Error(i18n.t("missingBaseUrl"));
	}
	const auth = resolveDiscoveryAuthSync(entry, contextCredential);
	const headers: Record<string, string> = {};
	for (const [key, rawValue] of Object.entries(entry.headers ?? {})) {
		const resolved = resolveEnvValue(rawValue, auth.env);
		if (resolved.error) {
			notices.push({
				level: "warning",
				message: `${LOG_PREFIX} ${i18n.t("headerSkipped", { id: entry.id, key, reason: resolved.error })}`,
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
		.filter((model) => model !== undefined)
		.map((model) => buildModel(model, providerCompat));
	if (models.length === 0) {
		throw new Error(i18n.t("emptyModelList", { url: safeUrl }));
	}
	return models;
}

function fetchCacheKey(request: PreparedFetchRequest, providerCompat: Record<string, unknown> | undefined): string {
	const payload = JSON.stringify([request.url, canonicalizeJson(request.headers), canonicalizeJson(providerCompat ?? {})]);
	return createHash("sha256").update(payload).digest("hex");
}

/**
 * 共享进行中的发现请求（同 URL+headers+compat 复用一次 fetch），
 * 但每个等待方的 AbortSignal 独立竞争：仅在最后一个等待方取消时才中止底层 fetch。
 */
async function fetchShared(options: {
	inFlight: InFlightFetchMap;
	entry: DiscoveryProviderEntry;
	notices: Notice[];
	signal?: AbortSignal;
	contextCredential?: Credential;
}): Promise<ProviderModelConfig[]> {
	const { inFlight, entry, notices, signal, contextCredential } = options;
	if (signal?.aborted) throw abortError(signal);
	const request = prepareFetchRequest(entry, notices, contextCredential);
	const cacheKey = fetchCacheKey(request, entry.compat);

	let pending = inFlight.get(cacheKey);
	if (!pending) {
		const controller = new AbortController();
		const created: InFlightFetch = {
			controller,
			promise: executeFetchRequest(request, entry.compat, controller.signal),
			waiters: 0,
			settled: false,
		};
		// 挂载吞错回调，防止所有等待方取消后中止底层 fetch 触发未处理的 rejection。
		void created.promise
			.catch(() => {})
			.finally(() => {
				created.settled = true;
				if (inFlight.get(cacheKey) === created) {
					inFlight.delete(cacheKey);
				}
			});
		pending = created;
		inFlight.set(cacheKey, pending);
	}

	pending.waiters++;
	try {
		return await raceWithAbortSignal(pending.promise, signal);
	} finally {
		pending.waiters--;
		if (!pending.settled && pending.waiters === 0 && inFlight.get(cacheKey) === pending) {
			inFlight.delete(cacheKey);
			pending.controller.abort();
		}
	}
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
 * - pendingDeletes：仅当 store entry 归本扩展所有时通过 context.publish({ persist: null }) 删除；
 * - allowNetwork=false：从 context.stored 按指纹还原（或落盘无鉴权回退路径的结果）；无缓存返回 undefined，
 *   保留 models.json 手写回退且不阻断后续 allowNetwork=true 阶段；
 * - allowNetwork=true：用 Pi 传入的 context.credential 在线拉取，仅当 store 条目不属于其他来源且非运行期临时凭据时
 *   通过 context.publish({ persist }) 持久化，全程遵守 context.signal。
 */
function createRefreshModels(providerId: string, runtime: DiscoveryRuntime) {
	return async (context: RefreshModelsContext): Promise<ProviderModelConfig[]> => {
		const signal = context.signal;
		if (signal?.aborted) throw abortError(signal);

		if (runtime.pendingDeletes.has(providerId)) {
			if (!BUILTIN_PROVIDER_IDS.has(providerId) && isOwnedStoreEntry(context.stored)) {
				const published = await context.publish({ persist: null });
				if (signal?.aborted) throw abortError(signal);
				if (published) runtime.pendingDeletes.delete(providerId);
			} else {
				runtime.pendingDeletes.delete(providerId);
			}
			return undefined as unknown as ProviderModelConfig[];
		}

		// 重读当前 models.json 配置，防止手改 baseUrl/modelsUrl + apiKey 后把新凭据发往旧地址。
		const entry = await readFreshProviderEntry(providerId, runtime);
		if (signal?.aborted) throw abortError(signal);
		if (!entry) {
			notifyRegistrationSettled(runtime, providerId);
			return undefined as unknown as ProviderModelConfig[];
		}

		if (!context.allowNetwork) {
			try {
				const pendingFallback = runtime.fallbackPendingPersist.get(providerId);
				if (pendingFallback) {
					let published = true;
					if (!isForeignStoreOwner(providerId, context.stored, entry)) {
						published = await context.publish({ persist: pendingFallback.storeEntry });
						if (signal?.aborted) throw abortError(signal);
					}
					if (published && runtime.fallbackPendingPersist.get(providerId) === pendingFallback) {
						runtime.fallbackPendingPersist.delete(providerId);
					}
					return applyProviderDefaults(pendingFallback.models, entry);
				}
				const restored = restoreStoredModels(entry, context.stored);
				if (restored) {
					return applyProviderDefaults(restored, entry);
				}
				return undefined as unknown as ProviderModelConfig[];
			} finally {
				notifyRegistrationSettled(runtime, providerId);
			}
		}

		const refreshed = await fetchShared({
			inFlight: runtime.inFlight,
			entry,
			notices: runtime.pendingNotices,
			signal,
			contextCredential: context.credential,
		});
		if (signal?.aborted) throw abortError(signal);

		const applied = applyProviderDefaults(refreshed, entry);
		const shouldPersist = !isForeignStoreOwner(providerId, context.stored, entry)
			&& !isTemporaryRuntimeCredential(entry, context.credential);

		const published = shouldPersist
			? await context.publish({ persist: toStoreEntry(entry, refreshed) })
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
		notices.push({ level: "warning", message: `${LOG_PREFIX} ${entry.id}: ${i18n.t("invalidModelApis")}` });
		return false;
	}
	if (!entry.baseUrl || !entry.api) {
		notices.push({
			level: "warning",
			message: `${LOG_PREFIX} ${entry.id}: ${i18n.t("missingConfig", { field: !entry.baseUrl ? "baseUrl" : "api" })}`,
		});
		return false;
	}
	return true;
}

/**
 * 确保 provider 已向 Pi 注册；若已注册且 baseUrl/api 未变则仅热更新 entries，
 * 避免重复 registerProvider 触发多余的 rebuildProviders()。
 * 在运行期（有 ctx.modelRegistry）新注册或变更 baseUrl/api 时，等待其伴随的离线刷新落地，
 * 防止随后的在线刷新被未等待的 clearProviders() 中断。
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

/**
 * 判断 Pi 的 Models.refresh({ allowNetwork: true }) 是否会实际执行该 provider 的在线阶段。
 * Pi 在 resolveRefreshCredential 返回 undefined 时会跳过在线阶段（典型场景：无鉴权本地服务 Ollama/vLLM，
 * 或自定义 provider 在 auth.json 中存了 oauth 但未注册 oauth handler）。
 */
async function canPiRunOnlineRefresh(entry: ValidDiscoveryProviderEntry, ctx?: CommandCtx): Promise<boolean> {
	if (!ctx?.modelRegistry?.refresh) return false;
	const status = ctx.modelRegistry.getProviderAuthStatus?.(entry.id);
	if (status?.source === "runtime") return true;
	const stored = readStoredCredential(entry.id);
	if (stored) {
		if (stored.type === "oauth") {
			const auth = await ctx.modelRegistry.getProviderAuth?.(entry.id).catch(() => undefined);
			return auth !== undefined;
		}
		if (stored.type === "api_key") {
			if (typeof stored.key === "string" && resolveEnvValue(stored.key, stored.env).error) {
				return false;
			}
			return true;
		}
	}
	if (entry.apiKey !== undefined) {
		return true;
	}
	if (status?.configured) return true;
	const auth = await ctx.modelRegistry.getProviderAuth?.(entry.id).catch(() => undefined);
	return auth !== undefined;
}

interface RefreshOutcome {
	entry: ValidDiscoveryProviderEntry;
	models: ProviderModelConfig[] | null;
	error?: string;
}

/**
 * 统一的显式刷新调度器（供 /config:model-discovery-refresh 与配置面板动作共用）：
 * - 所有由 Pi 鉴权的 provider 统一直走 ctx.modelRegistry.refresh({ providers, allowNetwork: true, force: true })，
 *   通过 onlineSuccessSeq 确认真实在线发布成功（避免跳过/被取代的刷新误报成功）；
 * - 无鉴权本地服务（及 Pi 跳过在线阶段的条目）并发拉取并按本次操作隔离落盘，取消或失败时自动清理；
 * - "!command" 凭据在进入 Pi 刷新前拦截（除非已有 runtime API key 覆盖）。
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
	if (signal?.aborted) return outcomes;

	const piRefreshEntries: ValidDiscoveryProviderEntry[] = [];
	const fallbackEntries: ValidDiscoveryProviderEntry[] = [];

	for (const entry of validEntries) {
		if (hasUnsupportedCommandKey(entry, ctx)) {
			const reason = `apiKey ${i18n.t("commandValueUnsupported")}`;
			notices.push({
				level: "warning",
				message: `${LOG_PREFIX} ${i18n.t("discoveryFailed", { id: entry.id, reason })}`,
			});
			outcomes.set(entry.id, { entry, models: null, error: reason });
			continue;
		}
		if (await canPiRunOnlineRefresh(entry, ctx)) {
			piRefreshEntries.push(entry);
		} else {
			fallbackEntries.push(entry);
		}
	}

	const tasks: Promise<void>[] = [];

	// 1. 主链路：交给 Pi 原生 ModelRegistry.refresh 统一调度（并发、代次安全、含完整鉴权与 OAuth 刷新）。
	if (piRefreshEntries.length > 0 && ctx?.modelRegistry?.refresh) {
		tasks.push((async () => {
			const beforeSeq = new Map<string, number>();
			for (const entry of piRefreshEntries) {
				beforeSeq.set(entry.id, runtime.onlineSuccessSeq.get(entry.id) ?? 0);
			}
			const result = await ctx.modelRegistry.refresh({
				providers: piRefreshEntries.map((entry) => entry.id),
				allowNetwork: true,
				force: true,
				signal,
			});
			if (result.aborted || signal?.aborted) return;
			for (const entry of piRefreshEntries) {
				const err = result.errors.get(entry.id);
				if (err) {
					const reason = err instanceof Error ? err.message : String(err);
					notices.push({
						level: "warning",
						message: `${LOG_PREFIX} ${i18n.t("discoveryFailed", { id: entry.id, reason })}`,
					});
					outcomes.set(entry.id, { entry, models: null, error: reason });
					continue;
				}
				const afterSeq = runtime.onlineSuccessSeq.get(entry.id) ?? 0;
				const publishedModels = runtime.lastOnlineModels.get(entry.id);
				if (afterSeq > (beforeSeq.get(entry.id) ?? 0) && publishedModels) {
					outcomes.set(entry.id, { entry, models: publishedModels });
				} else {
					const reason = i18n.t("refreshSkipped");
					notices.push({
						level: "warning",
						message: `${LOG_PREFIX} ${i18n.t("discoveryFailed", { id: entry.id, reason })}`,
					});
					outcomes.set(entry.id, { entry, models: null, error: reason });
				}
			}
		})());
	}

	// 2. 回退链路：仅用于无鉴权本地服务（Pi 会跳过 Phase 2）或无 modelRegistry 的环境，仍共享同一 inFlight 去重池。
	if (fallbackEntries.length > 0) {
		tasks.push((async () => {
			const opToken = Symbol("fallback-refresh");
			const staged = new Map<string, { entry: ValidDiscoveryProviderEntry; models: ProviderModelConfig[]; applied: ProviderModelConfig[]; storeEntry: DiscoveryStoreEntry }>();

			await Promise.all(fallbackEntries.map(async (entry) => {
				try {
					const models = await fetchShared({
						inFlight: runtime.inFlight,
						entry,
						notices,
						signal,
					});
					if (signal?.aborted) return;
					staged.set(entry.id, {
						entry,
						models,
						applied: applyProviderDefaults(models, entry),
						storeEntry: toStoreEntry(entry, models),
					});
				} catch (err) {
					if (signal?.aborted) return;
					const reason = err instanceof Error ? err.message : String(err);
					notices.push({
						level: "warning",
						message: `${LOG_PREFIX} ${i18n.t("discoveryFailed", { id: entry.id, reason })}`,
					});
					outcomes.set(entry.id, { entry, models: null, error: reason });
				}
			}));

			if (signal?.aborted) return;

			if (ctx?.modelRegistry?.refresh) {
				for (const [id, item] of staged) {
					runtime.fallbackPendingPersist.set(id, {
						token: opToken,
						models: item.models,
						storeEntry: item.storeEntry,
					});
				}
				try {
					const offlineResult = await ctx.modelRegistry.refresh({
						providers: fallbackEntries.map((entry) => entry.id),
						allowNetwork: false,
						signal,
					});
					if (offlineResult.aborted || signal?.aborted) return;
					for (const [id, item] of staged) {
						const persistErr = offlineResult.errors.get(id);
						if (persistErr) {
							const reason = persistErr instanceof Error ? persistErr.message : String(persistErr);
							notices.push({
								level: "warning",
								message: `${LOG_PREFIX} ${i18n.t("discoveryFailed", { id, reason })}`,
							});
							outcomes.set(id, { entry: item.entry, models: null, error: reason });
						} else if (runtime.fallbackPendingPersist.get(id)?.token === opToken) {
							// 本次操作的待落盘条目未被消费（例如被并发刷新取代），不误报成功。
							const reason = i18n.t("refreshSkipped");
							notices.push({
								level: "warning",
								message: `${LOG_PREFIX} ${i18n.t("discoveryFailed", { id, reason })}`,
							});
							outcomes.set(id, { entry: item.entry, models: null, error: reason });
						} else {
							outcomes.set(id, { entry: item.entry, models: item.applied });
						}
					}
				} finally {
					for (const id of staged.keys()) {
						if (runtime.fallbackPendingPersist.get(id)?.token === opToken) {
							runtime.fallbackPendingPersist.delete(id);
						}
					}
				}
			} else {
				for (const [id, item] of staged) {
					pi.registerProvider(id, {
						baseUrl: item.entry.baseUrl,
						api: item.entry.api as Api,
						models: item.applied,
						refreshModels: createRefreshModels(id, runtime),
					});
					outcomes.set(id, { entry: item.entry, models: item.applied });
				}
			}
		})());
	}

	await Promise.all(tasks);
	return outcomes;
}

/**
 * 把带 discoverModels 标记的 provider 转成面板读的形态。
 * 面板不直接碰磁盘，改完由 persistProvider 写回 models.json。
 */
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

/** 读取当前 models.json 里所有带发现标记的 provider，供面板渲染。 */
async function readPanelProviders(): Promise<{ providers: PanelProvider[]; error: string | null }> {
	const { data, error } = await readModelsFile();
	if (error) return { providers: [], error };
	return { providers: pickDiscoveryProviders(data).map(toPanelProvider), error: null };
}

/**
 * 面板改一个 provider 的字段后写回 models.json。
 * 沿用原条目的其余字段（headers/compat 等面板不管的键），只覆盖面板可编辑字段。
 */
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

/** 新增 provider 时写入 models.json 的条目。 */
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

/** 从 models.json 删掉一个 provider 条目。 */
async function deleteProvider(id: string): Promise<{ backup: string }> {
	const { data, error } = await readModelsFile();
	if (error) throw new Error(error);
	const providers = (data.providers ?? {}) as Record<string, Record<string, unknown>>;
	delete providers[id];
	data.providers = providers;
	return writeModelsFile(data);
}

/**
 * 面板字段改动后按当前 models.json 重新同步 provider：
 * - 若配置指纹未变（如仅改 modelApis 或显示名），通过 allowNetwork=false 离线恢复并重新应用配置，零网络请求；
 * - 若配置指纹已变或尚无已存储目录，走统一刷新链路在线发现并持久化。
 */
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
		runtime.fallbackPendingPersist.delete(entry.id);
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
		const restored = ctx.modelRegistry.getAll().filter((m) => m.provider === entry.id);
		if (restored.length > 0) return;
	}

	await refreshProviders({ pi, rawEntries: [entry], runtime, ctx, notices, signal: ctx?.signal });
}

/** 删除 provider 时经 Pi 的 context.publish({ persist: null }) 清理属于本扩展的 models-store.json 条目。 */
async function clearStoredProvider(options: {
	pi: ExtensionAPI;
	provider: PanelProvider;
	runtime: DiscoveryRuntime;
	ctx?: CommandCtx;
}): Promise<void> {
	const { pi, provider, runtime, ctx } = options;
	if (!ctx?.modelRegistry?.refresh) return;
	runtime.pendingDeletes.add(provider.id);
	if (!runtime.registeredSpecs.has(provider.id)) {
		const placeholder: ValidDiscoveryProviderEntry = {
			id: provider.id,
			baseUrl: provider.baseUrl || "https://invalid.local",
			api: provider.api || "openai-completions",
		};
		await ensureRegistered({ pi, entry: placeholder, runtime, waitForSync: true });
	}
	await ctx.modelRegistry.refresh({ providers: [provider.id], allowNetwork: false });
	runtime.pendingDeletes.delete(provider.id);
}

/** 按 id 从 models.json 现读一个 provider 条目；没有发现标记时返回 undefined。 */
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
	/** 面板读 provider 列表、写回 models.json，并把改动即时注册到运行期。 */
	const openPanel = async (ctx: CommandCtx): Promise<void> => {
		const first = await readPanelProviders();
		if (first.error) {
			sink({ level: "error", message: `${LOG_PREFIX} ${first.error}` }, ctx);
			return;
		}
		let providers = first.providers;
		/**
		 * 变更队列。
		 *
		 * SettingsList 的 onChange 是同步回调，无法 await，所以写盘+重新注册按顺序排成一条链；
		 * 面板关闭后等这条链清空，保证最后一次改动已落盘并已注册（不静默丢改动）。
		 */
		let pendingChange: Promise<void> = Promise.resolve();
		/** 把一个变更追加到队尾，保证先后顺序与面板操作一致。 */
		const enqueue = (change: () => Promise<void>): void => {
			pendingChange = pendingChange.then(change);
		};
		await openDiscoveryPanel(ctx, {
			getProviders: () => providers,
			onProviderChange: (provider) => {
				// 面板下一次读到的必须是刚改过的值，所以内存副本同步更新，落盘排队跟上。
				providers = providers.map((current) => (current.id === provider.id ? provider : current));
				enqueue(async () => {
					const notices: Notice[] = [];
					try {
						await persistProvider(provider);
					} catch (err) {
						flushNotices(ctx, [{
							level: "error",
							message: `${LOG_PREFIX} ${err instanceof Error ? err.message : String(err)}`,
						}]);
						return;
					}
					const entry = await readProviderEntry(provider.id);
					if (!entry) {
						runtime.entries.delete(provider.id);
						runtime.registeredSpecs.delete(provider.id);
						runtime.fallbackPendingPersist.delete(provider.id);
						pi.unregisterProvider(provider.id);
						if (ctx.modelRegistry?.refresh) {
							await ctx.modelRegistry.refresh({ providers: [provider.id], allowNetwork: false });
						}
					} else {
						await reloadProvider({ pi, entry, runtime, notices, ctx });
					}
					// 面板行上的当前值来自本地副本，网络提示照常发出来，不静默降级。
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
					// 也走同一条队列：保证“改字段”与“立即重新发现”不会交叠写盘。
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
					/** 删除结果；由队列里的那段代码写入。 */
					let removed = false;
					enqueue(async () => {
						try {
							const { backup } = await deleteProvider(provider.id);
							await clearStoredProvider({ pi, provider, runtime, ctx });
							runtime.entries.delete(provider.id);
							runtime.registeredSpecs.delete(provider.id);
							runtime.fallbackPendingPersist.delete(provider.id);
							pi.unregisterProvider(provider.id);
							if (ctx.modelRegistry?.refresh) {
								await ctx.modelRegistry.refresh({ providers: [provider.id], allowNetwork: false });
							}
							sink({ level: "info", message: i18n.t("removed", { id: provider.id, backup }) }, ctx);
							removed = true;
						} catch (err) {
							sink({ level: "error", message: `${LOG_PREFIX} ${err instanceof Error ? err.message : String(err)}` }, ctx);
						}
					});
					await pendingChange;
					return removed;
				},
			},
		});
		// 面板已关，但队列里可能还有写盘与重新注册；等它们完成再返回。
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
				sink({ level: "error", message: `${LOG_PREFIX} ${error}` }, ctx);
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
							message: `${LOG_PREFIX} ${i18n.t("discoveredInfo", { id: entry.id, count: outcome.models.length, models: outcome.models.map((m) => m.id).join(", ") })}`,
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

/** 将收集到的 Notice 逐条经来源包装后 flush 到 UI */
function flushNotices(ctx: CommandCtx, notices: Notice[]): void {
	for (const notice of notices) notifyWithSource({ ctx, source: NOTICE_SOURCE, level: notice.level, message: notice.message });
}

/** /config:model-discovery 新增 provider：写回 models.json 后立刻做首次发现。 */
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
		sink({ level: "error", message: `${LOG_PREFIX} ${err instanceof Error ? err.message : err}` }, ctx);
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
	// 提示画成会话区里的带底色消息块；渲染器在本包这个模块实例里注册一次。
	installNoticeRenderer(pi);
	const runtime: DiscoveryRuntime = {
		entries: new Map(),
		registeredSpecs: new Map(),
		inFlight: new Map(),
		pendingDeletes: new Set(),
		fallbackPendingPersist: new Map(),
		registrationWaiters: new Map(),
		onlineSuccessSeq: new Map(),
		lastOnlineModels: new Map(),
		pendingNotices: [],
	};
	// 有 UI 时走统一来源包装；无 UI 时退到队列收集，不静默丢掉提示
	const sink: NoticeSink = (notice, ctx) => {
		if (ctx) notifyWithSource({ ctx, source: NOTICE_SOURCE, level: notice.level, message: notice.message });
		else runtime.pendingNotices.push(notice);
	};
	const { data, error } = await readModelsFile();
	if (error) {
		runtime.pendingNotices.push({ level: "warning", message: `${LOG_PREFIX} ${error}` });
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
