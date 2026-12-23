/** Formatting of the context usage line and the compaction reminder. */

/** Share of the window from which the line asks the agent to checkpoint and compact. */
const REMINDER_SHARE = 0.8;

export interface LineInput {
	/** Tokens already occupied in the model window, when measured. */
	used?: number;
	/** Window size of the model serving this request, when known. */
	window?: number;
	/** Milliseconds since the session started, when the session start is known. */
	elapsed?: number;
	/** Wall clock of the measured request. */
	now: number;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** Wall clock without seconds and with an explicit UTC offset (or the given IANA zone name). */
export function stamp(now: number, timeZone?: string): string {
	const date = new Date(now);
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	}).formatToParts(date);
	const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
	const offsetMinutes = -date.getTimezoneOffset();
	const offset = `${offsetMinutes < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offsetMinutes) / 60))}:${pad(Math.abs(offsetMinutes) % 60)}`;
	return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} ${timeZone ?? offset}`;
}

/** Duration in whole units; a missing or negative span stays "unknown". */
export function duration(elapsed?: number): string {
	if (elapsed === undefined || !Number.isFinite(elapsed) || elapsed < 0) return "unknown";
	const total = Math.floor(elapsed / 1000);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	return hours > 0 ? `${hours}h ${minutes}m` : minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/** One line for the agent. Unmeasured numbers stay "unknown" instead of being estimated. */
export function contextLine({ used, window, elapsed, now }: LineInput): string {
	const parts = [`time ${stamp(now)}`, `session ${duration(elapsed)}`];
	if (used === undefined || window === undefined || window <= 0) {
		parts.push("tokens unknown", "window unknown");
		return parts.join(" | ");
	}
	const ratio = used / window;
	parts.push(`${Math.max(0, window - used)} left of ${window}`, `${Math.round(ratio * 100)}% used`);
	if (ratio >= REMINDER_SHARE) {
		parts.push("context is nearly full: write a checkpoint and call compact when this step ends");
	}
	return parts.join(" | ");
}
