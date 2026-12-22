/**
 * Live model discovery for providers that are defined only in `models.json`.
 *
 * Pi treats a `models.json` provider as static: its model list is exactly what
 * the file says, and `/model` never asks the endpoint what it actually serves.
 * This extension registers a `refreshModels` hook for providers named in
 * `modelRefreshProviders` (agent settings) or `PI_MODEL_REFRESH_PROVIDERS`, so
 * opening the model picker merges the endpoint's `/models` response into the
 * configured list.
 *
 * The endpoint is authoritative for which models exist: a configured model it
 * no longer serves disappears from the picker, while configured metadata is
 * never replaced. Newly discovered models are appended with minimal metadata;
 * add a `models.json` entry to curate one (context window, thinking levels,
 * cost, ...).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Api } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	getAgentDir,
	type ProviderConfig,
	type ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";

interface ModelDefinition extends ProviderModelConfig {
	// Accepted by models.json but missing from ProviderModelConfig.
	samplingParams?: unknown;
}

interface ProviderJson {
	name?: string;
	baseUrl?: string;
	api?: Api;
	apiKey?: string;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	models?: (Partial<ModelDefinition> & { id: string })[];
}

interface ModelsJson {
	providers?: Record<string, ProviderJson>;
}

interface LiveModel {
	id: string;
	contextWindow?: number;
	maxTokens?: number;
}

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;
const FETCH_TIMEOUT_MS = 10_000;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

async function readJson<T>(path: string): Promise<T | undefined> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function configuredProviderIds(): string[] {
	const fromEnvironment = process.env.PI_MODEL_REFRESH_PROVIDERS;
	if (fromEnvironment) {
		return fromEnvironment
			.split(",")
			.map((id) => id.trim())
			.filter(Boolean);
	}
	return [];
}

async function refreshProviderIds(): Promise<string[]> {
	const fromEnvironment = configuredProviderIds();
	if (fromEnvironment.length > 0) return fromEnvironment;
	const settings = await readJson<{ modelRefreshProviders?: unknown }>(join(getAgentDir(), "settings.json"));
	return Array.isArray(settings?.modelRefreshProviders)
		? settings.modelRefreshProviders.filter((id): id is string => typeof id === "string")
		: [];
}

function mergeCompat(
	providerCompat: Record<string, unknown> | undefined,
	modelCompat: Record<string, unknown> | undefined,
): ProviderModelConfig["compat"] {
	if (!providerCompat && !modelCompat) return undefined;
	return { ...providerCompat, ...modelCompat } as ProviderModelConfig["compat"];
}

function staticModels(provider: ProviderJson): ModelDefinition[] {
	const models: ModelDefinition[] = [];
	for (const definition of provider.models ?? []) {
		const api = definition.api ?? provider.api;
		const baseUrl = definition.baseUrl ?? provider.baseUrl;
		if (!api || !baseUrl) continue;
		models.push({
			id: definition.id,
			name: definition.name ?? definition.id,
			api,
			baseUrl,
			reasoning: definition.reasoning ?? false,
			thinkingLevelMap: definition.thinkingLevelMap,
			input: definition.input ?? ["text"],
			cost: definition.cost ?? ZERO_COST,
			contextWindow: definition.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
			maxTokens: definition.maxTokens ?? DEFAULT_MAX_TOKENS,
			samplingParams: definition.samplingParams,
			compat: mergeCompat(provider.compat, definition.compat as Record<string, unknown> | undefined),
		} as ModelDefinition);
	}
	return models;
}

function parseLiveModels(payload: unknown): LiveModel[] {
	const entries = Array.isArray(payload)
		? payload
		: typeof payload === "object" && payload !== null
			? Array.isArray((payload as { data?: unknown }).data)
				? (payload as { data: unknown[] }).data
				: Array.isArray((payload as { models?: unknown }).models)
					? (payload as { models: unknown[] }).models
					: []
			: [];
	const models: LiveModel[] = [];
	for (const entry of entries) {
		if (typeof entry === "string") {
			models.push({ id: entry });
			continue;
		}
		if (typeof entry !== "object" || entry === null) continue;
		const value = entry as Record<string, unknown>;
		const id = value.id ?? value.name ?? value.model;
		if (typeof id !== "string" || !id) continue;
		const contextWindow = [value.context_length, value.max_model_len, value.max_context_length].find(
			(candidate): candidate is number => typeof candidate === "number" && candidate > 0,
		);
		const maxTokens = [value.max_completion_tokens, value.max_output_tokens].find(
			(candidate): candidate is number => typeof candidate === "number" && candidate > 0,
		);
		models.push({ id, contextWindow, maxTokens });
	}
	return models;
}

function resolveHeaders(headers: Record<string, string> | undefined): Record<string, string> {
	const resolved: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers ?? {})) {
		resolved[name] = value.replace(/\$\{(\w+)\}|\$(\w+)/g, (match, braced, plain) => {
			return process.env[braced ?? plain] ?? match;
		});
	}
	return resolved;
}

async function fetchLiveModels(
	baseUrl: string,
	credential: { type: string; key?: unknown } | undefined,
	headers: Record<string, string> | undefined,
	signal: AbortSignal,
): Promise<LiveModel[] | undefined> {
	const requestHeaders: Record<string, string> = { accept: "application/json", ...resolveHeaders(headers) };
	if (credential?.type === "api_key" && typeof credential.key === "string" && credential.key) {
		requestHeaders.authorization = `Bearer ${credential.key}`;
	}
	const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
		headers: requestHeaders,
		signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
	});
	// Not every OpenAI-compatible endpoint implements /models; treat that as "nothing to discover".
	if (response.status === 404 || response.status === 405 || response.status === 501) return undefined;
	if (!response.ok) throw new Error(`GET /models returned HTTP ${response.status}`);
	return parseLiveModels(await response.json());
}

function infersReasoning(provider: ProviderJson): boolean {
	// The endpoint only reports IDs and context sizes, so capability metadata has
	// to come from the provider's declared compatibility settings.
	return provider.compat?.supportsReasoningEffort === true || typeof provider.compat?.thinkingFormat === "string";
}

function discoveredModel(
	provider: ProviderJson,
	live: LiveModel,
	fallbackApi: Api | undefined,
): ModelDefinition | undefined {
	const api = provider.api ?? fallbackApi;
	const baseUrl = provider.baseUrl;
	if (!api || !baseUrl) return undefined;
	const contextWindow = live.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	const reasoning = infersReasoning(provider);
	return {
		id: live.id,
		name: live.id,
		api,
		baseUrl,
		reasoning,
		// `max` needs an explicit mapping to be offered at all, and `off`/`minimal`
		// are never used here, so hide them by default. Effort-style APIs pass the
		// level name through.
		thinkingLevelMap: reasoning ? { off: null, minimal: null, max: "max" } : undefined,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow,
		maxTokens: Math.min(live.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow),
		compat: mergeCompat(provider.compat, undefined),
	};
}

export default async function (pi: ExtensionAPI): Promise<void> {
	const refreshIds = await refreshProviderIds();
	if (refreshIds.length === 0) return;

	const modelsPath = join(getAgentDir(), "models.json");
	const initial = await readJson<ModelsJson>(modelsPath);
	if (!initial?.providers) return;

	for (const providerId of refreshIds) {
		if (!initial.providers[providerId]?.baseUrl) continue;

		const refreshModels: NonNullable<ProviderConfig["refreshModels"]> = async (context) => {
			const config = (await readJson<ModelsJson>(modelsPath))?.providers?.[providerId];
			if (!config) return [];
			const configured = staticModels(config);
			if (!context.allowNetwork || context.signal.aborted || !config.baseUrl) return configured;

			let live: LiveModel[] | undefined;
			try {
				live = await fetchLiveModels(config.baseUrl, context.credential, config.headers, context.signal);
			} catch (error) {
				if (context.signal.aborted) return configured;
				throw error;
			}
			// An empty response is more likely a broken proxy than a provider with no
			// models, so keep the configured list in that case.
			if (!live?.length || context.signal.aborted) return configured;

			// The endpoint is authoritative for which models exist: configured entries
			// only supply metadata for models it still serves.
			const liveIds = new Set(live.map((entry) => entry.id));
			const merged = configured.filter((model) => liveIds.has(model.id));
			const known = new Set(merged.map((model) => model.id));
			const fallbackApi = configured[0]?.api;
			for (const entry of live) {
				if (known.has(entry.id)) continue;
				const model = discoveredModel(config, entry, fallbackApi);
				if (!model) continue;
				known.add(entry.id);
				merged.push(model);
			}
			return merged;
		};

		pi.registerProvider(providerId, { refreshModels });
	}
}
