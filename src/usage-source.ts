/** Fields read from a stored session message (`ctx.session.context`). */
export interface StoredMessage {
	readonly type: string;
	readonly time: { readonly created: number };
	readonly tokens?: {
		readonly input: number;
		readonly output: number;
		readonly reasoning: number;
		readonly cache: { readonly read: number; readonly write?: number };
	};
}

/** Fields read from the model registry (`ctx.model.list`). */
export interface ModelList {
	readonly data: ReadonlyArray<{
		readonly providerID: string;
		readonly id: string;
		readonly limit: { readonly context?: number; readonly input?: number };
	}>;
}

/**
 * Tokens measured for the last answered request, including cache reads and writes.
 * Without a measured assistant message the count stays unknown.
 */
export function lastUsage(messages: readonly StoredMessage[]): number | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const { type, tokens } = messages[index];
		if (type === "assistant" && tokens) {
			return tokens.input + tokens.cache.read + (tokens.cache.write ?? 0) + tokens.output + tokens.reasoning;
		}
	}
	return undefined;
}

/** OpenCode caps the input window at the context limit. Zero means unknown. */
export function modelWindow(models: ModelList | undefined, providerID: string, modelID: string): number | undefined {
	const limit = models?.data.find((model) => model.providerID === providerID && model.id === modelID)?.limit;
	const { input, context } = limit ?? {};
	return input && context ? Math.min(input, context) : input || context || undefined;
}
