import { expect, test } from "bun:test";
import { REMINDER_SHARE, contextLine, duration, stamp } from "../src/context-usage.js";
import { lastUsage, modelWindow } from "../src/usage-source.js";

const now = Date.UTC(2026, 11, 10, 18, 45);

test("ниже порога напоминания нет", () => {
	const line = contextLine({ used: 1000, window: 10000, now, elapsed: 65_000 });
	expect(line).toContain("9000 left of 10000");
	expect(line).toContain("10% used");
	expect(line).toContain("session 1m 5s");
	expect(line).not.toContain("checkpoint");
});

test("ровно на пороге напоминание появляется", () => {
	const used = 8000;
	expect(used / 10000).toBe(REMINDER_SHARE);
	expect(contextLine({ used, window: 10000, now })).toContain("checkpoint");
});

test("выше порога напоминание остаётся", () => {
	expect(contextLine({ used: 9500, window: 10000, now })).toContain("checkpoint");
	expect(contextLine({ used: 11000, window: 10000, now })).toContain("0 left of 10000");
});

test("uncertain числа не подменяются оценкой", () => {
	const line = contextLine({ now });
	expect(line).toContain("tokens unknown");
	expect(line).toContain("window unknown");
	expect(line).toContain("session unknown");
	expect(line).not.toContain("% used");
	expect(line).not.toContain("checkpoint");
});

test("время с явным смещением и без секунд", () => {
	expect(stamp(now, "UTC")).toBe("2026-12-10 18:45 UTC");
	expect(stamp(now)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}$/);
});

test("длительность в единицах", () => {
	expect(duration(0)).toBe("0s");
	expect(duration(59_000)).toBe("59s");
	expect(duration(3_700_000)).toBe("1h 1m");
	expect(duration(undefined)).toBe("unknown");
});

test("usage читается из последнего ответа ассистента", () => {
	const messages = [
		{ role: "user" },
		{ role: "assistant", usage: { input: 100, output: 20, cache: { read: 5, write: 1 } } },
		{ role: "user" },
	];
	expect(lastUsage(messages)).toEqual({ used: 125 });
	expect(lastUsage([{ role: "user" }])).toEqual({});
	expect(lastUsage([{ role: "assistant", tokens: { total: 42 } }])).toEqual({ used: 42 });
});

test("окно модели берётся из выдачи реестра", () => {
	const list = { data: [{ providerID: "p", id: "m", limit: { context: 200000 } }] };
	expect(modelWindow(list, "p", "m")).toBe(200000);
	expect(modelWindow(list, "p", "other")).toBeUndefined();
	expect(modelWindow(undefined, "p", "m")).toBeUndefined();
});
