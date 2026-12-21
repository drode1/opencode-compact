import { expect, test } from "bun:test";
import { compactID, idleEligible, stageEligible } from "../src/auto-compact.js";
import { lastUsage } from "../src/usage-source.js";

test("idle threshold has inclusive 55% and 30% growth boundaries", () => {
	expect(idleEligible({ used: 5499, window: 10_000 })).toBe(false);
	expect(idleEligible({ used: 5500, window: 10_000 })).toBe(true);
	expect(idleEligible({ used: 8000, window: 10_000, baseline: 5001 })).toBe(false);
	expect(idleEligible({ used: 8000, window: 10_000, baseline: 5000 })).toBe(true);
});

test("integer percentage boundary includes 110000 of a 200000-token window", () => {
	expect(idleEligible({ used: 109_999, window: 200_000 })).toBe(false);
	expect(idleEligible({ used: 110_000, window: 200_000 })).toBe(true);
});

test("first compaction does not wait for a post-compaction baseline", () => {
	expect(idleEligible({ used: 5500, window: 10_000 })).toBe(true);
});

test("explicit stage transition needs measured 30% usage and 15% growth", () => {
	expect(stageEligible({ used: 2999, window: 10_000 })).toBe(false);
	expect(stageEligible({ used: 3000, window: 10_000 })).toBe(true);
	expect(stageEligible({ used: 5000, window: 10_000, baseline: 3501 })).toBe(false);
	expect(stageEligible({ used: 5000, window: 10_000, baseline: 3500 })).toBe(true);
});

test("stage threshold uses exact integer gain at the boundary for a 200000-token window", () => {
	expect(stageEligible({ used: 90_000, window: 200_000, baseline: 60_001 })).toBe(false);
	expect(stageEligible({ used: 90_000, window: 200_000, baseline: 60_000 })).toBe(true);
});

test("unknown usage, invalid windows and cooldown growth never pass", () => {
	for (const measurement of [
		{},
		{ used: 6000 },
		{ used: 6000, window: 0 },
		{ used: Number.NaN, window: 10_000 },
		{ used: 6000, window: 10_000, retryAfter: 6501 },
	]) {
		expect(idleEligible(measurement)).toBe(false);
		expect(stageEligible(measurement)).toBe(false);
	}
	expect(stageEligible({ used: 6500, window: 10_000, retryAfter: 6500 })).toBe(true);
});

test("compact request ID is stable per session, generation and attempt", () => {
	const id = compactID("ses-test-123", 4, 2);
	expect(id).toStartWith("msg_");
	expect(compactID("ses-test-123", 4, 2)).toBe(id);
	expect(compactID("ses-test-123", 5, 2)).not.toBe(id);
	expect(compactID("ses-test-123", 4, 3)).not.toBe(id);
});

test("lastUsage ignores assistant measurements before the last completed compaction", () => {
	const before = { type: "assistant", time: { created: 1 }, tokens: { input: 7000, output: 0, reasoning: 0, cache: { read: 0 } } };
	const compaction = { type: "compaction", status: "completed", time: { created: 2 } };
	const after = { type: "assistant", time: { created: 3 }, tokens: { input: 2100, output: 100, reasoning: 0, cache: { read: 200 } } };
	expect(lastUsage([before, compaction])).toBeUndefined();
	expect(lastUsage([before, compaction, after])).toBe(2400);
});

test("lastUsage can filter older assistant data when the completion marker is absent", () => {
	const old = { type: "assistant", time: { created: 10 }, tokens: { input: 5000, output: 0, reasoning: 0, cache: { read: 0 } } };
	const fresh = { type: "assistant", time: { created: 12 }, tokens: { input: 1200, output: 0, reasoning: 0, cache: { read: 300 } } };
	expect(lastUsage([old], 11)).toBeUndefined();
	expect(lastUsage([old, fresh], 11)).toBe(1500);
});
