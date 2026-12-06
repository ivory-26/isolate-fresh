import { PlatformError } from "@isolate/shared";

/** Bounds keep config errors and provider payloads free of unbounded input. */
export const MAX_MODEL_URL_LENGTH = 2048;
export const MAX_MODEL_ID_LENGTH = 200;
export const CONTROL_CHAR_PATTERN = /[\r\n\0]/;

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
