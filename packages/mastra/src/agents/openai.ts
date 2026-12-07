import { PlatformError } from "@isolate/shared";
import {
	isValidModelIdSyntax,
	OPENAI_DEFAULT_MODEL_ID,
	OPENAI_PROVIDER_ID,
	parseValidatedApiKey,
	parseValidatedHttpsUrl,
	parseValidatedModelId,
} from "./model-env";
import type { OpenAICompatibleModelConfig } from "./types";

/**
 * Official OpenAI API adapter configuration (Issue #2).
 *
 * Uses server-side operator credentials (`OPENAI_API_KEY`) against OpenAI's
 * official HTTPS API (`https://api.openai.com/v1` by default). Model selection
 * validates identifier syntax (`^[a-zA-Z0-9._:-]+$`) rather than pinning a
 * closed allowlist, and routes GPT-6/Codex models (or `OPENAI_API_MODE=responses`)
 * through OpenAI's Responses API cleanly.
 *
 * Consumer-session tokens, browser automation and request-selected endpoints
 * are out of scope.
 */
export { OPENAI_DEFAULT_MODEL_ID, OPENAI_PROVIDER_ID };
export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

export const OPENAI_API_MODES = ["auto", "chat", "responses"] as const;
export type OpenAIApiModeSetting = (typeof OPENAI_API_MODES)[number];
export type OpenAIWireApi = "chat" | "responses";

/** Known OpenAI API model presets (syntax validation allows any valid model ID). */
export const OPENAI_SUPPORTED_MODEL_IDS = Object.freeze([
	"gpt-4.1",
	"gpt-4.1-mini",
	"gpt-4.1-nano",
	"gpt-4o",
	"gpt-4o-mini",
	"gpt-5",
	"gpt-5-mini",
	"gpt-5-nano",
	"gpt-5.1",
	"gpt-5.2",
	"gpt-5.3-codex",
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.4-nano",
	"gpt-6-luna",
	"gpt-6-sol",
	"o3",
	"o3-mini",
	"o4-mini",
] as const);

export type SupportedOpenAIModelId = string;

/**
 * Validates any OpenAI model identifier against safe character/length bounds
 * (`^[a-zA-Z0-9._:-]+$`, max 200 chars), never restricting callers to a fixed model.
 */
export function isSupportedOpenAIModelId(modelId: string): boolean {
	return isValidModelIdSyntax(modelId);
}

const RESPONSES_DEFAULT_PATTERNS = [
	/^gpt-(?:[6-9]|\d{2,})(?:[.-]|$)/i,
	/(?:^|-)codex(?:-|$)/i,
	/^computer-use(?:-|$)/i,
] as const;

export function shouldDefaultToResponsesApi(modelId: string): boolean {
	return RESPONSES_DEFAULT_PATTERNS.some((pattern) => pattern.test(modelId));
}

export function resolveOpenAIApiMode(
	rawMode: string | undefined,
	modelId: string,
): OpenAIWireApi {
	const trimmed = rawMode?.trim().toLowerCase();
	if (trimmed === undefined || trimmed === "" || trimmed === "auto") {
		return shouldDefaultToResponsesApi(modelId) ? "responses" : "chat";
	}
	if (trimmed === "chat" || trimmed === "responses") {
		return trimmed;
	}
	throw new PlatformError(
		"VALIDATION_FAILED",
		"OPENAI_API_MODE must be 'auto', 'chat' or 'responses'",
	);
}

/**
 * Builds the official OpenAI model config from injected env. Fails closed:
 * missing keys or invalid model/url syntax throw sanitized `PlatformError`s
 * without echoing secrets or raw environment values.
 */
export function openaiModelConfig(
	env: Record<string, string | undefined>,
): OpenAICompatibleModelConfig {
	const apiKey = parseValidatedApiKey(
		env.OPENAI_API_KEY,
		"OPENAI_API_KEY",
		"OPENAI_API_KEY is required when INFERENCE_PROVIDER=openai",
	);

	const modelId = parseValidatedModelId(
		env.OPENAI_MODEL_ID,
		OPENAI_DEFAULT_MODEL_ID,
		"OPENAI_MODEL_ID",
	);

	const api = resolveOpenAIApiMode(env.OPENAI_API_MODE, modelId);

	const url = parseValidatedHttpsUrl(
		env.OPENAI_BASE_URL,
		OPENAI_DEFAULT_BASE_URL,
		"OPENAI_BASE_URL",
	);

	return {
		providerId: OPENAI_PROVIDER_ID,
		modelId,
		url,
		apiKey,
		...(api === "responses" ? { api } : {}),
	};
}
