import { expect, test } from "bun:test";
import { contextLine, duration, stamp } from "../src/context-usage.js";

const now = Date.UTC(2026, 11, 10, 18, 45);
const reminder = "write a checkpoint and call compact";

test("напоминание появляется ровно с 80% окна", () => {
	expect(contextLine({ used: 7999, window: 10000, now })).not.toContain(reminder);
	expect(contextLine({ used: 8000, window: 10000, now })).toContain(reminder);
});

test("строка показывает остаток, долю и длительность сессии", () => {
	const line = contextLine({ used: 1000, window: 10000, now, elapsed: 65_000 });
	expect(line).toEndWith("session 1m 5s | 9000 left of 10000 | 10% used");
});

test("при переполнении остаток не уходит в минус", () => {
	expect(contextLine({ used: 11000, window: 10000, now })).toContain("0 left of 10000 | 110% used");
});

test("неизмеренные числа не подменяются оценкой", () => {
	for (const input of [{ now }, { now, used: 1000 }, { now, window: 10000 }, { now, used: 1000, window: 0 }]) {
		expect(contextLine(input)).toEndWith("session unknown | tokens unknown | window unknown");
	}
});

test("время без секунд и с явной зоной", () => {
	expect(stamp(now, "UTC")).toBe("2026-12-10 18:45 UTC");
	expect(stamp(now)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}$/);
});

test("длительность в крупнейших единицах", () => {
	expect(duration(0)).toBe("0s");
	expect(duration(59_000)).toBe("59s");
	expect(duration(3_700_000)).toBe("1h 1m");
	expect(duration(-1)).toBe("unknown");
	expect(duration(undefined)).toBe("unknown");
});
