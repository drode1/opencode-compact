import { occupied, type Usage } from "./context-usage.js";

/**
 * Reads the token count of the last assistant message. OpenCode stores usage on the
 * message; the exact shape differs between builds, so every read is checked and a
 * missing count stays undefined instead of becoming a guess.
 */
export function lastUsage(messages: readonly unknown[]): Usage {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (!message || typeof message !== "object") continue;
		const record = message as Record<string, unknown>;
		const role = record.type ?? record.role ?? (record as { info?: { role?: unknown } }).info?.role;
		if (role !== "assistant") continue;
		const usage = readUsage(record);
		if (usage) return usage;
	}
	return {};
}

function readUsage(record: Record<string, unknown>): Usage | undefined {
	const candidates = [record.tokens, record.usage, (record.info as Record<string, unknown> | undefined)?.usage];
	for (const candidate of candidates) {
		if (!candidate || typeof candidate !== "object") continue;
		const usage = candidate as Record<string, unknown>;
		const total = number(usage.total) ?? number(usage.totalTokens);
		if (total !== undefined) return { used: total };
		const input = number(usage.input) ?? number(usage.promptTokens);
		const output = number(usage.output) ?? number(usage.completionTokens);
		if (input === undefined && output === undefined) continue;
		const reasoning = number(usage.reasoning) ?? 0;
		return { used: occupied(input ?? 0, (output ?? 0) + reasoning, cacheRead(usage)) };
	}
	return undefined;
}

function cacheRead(usage: Record<string, unknown>): number {
	const cache = usage.cache;
	if (!cache || typeof cache !== "object") return 0;
	return number((cache as Record<string, unknown>).read) ?? 0;
}

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Window size of the model serving the request, from the model registry output. */
export function modelWindow(models: unknown, providerID?: string, modelID?: string): number | undefined {
	const entries = Array.isArray(models)
		? models
		: Array.isArray((models as { data?: unknown })?.data)
			? ((models as { data: unknown[] }).data)
			: [];
	const match = entries.find((model) => {
		if (!model || typeof model !== "object") return false;
		const record = model as Record<string, unknown>;
		return record.providerID === providerID && (record.id === modelID || record.modelID === modelID);
	}) as Record<string, unknown> | undefined;
	if (!match) return undefined;
	return number((match.limit as Record<string, unknown> | undefined)?.context);
}
