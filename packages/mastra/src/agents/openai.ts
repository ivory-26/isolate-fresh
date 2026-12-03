import { PlatformError } from "@isolate/shared";
import type { OpenAICompatibleModelConfig } from "./types";

/**
 * Official OpenAI API adapter configuration (Issue #2).
 *
 * Uses server-side operator credentials (`OPENAI_API_KEY`) against OpenAI's
 * official HTTPS API (`https://api.openai.com/v1` by default). Model selection
 * is constrained to an explicit allowlist of supported coding/chat models so
 * unsupported or arbitrary model identifiers fail closed.
 *
 * Consumer-session tokens, browser automation and request-selected endpoints
 * are out of scope.
 */
export const OPENAI_PROVIDER_ID = "openai";
export const OPENAI_DEFAULT_MODEL_ID = "gpt-4.1-mini";
export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

/** Explicit allowlist of supported OpenAI API models verified against @mastra/core. */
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
	"o3",
	"o3-mini",
	"o4-mini",
] as const);

export type SupportedOpenAIModelId =
	(typeof OPENAI_SUPPORTED_MODEL_IDS)[number];

const SUPPORTED_MODEL_SET: ReadonlySet<string> = new Set(
	OPENAI_SUPPORTED_MODEL_IDS,
);

const MAX_URL_LENGTH = 2048;
const MAX_MODEL_ID_LENGTH = 200;
const CONTROL_CHAR_PATTERN = /[\r\n\0]/;

export function isSupportedOpenAIModelId(
	modelId: string,
): modelId is SupportedOpenAIModelId {
	return SUPPORTED_MODEL_SET.has(modelId);
}

/**
 * Builds the official OpenAI model config from injected env. Fails closed:
 * missing keys or unsupported models throw sanitized `PlatformError`s without
 * echoing secrets or raw environment values.
 */
export function openaiModelConfig(
	env: Record<string, string | undefined>,
): OpenAICompatibleModelConfig {
	const rawKey = env.OPENAI_API_KEY;
	if (rawKey === undefined || rawKey.trim() === "") {
		throw new PlatformError(
			"MISSING_CONFIG",
			"OPENAI_API_KEY is required when INFERENCE_PROVIDER=openai",
		);
	}
	if (CONTROL_CHAR_PATTERN.test(rawKey)) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			"OPENAI_API_KEY must not contain control characters",
		);
	}
	const apiKey = rawKey.trim();

	const requestedModel = env.OPENAI_MODEL_ID?.trim();
	const modelId =
		requestedModel !== undefined && requestedModel !== ""
			? requestedModel
			: OPENAI_DEFAULT_MODEL_ID;
	if (
		modelId.length > MAX_MODEL_ID_LENGTH ||
		!isSupportedOpenAIModelId(modelId)
	) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			"OPENAI_MODEL_ID must be a supported OpenAI model",
		);
	}

	const rawUrl = env.OPENAI_BASE_URL?.trim();
	const url =
		rawUrl !== undefined && rawUrl !== ""
			? rawUrl.replace(/\/+$/, "")
			: OPENAI_DEFAULT_BASE_URL;
	if (url.length > MAX_URL_LENGTH) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			`OPENAI_BASE_URL must be at most ${MAX_URL_LENGTH} characters`,
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new PlatformError(
			"VALIDATION_FAILED",
			"OPENAI_BASE_URL must be a valid https URL",
		);
	}
	if (
		parsed.protocol !== "https:" ||
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.search !== "" ||
		parsed.hash !== ""
	) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			"OPENAI_BASE_URL must be an https URL without embedded credentials",
		);
	}

	return {
		providerId: OPENAI_PROVIDER_ID,
		modelId,
		url,
		apiKey,
	};
}
