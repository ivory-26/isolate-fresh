import { PlatformError } from "@isolate/shared";

/** Bounds keep config errors and provider payloads free of unbounded input. */
export const MAX_MODEL_URL_LENGTH = 2048;
export const MAX_MODEL_ID_LENGTH = 200;
export const CONTROL_CHAR_PATTERN = /[\r\n\0]/;
export const MODEL_ID_PATTERN = /^[a-zA-Z0-9._:-]+$/;

/** Leaf provider identity constants shared to avoid circular runtime/registry imports. */
export const OPENAI_PROVIDER_ID = "openai";
export const OPENAI_DEFAULT_MODEL_ID = "gpt-4.1-mini";
export const CODEX_PROVIDER_ID = "codex";
export const CODEX_DEFAULT_MODEL_ID = "gpt-5.3-codex";

/**
 * Checks model identifier syntax without maintaining a hardcoded vendor list.
 * Allows letters, digits, dots, underscores, colons, and hyphens only.
 */
export function isValidModelIdSyntax(modelId: string): boolean {
	return (
		modelId.length > 0 &&
		modelId.length <= MAX_MODEL_ID_LENGTH &&
		!CONTROL_CHAR_PATTERN.test(modelId) &&
		MODEL_ID_PATTERN.test(modelId)
	);
}

/**
 * Resolves an optional model override from env or falls back to `defaultModelId`.
 * Fails closed without echoing raw environment values.
 */
export function parseValidatedModelId(
	rawModelId: string | undefined,
	defaultModelId: string,
	envVarName: string,
): string {
	const trimmed = rawModelId?.trim();
	const modelId =
		trimmed !== undefined && trimmed !== "" ? trimmed : defaultModelId;
	if (!isValidModelIdSyntax(modelId)) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			`${envVarName} must be a valid model identifier`,
		);
	}
	return modelId;
}

/**
 * Validates a required API key from server-side environment without echoing
 * its value in any thrown error.
 */
export function parseValidatedApiKey(
	rawKey: string | undefined,
	envVarName: string,
	missingMessage: string,
): string {
	if (rawKey === undefined || rawKey.trim() === "") {
		throw new PlatformError("MISSING_CONFIG", missingMessage);
	}
	if (CONTROL_CHAR_PATTERN.test(rawKey)) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			`${envVarName} must not contain control characters`,
		);
	}
	return rawKey.trim();
}

/**
 * Validates a provider HTTPS endpoint URL without embedded credentials, query
 * strings, or fragments, never echoing the raw value on failure.
 */
export function parseValidatedHttpsUrl(
	rawUrl: string | undefined,
	defaultUrl: string,
	envVarName: string,
): string {
	const trimmed = rawUrl?.trim();
	const url =
		trimmed !== undefined && trimmed !== ""
			? trimmed.replace(/\/+$/, "")
			: defaultUrl;
	if (url.length > MAX_MODEL_URL_LENGTH) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			`${envVarName} must be at most ${MAX_MODEL_URL_LENGTH} characters`,
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new PlatformError(
			"VALIDATION_FAILED",
			`${envVarName} must be a valid https URL`,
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
			`${envVarName} must be an https URL without embedded credentials`,
		);
	}
	return url;
}
