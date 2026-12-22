/** Formatting of the per-request context line and the compaction reminder. */

/** Share of the window from which the line asks the agent to checkpoint and compact. */
const REMINDER_SHARE = 0.8;

export interface LineInput {
	/** Tokens already occupied in the model window, when measured. */
	used?: number;
	/** Window size of the model serving this request, when known. */
	window?: number;
	/** Milliseconds since the session started, when the session start is known. */
	elapsed?: number;
	/** Wall clock of this request. */
	now: number;
	/**
	 * `stable` (default for the system prefix): time and session length in 15-minute steps, usage in 5% steps,
	 * so the line, and with it the cached prompt prefix, changes a few times per hour instead of on every
	 * request. `exact`: minutes, seconds and tokens as measured.
	 */
	precision?: "exact" | "stable";
}

const STEP_MS = 15 * 60_000;
const STEP_SHARE = 0.05;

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
export function contextLine({ used, window, elapsed, now, precision = "exact" }: LineInput): string {
	const stable = precision === "stable";
	const parts = stable
		? [`time ${stamp(Math.floor(now / STEP_MS) * STEP_MS)} (15-min step)`, `session ${elapsed === undefined || !Number.isFinite(elapsed) || elapsed < 0 ? "unknown" : `${duration(Math.floor(elapsed / STEP_MS) * STEP_MS)}+`}`]
		: [`time ${stamp(now)}`, `session ${duration(elapsed)}`];
	if (used === undefined || window === undefined || window <= 0) {
		parts.push("tokens unknown", "window unknown");
		return parts.join(" | ");
	}
	const ratio = used / window;
	if (stable) {
		// Floor to a 5% step: the line never shows more room than there is. context_usage keeps exact tokens.
		const steps = Math.floor((Math.max(0, used) * (1 / STEP_SHARE)) / window);
		parts.push(`window ${window}`, `${steps * Math.round(STEP_SHARE * 100)}%+ used`);
	} else parts.push(`${Math.max(0, window - used)} left of ${window}`, `${Math.round(ratio * 100)}% used`);
	if (ratio >= REMINDER_SHARE) {
		parts.push("context is nearly full: write a checkpoint and call compact when this step ends");
	}
	return parts.join(" | ");
}
