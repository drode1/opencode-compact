/** Fields read from a stored session message (`ctx.session.context`). */
export interface StoredMessage {
	readonly type: string;
	readonly time: { readonly created: number };
	readonly tokens?: {
		readonly input: number;
		readonly output: number;
		readonly reasoning: number;
		readonly cache: { readonly read: number };
	};
}

/** Fields read from the model registry (`ctx.model.list`). */
export interface ModelList {
	readonly data: ReadonlyArray<{
		readonly providerID: string;
		readonly id: string;
		readonly limit: { readonly context: number };
	}>;
}

/**
 * Tokens the last answered request occupied in the window: prompt, cache read, output and reasoning.
 * Without a measured assistant message the count stays unknown.
 */
export function lastUsage(messages: readonly StoredMessage[]): number | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const { type, tokens } = messages[index];
		if (type === "assistant" && tokens) return tokens.input + tokens.cache.read + tokens.output + tokens.reasoning;
	}
	return undefined;
}

/** Context window of the model serving the request. */
export function modelWindow(models: ModelList | undefined, providerID: string, modelID: string): number | undefined {
	return models?.data.find((model) => model.providerID === providerID && model.id === modelID)?.limit.context;
}
