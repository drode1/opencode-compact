/** Shared, dependency-free helpers for the context line and the reminder threshold. */

export const REMINDER_SHARE = 0.8;

export interface Usage {
	/** Tokens already occupied in the model window, when a count is available. */
	used?: number;
	/** Window size of the model serving this request, when it is known. */
	window?: number;
}

/** Prompt, cache read and produced tokens describe how much of the window the next request needs. */
export function occupied(input: number, output: number, cacheRead: number): number {
	return input + cacheRead + output;
}

export interface LineInput extends Usage {
	/** Milliseconds since the session started, when the session start is known. */
	elapsed?: number;
	/** Wall clock of this request. */
	now: number;
	timeZone?: string;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** Local wall clock with an explicit UTC offset, so a line never depends on the reader. */
export function stamp(now: number, timeZone?: string): string {
	const date = new Date(now);
	const zone = timeZone ?? "local";
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	}).formatToParts(date);
	const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
	const offsetMinutes = -date.getTimezoneOffset();
	const sign = offsetMinutes < 0 ? "-" : "+";
	const offset = `${sign}${pad(Math.floor(Math.abs(offsetMinutes) / 60))}:${pad(Math.abs(offsetMinutes) % 60)}`;
	return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} ${zone === "local" ? offset : zone}`;
}

/** Duration in whole minutes and seconds; unknown stays explicit instead of guessed. */
export function duration(elapsed?: number): string {
	if (elapsed === undefined || !Number.isFinite(elapsed) || elapsed < 0) return "unknown";
	const total = Math.floor(elapsed / 1000);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	return hours > 0 ? `${hours}h ${minutes}m` : minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

export function share({ used, window }: Usage): number | undefined {
	if (used === undefined || window === undefined || window <= 0) return undefined;
	return used / window;
}

/**
 * One compact line for the agent. Numbers that are not measured stay "unknown";
 * the line never replaces a measurement with an estimate.
 */
export function contextLine(input: LineInput): string {
	const known = input.used !== undefined && input.window !== undefined;
	const parts = [`time ${stamp(input.now, input.timeZone)}`, `session ${duration(input.elapsed)}`];
	parts.push(known ? `${input.window! - input.used!} left of ${input.window}` : "tokens unknown");
	const ratio = share(input);
	parts.push(ratio === undefined ? "window unknown" : `${Math.round(ratio * 100)}% used`);
	if (ratio !== undefined && ratio >= REMINDER_SHARE) {
		parts.push("context is nearly full: write a checkpoint and call compact when this step ends");
	}
	return parts.join(" | ");
}
