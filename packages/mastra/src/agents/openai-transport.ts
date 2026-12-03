import type { OpenAICompatibleModelConfig } from "./types";

/**
 * Injected-fetch OpenAI Chat Completions transport conforming to AI SDK v5 /
 * Mastra `LanguageModelV2` (`@mastra/core`).
 *
 * Production runs use Mastra's built-in `OpenAICompatibleConfig` object form;
 * when a caller injects a `fetchImpl` (e.g. offline acceptance or unit tests),
 * this adapter routes the real `Agent.generate()` loop through `fetchImpl`
 * without mutating `globalThis.fetch` or opening network sockets.
 */

const MAX_ERROR_BODY_CHARS = 4096;

type PromptPart =
	| { type: "text"; text: string }
	| { type: "reasoning"; text: string }
	| {
			type: "tool-call";
			toolCallId: string;
			toolName: string;
			input: unknown;
	  }
	| {
			type: "tool-result";
			toolCallId: string;
			toolName: string;
			output: { type: string; value?: unknown };
	  };

type PromptMessage = {
	role: "system" | "user" | "assistant" | "tool";
	content: string | PromptPart[];
};

type FunctionToolDef = {
	type: "function" | "provider-defined";
	name: string;
	description?: string;
	inputSchema?: unknown;
};

type CallOptions = {
	prompt: PromptMessage[];
	maxOutputTokens?: number;
	temperature?: number;
	stopSequences?: string[];
	tools?: FunctionToolDef[];
	abortSignal?: AbortSignal;
	headers?: Record<string, string | undefined>;
};

type OpenAIChatCompletionResponse = {
	id?: string;
	model?: string;
	choices?: Array<{
		finish_reason?: string | null;
		message?: {
			content?: string | null;
			tool_calls?: Array<{
				id?: string;
				type?: string;
				function?: { name?: string; arguments?: string };
			}>;
		};
	}>;
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
	};
};

type ChatMessagePayload =
	| { role: "system" | "user"; content: string }
	| {
			role: "assistant";
			content: string | null;
			tool_calls?: Array<{
				id: string;
				type: "function";
				function: { name: string; arguments: string };
			}>;
	  }
	| { role: "tool"; tool_call_id: string; content: string };

type FinishReason =
	| "stop"
	| "length"
	| "content-filter"
	| "tool-calls"
	| "error"
	| "other"
	| "unknown";

function mapFinishReason(raw: string | null | undefined): FinishReason {
	switch (raw) {
		case "stop":
			return "stop";
		case "length":
			return "length";
		case "content_filter":
			return "content-filter";
		case "tool_calls":
		case "function_call":
			return "tool-calls";
		default:
			return "unknown";
	}
}

function serializeToolOutput(output: {
	type: string;
	value?: unknown;
}): string {
	if (typeof output.value === "string") return output.value;
	return JSON.stringify(output.value ?? null);
}

function toOpenAIMessages(prompt: PromptMessage[]): ChatMessagePayload[] {
	const messages: ChatMessagePayload[] = [];
	for (const entry of prompt) {
		if (entry.role === "system") {
			if (typeof entry.content === "string") {
				messages.push({ role: "system", content: entry.content });
			}
			continue;
		}
		if (typeof entry.content === "string") {
			if (entry.role === "user") {
				messages.push({ role: "user", content: entry.content });
			} else if (entry.role === "assistant") {
				messages.push({ role: "assistant", content: entry.content });
			}
			continue;
		}
		if (entry.role === "user") {
			const text = entry.content
				.filter((part): part is { type: "text"; text: string } => {
					return part.type === "text";
				})
				.map((part) => part.text)
				.join("\n");
			messages.push({ role: "user", content: text });
			continue;
		}
		if (entry.role === "assistant") {
			const textParts: string[] = [];
			const toolCalls: Array<{
				id: string;
				type: "function";
				function: { name: string; arguments: string };
			}> = [];
			for (const part of entry.content) {
				if (part.type === "text") textParts.push(part.text);
				if (part.type === "tool-call") {
					toolCalls.push({
						id: part.toolCallId,
						type: "function",
						function: {
							name: part.toolName,
							arguments:
								typeof part.input === "string"
									? part.input
									: JSON.stringify(part.input ?? {}),
						},
					});
				}
			}
			messages.push({
				role: "assistant",
				content: textParts.length > 0 ? textParts.join("") : null,
				...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
			});
			continue;
		}
		if (entry.role === "tool") {
			for (const part of entry.content) {
				if (part.type !== "tool-result") continue;
				messages.push({
					role: "tool",
					tool_call_id: part.toolCallId,
					content: serializeToolOutput(part.output),
				});
			}
		}
	}
	return messages;
}

async function readBoundedErrorFields(response: Response): Promise<{
	message: string;
	code?: string;
	type?: string;
}> {
	let raw = "";
	try {
		raw = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS);
	} catch {
		return { message: `HTTP ${response.status}` };
	}
	try {
		const parsed = JSON.parse(raw) as {
			error?: {
				message?: unknown;
				code?: unknown;
				type?: unknown;
			};
		};
		const err = parsed?.error;
		if (err && typeof err === "object") {
			return {
				message:
					typeof err.message === "string" && err.message.length > 0
						? err.message
						: `HTTP ${response.status}`,
				...(typeof err.code === "string" ? { code: err.code } : {}),
				...(typeof err.type === "string" ? { type: err.type } : {}),
			};
		}
	} catch {
		// Non-JSON error body; keep status only.
	}
	return { message: `HTTP ${response.status}` };
}

export function createOpenAIChatLanguageModel(
	model: OpenAICompatibleModelConfig,
	fetchImpl: typeof fetch,
) {
	const endpoint = `${model.url.replace(/\/+$/, "")}/chat/completions`;
	const providerName = `${model.providerId}.chat`;

	const doGenerate = async (options: CallOptions) => {
		const functionTools = (options.tools ?? [])
			.filter((tool) => tool.type === "function")
			.map((tool) => ({
				type: "function" as const,
				function: {
					name: tool.name,
					...(tool.description === undefined
						? {}
						: { description: tool.description }),
					parameters: tool.inputSchema ?? { type: "object", properties: {} },
				},
			}));

		const requestBody = {
			model: model.modelId,
			messages: toOpenAIMessages(options.prompt),
			...(options.maxOutputTokens === undefined
				? {}
				: { max_tokens: options.maxOutputTokens }),
			...(options.temperature === undefined
				? {}
				: { temperature: options.temperature }),
			...(options.stopSequences === undefined ||
			options.stopSequences.length === 0
				? {}
				: { stop: options.stopSequences }),
			...(functionTools.length === 0 ? {} : { tools: functionTools }),
		};

		const extraHeaders: Record<string, string> = {};
		if (options.headers) {
			for (const [key, value] of Object.entries(options.headers)) {
				if (value !== undefined && key.toLowerCase() !== "authorization") {
					extraHeaders[key] = value;
				}
			}
		}

		const response = await fetchImpl(endpoint, {
			method: "POST",
			headers: {
				...extraHeaders,
				authorization: `Bearer ${model.apiKey}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(requestBody),
			...(options.abortSignal === undefined
				? {}
				: { signal: options.abortSignal }),
		});

		if (!response.ok) {
			const detail = await readBoundedErrorFields(response);
			const error = Object.assign(new Error(detail.message), {
				name:
					response.status === 429
						? "RateLimitError"
						: response.status === 408
							? "TimeoutError"
							: "APICallError",
				statusCode: response.status,
				status: response.status,
				...(detail.code === undefined ? {} : { code: detail.code }),
				...(detail.type === undefined ? {} : { type: detail.type }),
			});
			throw error;
		}

		const payload = (await response.json()) as OpenAIChatCompletionResponse;
		const choice = payload.choices?.[0];
		const content: Array<
			| { type: "text"; text: string }
			| {
					type: "tool-call";
					toolCallId: string;
					toolName: string;
					input: string;
			  }
		> = [];
		const messageText = choice?.message?.content;
		if (typeof messageText === "string" && messageText.length > 0) {
			content.push({ type: "text", text: messageText });
		}
		for (const call of choice?.message?.tool_calls ?? []) {
			if (!call.function?.name) continue;
			content.push({
				type: "tool-call",
				toolCallId: call.id ?? `call_${crypto.randomUUID()}`,
				toolName: call.function.name,
				input: call.function.arguments ?? "{}",
			});
		}

		const inputTokens = payload.usage?.prompt_tokens;
		const outputTokens = payload.usage?.completion_tokens;
		const totalTokens =
			payload.usage?.total_tokens ??
			(inputTokens !== undefined && outputTokens !== undefined
				? inputTokens + outputTokens
				: undefined);

		return {
			content,
			finishReason: mapFinishReason(choice?.finish_reason),
			usage: {
				inputTokens,
				outputTokens,
				totalTokens,
			},
			warnings: [] as never[],
			request: { body: requestBody },
			response: {
				...(payload.id === undefined ? {} : { id: payload.id }),
				modelId: payload.model ?? model.modelId,
				timestamp: new Date(),
			},
		};
	};

	return {
		specificationVersion: "v2" as const,
		provider: providerName,
		modelId: model.modelId,
		supportedUrls: {} as Record<string, RegExp[]>,
		doGenerate,
		async doStream(options: CallOptions) {
			const generated = await doGenerate(options);
			const stream = new ReadableStream({
				start(controller) {
					controller.enqueue({
						type: "stream-start",
						warnings: generated.warnings,
					});
					controller.enqueue({
						type: "response-metadata",
						...generated.response,
					});
					for (const part of generated.content) {
						if (part.type === "text") {
							const id = `msg_${crypto.randomUUID()}`;
							controller.enqueue({ type: "text-start", id });
							controller.enqueue({ type: "text-delta", id, delta: part.text });
							controller.enqueue({ type: "text-end", id });
						} else if (part.type === "tool-call") {
							controller.enqueue({
								type: "tool-input-start",
								id: part.toolCallId,
								toolName: part.toolName,
							});
							controller.enqueue({
								type: "tool-input-delta",
								id: part.toolCallId,
								delta: part.input,
							});
							controller.enqueue({
								type: "tool-input-end",
								id: part.toolCallId,
							});
							controller.enqueue(part);
						}
					}
					controller.enqueue({
						type: "finish",
						finishReason: generated.finishReason,
						usage: generated.usage,
					});
					controller.close();
				},
			});
			return {
				stream,
				request: generated.request,
			};
		},
	};
}
