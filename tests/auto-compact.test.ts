import { expect, test } from "bun:test";
import { afterAll, beforeAll } from "bun:test";
import { startCompactSidecar, type CompactSidecar } from "../src/sidecar.js";
import { lastUsage } from "../src/usage-source.js";

let sidecar: CompactSidecar;

beforeAll(async () => {
	sidecar = await startCompactSidecar();
});

afterAll(async () => {
	await sidecar.close();
});

test("idle threshold has inclusive 55% and 30% growth boundaries", async () => {
	expect((await sidecar.policy({ used: 5499, window: 10_000 })).idleEligible).toBe(false);
	expect((await sidecar.policy({ used: 5500, window: 10_000 })).idleEligible).toBe(true);
	expect((await sidecar.policy({ used: 8000, window: 10_000, baseline: 5001 })).idleEligible).toBe(false);
	expect((await sidecar.policy({ used: 8000, window: 10_000, baseline: 5000 })).idleEligible).toBe(true);
});

test("integer percentage boundary includes 110000 of a 200000-token window", async () => {
	expect((await sidecar.policy({ used: 109_999, window: 200_000 })).idleEligible).toBe(false);
	expect((await sidecar.policy({ used: 110_000, window: 200_000 })).idleEligible).toBe(true);
});

test("first compaction does not wait for a post-compaction baseline", async () => {
	expect((await sidecar.policy({ used: 5500, window: 10_000 })).idleEligible).toBe(true);
});

test("explicit stage transition needs measured 30% usage and 15% growth", async () => {
	expect((await sidecar.policy({ used: 2999, window: 10_000 })).stageEligible).toBe(false);
	expect((await sidecar.policy({ used: 3000, window: 10_000 })).stageEligible).toBe(true);
	expect((await sidecar.policy({ used: 5000, window: 10_000, baseline: 3501 })).stageEligible).toBe(false);
	expect((await sidecar.policy({ used: 5000, window: 10_000, baseline: 3500 })).stageEligible).toBe(true);
});

test("stage threshold uses exact integer gain at the boundary for a 200000-token window", async () => {
	expect((await sidecar.policy({ used: 90_000, window: 200_000, baseline: 60_001 })).stageEligible).toBe(false);
	expect((await sidecar.policy({ used: 90_000, window: 200_000, baseline: 60_000 })).stageEligible).toBe(true);
});

test("unknown usage, invalid windows and cooldown growth never pass", async () => {
	for (const measurement of [
		{},
		{ used: 6000 },
		{ used: 6000, window: 0 },
		{ used: Number.NaN, window: 10_000 },
		{ used: 6000, window: 10_000, retryAfter: 6501 },
	]) {
		expect((await sidecar.policy(measurement)).idleEligible).toBe(false);
		expect((await sidecar.policy(measurement)).stageEligible).toBe(false);
	}
	expect((await sidecar.policy({ used: 6500, window: 10_000, retryAfter: 6500 })).stageEligible).toBe(true);
});

test("compact request ID is stable per session, generation and attempt", async () => {
	const id = await sidecar.compactID("ses-test-123", 4, 2);
	expect(id).toStartWith("msg_");
	expect(await sidecar.compactID("ses-test-123", 4, 2)).toBe(id);
	expect(await sidecar.compactID("ses-test-123", 5, 2)).not.toBe(id);
	expect(await sidecar.compactID("ses-test-123", 4, 3)).not.toBe(id);
});

test("sidecar handles overlapping requests from different sessions in order", async () => {
	const [policy, id, continuation] = await Promise.all([
		sidecar.policy({ used: 5500, window: 10_000 }),
		sidecar.compactID("ses-parallel", 2, 1),
		sidecar.stageContinuationID("ses-parallel", 3),
	]);
	expect(policy.idleEligible).toBe(true);
	expect(id).toBe("msg_compactauto_ses-parallel_g2_a1");
	expect(continuation).toBe("msg_compactauto_ses-parallel_g3_continue");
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
