/**
 * Neutral contract between plugins of one OpenCode process; whichever loads first creates it. A provider that keeps
 * the conversation on its own side and answers the compaction hook itself lists its ID in `providers` when it can
 * continue from a summary another plugin supplied. `requests` holds the compaction request IDs this plugin has a
 * summary for, so that such a provider does not ask for its own. The Cursor provider reads both.
 */
const SUPPLIED_SUMMARIES = Symbol.for("opencode.host.supplied-summaries");

interface SuppliedSummaries {
	readonly providers: Set<string>;
	readonly requests: Set<string>;
}

export function suppliedSummaries(): SuppliedSummaries {
	const registry = globalThis as unknown as Record<symbol, SuppliedSummaries | undefined>;
	return (registry[SUPPLIED_SUMMARIES] ??= { providers: new Set(), requests: new Set() });
}
