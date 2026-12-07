import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlatformError } from "@isolate/shared";
import { toProviderError } from "./failure";

/**
 * T3 Code (`pingdotgg/t3code`) inspired Codex App-Server JSON-RPC 2.0
 * protocol transport, process isolation, delta token accounting, and failure
 * classification.
 *
 * Adapted for Isolate:
 * - No consumer browser/ChatGPT session tokens or host file/command execution.
 * - Ephemeral per-run `CODEX_HOME` and stripped ambient secrets.
 * - Injectable stdio transport so offline tests replay transcripts with zero
 *   spawned binaries or network sockets.
 */

export const CODEX_CLIENT_INFO = Object.freeze({
	name: "isolate-platform",
	title: "Isolate",
	version: "0.1.0",
});

export const DEFAULT_CODEX_BASE_URL = "https://api.openai.com/v1";
const MAX_INCOMING_MESSAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 120_000;
const GRACEFUL_EXIT_WAIT_MS = 750;
const KILL_EXIT_WAIT_MS = 1_500;
const MAX_STDERR_CHARS = 2_048;

const SCRUBBED_HOST_ENV_KEYS = [
	"OPENAI_API_KEY",
	"CODEX_API_KEY",
	"OPENAI_BASE_URL",
	"CODEX_BASE_URL",
	"ACCESS_TOKEN",
	"T3CODE_CODEX_LAUNCH_ARGS",
	"BASETEN_API_KEY",
	"META_API_KEY",
	"MODAL_TOKEN_ID",
	"MODAL_TOKEN_SECRET",
	"DATABASE_URL",
	"GITHUB_APP_PRIVATE_KEY",
	"WEBHOOK_SIGNING_SECRET",
	"WEBHOOK_GITHUB_SECRET",
] as const;

export type CodexStdioTransport = {
	readonly stdin: {
		write(chunk: string): void;
		end?(): void;
	};
	readonly stdout: AsyncIterable<string | Uint8Array>;
	readonly stderr?: AsyncIterable<string | Uint8Array>;
	readonly kill?: () => void;
	readonly exited: Promise<number | null>;
	readonly cleanup?: () => Promise<void> | void;
};

export type CodexAppServerClientOptions = {
	readonly defaultRequestTimeoutMs?: number;
};

type PendingRpcCall = {
	readonly method: string;
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
};

export type CodexNotificationHandler = (
	params: unknown,
) => Promise<void> | void;
export type CodexServerRequestHandler = (
	params: unknown,
) => Promise<unknown> | unknown;

export class CodexProtocolError extends Error {
	readonly code?: number | string;
	readonly codexErrorInfo?: unknown;
	readonly statusCode?: number;

	constructor(
		message: string,
		options?: {
			readonly code?: number | string;
			readonly codexErrorInfo?: unknown;
			readonly statusCode?: number;
			readonly cause?: unknown;
		},
	) {
		super(
			message,
			options?.cause === undefined ? undefined : { cause: options.cause },
		);
		this.name = "CodexProtocolError";
		this.code = options?.code;
		this.codexErrorInfo = options?.codexErrorInfo;
		this.statusCode = options?.statusCode;
	}
}

export type CodexAppServerClient = {
	request<T = unknown>(
		method: string,
		params?: unknown,
		timeoutMs?: number,
	): Promise<T>;
	notify(method: string, params?: unknown): void;
	onNotification(method: string, handler: CodexNotificationHandler): () => void;
	onServerRequest(method: string, handler: CodexServerRequestHandler): void;
	awaitTermination(): Promise<never>;
	close(): Promise<void>;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isJsonRpcId(value: unknown): value is string | number {
	return typeof value === "string" || typeof value === "number";
}

function extractHttpStatusFromErrorInfo(info: unknown): number | undefined {
	if (!isObjectRecord(info)) return undefined;
	for (const value of Object.values(info)) {
		if (
			isObjectRecord(value) &&
			typeof value.httpStatusCode === "number" &&
			Number.isInteger(value.httpStatusCode) &&
			value.httpStatusCode >= 100 &&
			value.httpStatusCode <= 599
		) {
			return value.httpStatusCode;
		}
	}
	return undefined;
}

function parseRpcError(rawError: unknown, method: string): CodexProtocolError {
	if (!isObjectRecord(rawError)) {
		return new CodexProtocolError(`Codex RPC request "${method}" failed`);
	}
	const message =
		typeof rawError.message === "string" && rawError.message.trim().length > 0
			? rawError.message
			: `Codex RPC request "${method}" failed`;
	const data = isObjectRecord(rawError.data) ? rawError.data : undefined;
	const codexErrorInfo =
		data?.codexErrorInfo ?? rawError.codexErrorInfo ?? undefined;
	const rawCode = rawError.code;
	const code =
		typeof rawCode === "string" || typeof rawCode === "number"
			? rawCode
			: undefined;
	const statusCode =
		typeof data?.statusCode === "number"
			? data.statusCode
			: extractHttpStatusFromErrorInfo(codexErrorInfo);
	return new CodexProtocolError(message, {
		...(code === undefined ? {} : { code }),
		...(codexErrorInfo === undefined ? {} : { codexErrorInfo }),
		...(statusCode === undefined ? {} : { statusCode }),
	});
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildCodexInitializeParams(): {
	clientInfo: typeof CODEX_CLIENT_INFO;
	capabilities: { experimentalApi: true };
} {
	return {
		clientInfo: CODEX_CLIENT_INFO,
		capabilities: {
			experimentalApi: true,
		},
	};
}

/**
 * Generates an isolated `config.toml` matching T3 Code's security posture:
 * host connectors, plugins, apps, hooks and multi-agent features stay off.
 */
export function buildCodexConfigToml(baseUrl?: string): string {
	const lines: string[] = [];
	if (baseUrl !== undefined && baseUrl !== DEFAULT_CODEX_BASE_URL) {
		lines.push(`openai_base_url = ${JSON.stringify(baseUrl)}`);
	}
	lines.push(
		"[features]",
		"connectors = false",
		"plugins = false",
		"apps = false",
		"hooks = false",
		"codex_hooks = false",
		"multi_agent = false",
	);
	return `${lines.join("\n")}\n`;
}

/** CLI argv passed directly without a shell (`shell: false` parity). */
export function buildCodexAppServerArgs(): string[] {
	return ["app-server", "--listen", "stdio://"];
}

/**
 * Builds the spawned Codex process environment. Scrubs host provider secrets
 * and sets an isolated `CODEX_HOME` so ambient logins or URL overrides never
 * hijack the task's credentials or endpoint.
 */
export function buildCodexProcessEnvironment(
	baseEnv: Record<string, string | undefined>,
	codexHome: string,
): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...baseEnv };
	for (const key of SCRUBBED_HOST_ENV_KEYS) {
		delete env[key];
	}
	return {
		...env,
		CODEX_HOME: codexHome,
		CODEX_INTERNAL_ORIGINATOR_OVERRIDE: CODEX_CLIENT_INFO.name,
	};
}

/**
 * Spawns `codex app-server --listen stdio://` in an ephemeral temporary session
 * directory containing both an isolated `CODEX_HOME` and an empty workspace cwd.
 */
export function spawnCodexAppServerProcess(options: {
	readonly binaryPath: string;
	readonly baseUrl?: string;
	readonly env?: Record<string, string | undefined>;
}): {
	readonly transport: CodexStdioTransport;
	readonly isolatedWorkingDir: string;
} {
	const resolved = Bun.which(options.binaryPath);
	if (resolved === null) {
		throw new PlatformError(
			"MISSING_CONFIG",
			"Codex CLI binary was not found on PATH",
		);
	}

	const sessionRoot = mkdtempSync(join(tmpdir(), "isolate-codex-"));
	const codexHome = join(sessionRoot, "home");
	const isolatedWorkingDir = join(sessionRoot, "cwd");

	try {
		mkdirSync(codexHome, { recursive: true, mode: 0o700 });
		mkdirSync(isolatedWorkingDir, { recursive: true, mode: 0o700 });
		writeFileSync(
			join(codexHome, "config.toml"),
			buildCodexConfigToml(options.baseUrl),
			{ mode: 0o600 },
		);

		const env = buildCodexProcessEnvironment(
			options.env ?? process.env,
			codexHome,
		);
		const proc = Bun.spawn([resolved, ...buildCodexAppServerArgs()], {
			cwd: isolatedWorkingDir,
			env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});

		return {
			isolatedWorkingDir,
			transport: {
				stdin: {
					write(chunk: string) {
						proc.stdin.write(chunk);
					},
					end() {
						void Promise.resolve(proc.stdin.end()).catch(() => {});
					},
				},
				stdout: proc.stdout,
				stderr: proc.stderr,
				kill() {
					try {
						proc.kill();
					} catch {
						// Ignore already-exited processes during teardown.
					}
				},
				exited: proc.exited,
				cleanup() {
					try {
						rmSync(sessionRoot, {
							recursive: true,
							force: true,
							maxRetries: 8,
							retryDelay: 50,
						});
					} catch {
						// Best-effort temp cleanup; never mask turn completion.
					}
				},
			},
		};
	} catch (error) {
		try {
			rmSync(sessionRoot, {
				recursive: true,
				force: true,
				maxRetries: 4,
				retryDelay: 25,
			});
		} catch {
			// Best-effort cleanup on spawn setup failure.
		}
		if (error instanceof PlatformError) throw error;
		throw new PlatformError(
			"INTEGRATION_UNAVAILABLE",
			"failed to launch Codex app-server process",
			{ retryable: false, cause: error },
		);
	}
}

export function createCodexAppServerClient(
	transport: CodexStdioTransport,
	options: CodexAppServerClientOptions = {},
): CodexAppServerClient {
	const defaultTimeoutMs =
		options.defaultRequestTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
	let nextRequestId = 1;
	let closing = false;
	let terminatedError: Error | undefined;
	const pending = new Map<string, PendingRpcCall>();
	const notificationHandlers = new Map<string, Set<CodexNotificationHandler>>();
	const serverRequestHandlers = new Map<string, CodexServerRequestHandler>();
	const decoder = new TextDecoder();
	let stderrTail = "";

	let rejectTermination: ((error: Error) => void) | undefined;
	const terminationPromise = new Promise<never>((_, reject) => {
		rejectTermination = reject;
	});
	// Prevent unhandled rejection noise when callers exit cleanly before reading awaitTermination().
	terminationPromise.catch(() => {});

	const failAll = (error: Error): void => {
		if (terminatedError !== undefined) return;
		terminatedError = error;
		for (const [id, call] of pending) {
			pending.delete(id);
			clearTimeout(call.timer);
			call.reject(error);
		}
		rejectTermination?.(error);
	};

	const writeJsonLine = (payload: Record<string, unknown>): void => {
		if (closing || terminatedError !== undefined) {
			throw (
				terminatedError ??
				new CodexProtocolError("Codex app-server transport is closed")
			);
		}
		transport.stdin.write(`${JSON.stringify(payload)}\n`);
	};

	const respondResult = (id: string | number, result: unknown): void => {
		if (closing || terminatedError !== undefined) return;
		transport.stdin.write(`${JSON.stringify({ id, result })}\n`);
	};

	const respondError = (
		id: string | number,
		code: number,
		message: string,
	): void => {
		if (closing || terminatedError !== undefined) return;
		transport.stdin.write(
			`${JSON.stringify({ id, error: { code, message } })}\n`,
		);
	};

	const handleServerRequest = async (
		id: string | number,
		method: string,
		params: unknown,
	): Promise<void> => {
		const handler = serverRequestHandlers.get(method);
		if (handler === undefined) {
			respondError(id, -32601, `unsupported method "${method}"`);
			return;
		}
		try {
			const result = await handler(params);
			respondResult(id, result);
		} catch (error) {
			const message =
				error instanceof Error && error.message.length > 0
					? error.message
					: "server request failed";
			respondError(id, -32000, message);
		}
	};

	const handleNotification = async (
		method: string,
		params: unknown,
	): Promise<void> => {
		const handlers = notificationHandlers.get(method);
		if (handlers === undefined || handlers.size === 0) return;
		for (const handler of handlers) {
			try {
				await handler(params);
			} catch {
				// Listener failures never break incoming JSON-RPC stream processing.
			}
		}
	};

	const handleLine = (line: string): void => {
		if (line.length === 0) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			failAll(
				new CodexProtocolError(
					"received malformed JSON from Codex app-server",
					{
						cause: error,
					},
				),
			);
			return;
		}
		if (!isObjectRecord(parsed)) return;

		if (
			typeof parsed.method === "string" &&
			isJsonRpcId(parsed.id) &&
			!("result" in parsed) &&
			!("error" in parsed)
		) {
			void handleServerRequest(parsed.id, parsed.method, parsed.params);
			return;
		}

		if (typeof parsed.method === "string" && !("id" in parsed)) {
			void handleNotification(parsed.method, parsed.params);
			return;
		}

		if (isJsonRpcId(parsed.id)) {
			const key = String(parsed.id);
			const call = pending.get(key);
			if (call === undefined) return;
			pending.delete(key);
			clearTimeout(call.timer);
			if ("error" in parsed && parsed.error !== undefined) {
				call.reject(parseRpcError(parsed.error, call.method));
			} else {
				call.resolve(parsed.result);
			}
		}
	};

	if (transport.stderr !== undefined) {
		void (async () => {
			const stderrDecoder = new TextDecoder();
			try {
				for await (const chunk of transport.stderr ?? []) {
					const text =
						typeof chunk === "string"
							? chunk
							: stderrDecoder.decode(chunk, { stream: true });
					stderrTail = `${stderrTail}${text}`.slice(-MAX_STDERR_CHARS);
				}
			} catch {
				// Ignore stderr pipe errors on process shutdown.
			}
		})();
	}

	const stdoutTask = (async () => {
		const chunks: string[] = [];
		let remainderBytes = 0;
		try {
			for await (const chunk of transport.stdout) {
				const text =
					typeof chunk === "string"
						? chunk
						: decoder.decode(chunk, { stream: true });
				let start = 0;
				while (start < text.length) {
					const newline = text.indexOf("\n", start);
					const slice = text.slice(
						start,
						newline === -1 ? text.length : newline,
					);
					remainderBytes += Buffer.byteLength(slice, "utf8");
					if (remainderBytes > MAX_INCOMING_MESSAGE_BYTES) {
						chunks.length = 0;
						failAll(
							new CodexProtocolError(
								"Codex app-server message exceeded size limit",
							),
						);
						return;
					}
					chunks.push(slice);
					if (newline === -1) break;
					const line = chunks.join("").replace(/\r$/, "");
					chunks.length = 0;
					remainderBytes = 0;
					handleLine(line);
					start = newline + 1;
				}
			}
			const finalFragment = `${chunks.join("")}${decoder.decode()}`.replace(
				/\r$/,
				"",
			);
			chunks.length = 0;
			if (finalFragment.length > 0) {
				handleLine(finalFragment);
			}
			const exitCode = await Promise.race([
				transport.exited,
				delay(250).then(() => null),
			]);
			if (!closing) {
				failAll(
					new CodexProtocolError(
						exitCode !== null && exitCode !== 0
							? `Codex app-server exited with status ${exitCode}`
							: "Codex app-server stream ended unexpectedly",
						{ cause: stderrTail.trim() || undefined },
					),
				);
			}
		} catch (error) {
			if (!closing) {
				failAll(
					new CodexProtocolError("Codex app-server transport read failed", {
						cause: error,
					}),
				);
			}
		}
	})();

	return {
		request<T = unknown>(
			method: string,
			params?: unknown,
			timeoutMs: number = defaultTimeoutMs,
		): Promise<T> {
			if (closing || terminatedError !== undefined) {
				return Promise.reject(
					terminatedError ??
						new CodexProtocolError("Codex app-server transport is closed"),
				);
			}
			const id = nextRequestId++;
			const key = String(id);
			return new Promise<T>((resolve, reject) => {
				const timer = setTimeout(() => {
					pending.delete(key);
					reject(
						new CodexProtocolError(
							`Codex app-server request "${method}" timed out`,
							{ statusCode: 408 },
						),
					);
				}, timeoutMs);
				pending.set(key, {
					method,
					resolve: (value) => resolve(value as T),
					reject,
					timer,
				});
				try {
					writeJsonLine({
						id,
						method,
						...(params === undefined ? {} : { params }),
					});
				} catch (error) {
					pending.delete(key);
					clearTimeout(timer);
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			});
		},
		notify(method: string, params?: unknown): void {
			writeJsonLine({
				method,
				...(params === undefined ? {} : { params }),
			});
		},
		onNotification(
			method: string,
			handler: CodexNotificationHandler,
		): () => void {
			let set = notificationHandlers.get(method);
			if (set === undefined) {
				set = new Set();
				notificationHandlers.set(method, set);
			}
			set.add(handler);
			return () => {
				set?.delete(handler);
			};
		},
		onServerRequest(method: string, handler: CodexServerRequestHandler): void {
			serverRequestHandlers.set(method, handler);
		},
		awaitTermination(): Promise<never> {
			return terminationPromise;
		},
		async close(): Promise<void> {
			if (!closing) {
				closing = true;
				for (const [id, call] of pending) {
					pending.delete(id);
					clearTimeout(call.timer);
					call.reject(new CodexProtocolError("Codex app-server client closed"));
				}
				try {
					transport.stdin.end?.();
				} catch {
					// Ignore closed stdin during shutdown.
				}
				const exitedEarly = await Promise.race([
					transport.exited.then(() => true),
					delay(GRACEFUL_EXIT_WAIT_MS).then(() => false),
				]);
				if (!exitedEarly) {
					transport.kill?.();
					await Promise.race([transport.exited, delay(KILL_EXIT_WAIT_MS)]);
				}
				await Promise.race([stdoutTask, delay(250)]);
				await transport.cleanup?.();
			}
		},
	};
}

export type CodexTokenUsageBreakdown = {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly totalTokens: number;
};

function nonNegativeInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.trunc(value)
		: 0;
}

function readBreakdown(raw: unknown): CodexTokenUsageBreakdown | undefined {
	if (!isObjectRecord(raw)) return undefined;
	const inputTokens = nonNegativeInt(raw.inputTokens);
	const outputTokens = nonNegativeInt(raw.outputTokens);
	const totalTokens =
		typeof raw.totalTokens === "number" &&
		Number.isFinite(raw.totalTokens) &&
		raw.totalTokens >= 0
			? Math.trunc(raw.totalTokens)
			: inputTokens + outputTokens;
	return { inputTokens, outputTokens, totalTokens };
}

/**
 * Delta usage accumulator matching T3 Code `CodexTurnTokenUsage.ts`:
 * tracks monotonic thread totals (`total`) and falls back to `last` when
 * thread counters reset or start mid-stream.
 */
export class CodexTurnUsageAccumulator {
	private baseline: CodexTokenUsageBreakdown | undefined;
	private activeTurnId: string | undefined;
	private promptTokens = 0;
	private completionTokens = 0;
	private totalTokens = 0;
	private observed = false;

	startTurn(turnId: string): void {
		if (this.activeTurnId === turnId) return;
		this.activeTurnId = turnId;
		this.promptTokens = 0;
		this.completionTokens = 0;
		this.totalTokens = 0;
		this.observed = false;
	}

	accumulate(turnId: string, tokenUsage: unknown): void {
		if (!isObjectRecord(tokenUsage)) return;
		const total = readBreakdown(tokenUsage.total);
		const last = readBreakdown(tokenUsage.last);
		if (total === undefined) return;
		if (this.activeTurnId !== turnId) {
			this.baseline = total;
			return;
		}
		const prev = this.baseline;
		const delta: CodexTokenUsageBreakdown =
			prev === undefined ||
			total.inputTokens < prev.inputTokens ||
			total.outputTokens < prev.outputTokens
				? (last ?? total)
				: {
						inputTokens: total.inputTokens - prev.inputTokens,
						outputTokens: total.outputTokens - prev.outputTokens,
						totalTokens:
							total.totalTokens >= prev.totalTokens
								? total.totalTokens - prev.totalTokens
								: total.inputTokens -
									prev.inputTokens +
									(total.outputTokens - prev.outputTokens),
					};
		this.baseline = total;
		if (
			delta.inputTokens > 0 ||
			delta.outputTokens > 0 ||
			delta.totalTokens > 0
		) {
			this.observed = true;
		}
		this.promptTokens += delta.inputTokens;
		this.completionTokens += delta.outputTokens;
		this.totalTokens += delta.totalTokens;
	}

	finalize(): {
		promptTokens: number;
		completionTokens: number;
		totalTokens: number;
	} | null {
		if (!this.observed) return null;
		return {
			promptTokens: this.promptTokens,
			completionTokens: this.completionTokens,
			totalTokens: this.totalTokens,
		};
	}
}

const BUDGET_CODEX_ERRORS = new Set([
	"sessionBudgetExceeded",
	"usageLimitExceeded",
	"apiKeySpendLimitExceeded",
	"projectSpendLimitExceeded",
	"organizationSpendLimitExceeded",
	"subscription_sharing_usage_limit_exceeded",
	"subscription_sharing_workplace_individual_usage_limit_exceeded",
]);

const AUTH_CODEX_ERRORS = new Set([
	"unauthorized",
	"subscription_sharing_v2_user_not_eligible",
	"subscription_sharing_user_not_eligible",
	"subscription_sharing_v2_invalid_user",
	"subscription_sharing_invalid_user",
	"subscription_sharing_v2_client_not_enabled",
	"chatpass_v2_scope_not_authorized",
	"chatpass_v2_invalid_authorization_context",
]);

const TRANSIENT_CODEX_ERRORS = new Set([
	"serverOverloaded",
	"flexUnavailable",
	"policyCapacityUnavailable",
	"internalServerError",
	"subscription_sharing_usage_unavailable",
	"subscription_sharing_v2_user_unavailable",
	"subscription_sharing_user_unavailable",
]);

function readCodexErrorVariant(error: unknown): {
	variant?: string;
	statusCode?: number;
} {
	if (!isObjectRecord(error)) return {};
	const statusCode =
		typeof error.statusCode === "number" ? error.statusCode : undefined;
	const info = error.codexErrorInfo;
	if (typeof info === "string") {
		return {
			variant: info,
			...(statusCode === undefined ? {} : { statusCode }),
		};
	}
	if (isObjectRecord(info)) {
		const [firstKey] = Object.keys(info);
		const nestedStatus = extractHttpStatusFromErrorInfo(info) ?? statusCode;
		return {
			...(firstKey === undefined ? {} : { variant: firstKey }),
			...(nestedStatus === undefined ? {} : { statusCode: nestedStatus }),
		};
	}
	if (typeof error.code === "string") {
		return {
			variant: error.code,
			...(statusCode === undefined ? {} : { statusCode }),
		};
	}
	return statusCode === undefined ? {} : { statusCode };
}

/**
 * Maps Codex app-server / TurnError / T3 Code managed failures into static
 * sanitized `PlatformError` values without exposing keys or raw error text.
 */
export function normalizeCodexProviderError(error: unknown): PlatformError {
	if (error instanceof PlatformError) return error;
	const { variant, statusCode } = readCodexErrorVariant(error);

	if (variant === "contextWindowExceeded") {
		return new PlatformError(
			"BUDGET_EXCEEDED",
			"provider rejected the prompt as too large",
			{ retryable: false, cause: error },
		);
	}
	if (variant !== undefined && BUDGET_CODEX_ERRORS.has(variant)) {
		return new PlatformError(
			"BUDGET_EXCEEDED",
			"provider usage or spend limit reached",
			{ retryable: false, cause: error },
		);
	}
	if (variant === "rateLimitExceeded" || statusCode === 429) {
		return toProviderError({ statusCode: 429, cause: error });
	}
	if (
		(variant !== undefined && AUTH_CODEX_ERRORS.has(variant)) ||
		statusCode === 401 ||
		statusCode === 403
	) {
		return toProviderError({ statusCode: statusCode ?? 401, cause: error });
	}
	if (
		variant === "badRequest" ||
		variant === "modelNotFound" ||
		statusCode === 400
	) {
		return toProviderError({ statusCode: 400, cause: error });
	}
	if (variant !== undefined && TRANSIENT_CODEX_ERRORS.has(variant)) {
		return toProviderError({ statusCode: statusCode ?? 503, cause: error });
	}
	if (statusCode !== undefined) {
		return toProviderError({ statusCode, cause: error });
	}
	return toProviderError(error);
}
