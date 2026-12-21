export interface UsageMeasurement {
	used?: number;
	window?: number;
	baseline?: number;
	retryAfter?: number;
}

function valid(measurement: UsageMeasurement): measurement is UsageMeasurement & { used: number; window: number } {
	return (
		measurement.used !== undefined &&
		Number.isFinite(measurement.used) &&
		measurement.used >= 0 &&
		measurement.window !== undefined &&
		Number.isFinite(measurement.window) &&
		measurement.window > 0
	);
}

function meetsWindowPercent(tokens: number, window: number, percent: number): boolean {
	return tokens >= Math.ceil((window / 100) * percent);
}

export function stageGrowthRequired(window: number): number {
	return Math.ceil((window / 100) * 15);
}

/** Idle compaction is deliberately conservative: 55% used and 30% new growth. */
export function idleEligible(measurement: UsageMeasurement): boolean {
	if (!valid(measurement)) return false;
	const { used, window, baseline = 0, retryAfter } = measurement;
	return (
		meetsWindowPercent(used, window, 55) &&
		meetsWindowPercent(used - baseline, window, 30) &&
		(retryAfter === undefined || used >= retryAfter)
	);
}

/** An explicit stage marker can compact earlier only after measurable growth. */
export function stageEligible(measurement: UsageMeasurement): boolean {
	if (!valid(measurement)) return false;
	const { used, window, baseline = 0, retryAfter } = measurement;
	return (
		meetsWindowPercent(used, window, 30) &&
		used - baseline >= stageGrowthRequired(window) &&
		(retryAfter === undefined || used >= retryAfter)
	);
}

/** Stable, schema-valid Session.Message.ID for one session, generation and attempt. */
export function compactID(sessionID: string, generation: number, attempt: number): string {
	const safeSessionID = sessionID.replace(/[^a-zA-Z0-9_-]/g, "_");
	return `msg_compactauto_${safeSessionID}_g${generation}_a${attempt}`;
}

/** Stable inbox ID for the single synthetic continuation after a completed stage compaction. */
export function stageContinuationID(sessionID: string, generation: number): string {
	const safeSessionID = sessionID.replace(/[^a-zA-Z0-9_-]/g, "_");
	return `msg_compactauto_${safeSessionID}_g${generation}_continue`;
}
