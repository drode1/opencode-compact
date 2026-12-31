import type { Plugin } from "@opencode/plugin";
import type { CompactSidecar } from "./sidecar.js";
import { suppliedSummaries } from "./supplied-summaries.js";
import { lastUsage, modelWindow, type ModelList, type StoredMessage } from "./usage-source.js";

type Status = "pending" | "compacting" | "cooldown" | "disabled";
type Source = "idle" | "stage" | "manual";

interface AutoState {
	version: 1;
	generation: number;
	attempt: number;
	failures: number;
	status?: Status;
	baseline?: number;
	baselinePending: boolean;
	stageBaseline?: number;
	stageBaselinePending: boolean;
	stageSignal?: string;
	stageNudgeGeneration?: number;
	retryAfter?: number;
	waitForRetryBaseline: boolean;
	pendingID?: string;
	pendingSource?: Source;
	pendingSummary?: string;
	/** The compaction hook returned `pendingSummary`, so OpenCode saved it as the summary. */
	pendingApplied?: boolean;
	/** The agent asked to continue from the summary alone. */
	pendingFresh?: boolean;
	pendingPreviousStatus?: Status;
	pendingUsed?: number;
	pendingWindow?: number;
	pendingAt?: number;
	pendingStageKey?: string;
	activeID?: string;
	activeEventID?: string;
	activeReason?: "auto" | "manual";
	activeAt?: number;
	activeOwned: boolean;
	pendingExternalOverlap: boolean;
	completedAt?: number;
	processedEvents: string[];
	lastFailureID?: string;
	note?: string;
}

interface Measurement {
	used?: number;
	window?: number;
}

const STATE_PREFIX = "compact-auto:v1:";
const STAGE_KEY = "compact-auto-stage";
const CHECKPOINT_KEY = "checkpoint";
/**
 * Cursor keeps the conversation on its side and answers the compaction hook with its own summary, which shortens
 * that conversation too. A provider version that cannot continue from another plugin's summary would lose the one
 * from here, so the checkpoint goes to the session instructions instead.
 */
const SELF_SUMMARIZING_PROVIDERS = new Set(["cursor"]);
const summarizesItself = (providerID: string) =>
	SELF_SUMMARIZING_PROVIDERS.has(providerID) && !suppliedSummaries().providers.has(providerID);
const failureNotice =
	"Compaction failed or was cancelled; your summary was not applied and the older context is still in place. Check the current session state before continuing.";
/** Attempts since the last completed compaction after which a failure no longer resumes the task by itself. */
const MAX_RESUMED_FAILURES = 3;
/** Written by 1.0.5 and earlier: one lost event stream kept automatic compaction off in every project for good. */
const LEGACY_EVENT_FAILURE_KEY = `${STATE_PREFIX}events-unavailable`;
const EVENTS_LOST = "compaction event stream lost or unavailable; automatic compaction is disabled";
const initialState = (): AutoState => ({
	version: 1,
	generation: 0,
	attempt: 0,
	failures: 0,
	baselinePending: false,
	stageBaselinePending: true,
	waitForRetryBaseline: false,
	activeOwned: false,
	pendingExternalOverlap: false,
	processedEvents: [],
});

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readState(value: unknown): AutoState | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			!record(parsed) ||
			parsed.version !== 1 ||
			!Number.isInteger(parsed.generation) ||
			!Number.isInteger(parsed.attempt) ||
			!Number.isInteger(parsed.failures) ||
			typeof parsed.baselinePending !== "boolean" ||
			typeof parsed.waitForRetryBaseline !== "boolean" ||
			typeof parsed.activeOwned !== "boolean" ||
			!Array.isArray(parsed.processedEvents) ||
			!parsed.processedEvents.every((item) => typeof item === "string")
		) {
			return undefined;
		}
		if (parsed.status !== undefined && !["pending", "compacting", "cooldown", "disabled"].includes(String(parsed.status))) return undefined;
		if (parsed.pendingSource !== undefined && !["idle", "stage", "manual"].includes(String(parsed.pendingSource))) return undefined;
		if (parsed.activeReason !== undefined && !["auto", "manual"].includes(String(parsed.activeReason))) return undefined;
		const state = parsed as unknown as AutoState;
		state.stageBaselinePending ??= true;
		state.pendingExternalOverlap ??= false;
		// Events are read again after a restart, so an earlier loss no longer counts.
		if (state.note === EVENTS_LOST) {
			state.status = undefined;
			state.note = undefined;
		}
		return state;
	} catch {
		return undefined;
	}
}

function httpStatus(error: unknown): number | undefined {
	if (!record(error)) return undefined;
	if (typeof error.status === "number") return error.status;
	if (typeof error.statusCode === "number") return error.statusCode;
	if (record(error.response) && typeof error.response.status === "number") return error.response.status;
	return undefined;
}

function failureMessage(status: number | undefined): string {
	return status === 409
		? "Compaction request conflicted (HTTP 409); it was not treated as accepted."
		: status === undefined
			? "Compaction request failed; it was not treated as accepted."
			: `Compaction request failed (HTTP ${status}); it was not treated as accepted.`;
}

/**
 * `background` is a summary OpenCode writes ahead of its own threshold. `summary` is the agent's own, set when the
 * compaction being prepared is a pending `compact` or `compact_stage` request.
 */
export interface CompactionAnswer {
	readonly background: boolean;
	readonly summary?: string;
	readonly fresh?: boolean;
}

export interface AutoController {
	readonly enabled: boolean;
	onIdle(sessionID: string, hasBackground: boolean): Promise<void>;
	onEvent(event: unknown): Promise<void>;
	eventLost(): void;
	forget(sessionID: string, deleted: boolean): Promise<void>;
	onContext(sessionID: string, messages: readonly StoredMessage[], window?: number): Promise<{ used?: number; stageNudge?: string }>;
	manual(sessionID: string, input: unknown): Promise<string>;
	stage(sessionID: string, input: unknown): Promise<string>;
	/** What to answer to OpenCode's compaction hook. */
	onCompaction(sessionID: string, providerID: string): Promise<CompactionAnswer>;
	/** Withdraws the summaries this instance announced and can no longer supply. */
	dispose(): void;
	status(sessionID: string): Promise<string>;
}

export async function createAutoController(
	ctx: Plugin.Context,
	getModels: () => ModelList | undefined,
	getModel: (sessionID: string) => { providerID: string; id: string } | undefined,
	sidecar: CompactSidecar,
): Promise<AutoController> {
	const enabled = ctx.options.auto === true;
	const controllerStartedAt = Date.now();
	const states = new Map<string, AutoState>();
	const locks = new Map<string, Promise<void>>();
	const announced = new Set<string>();
	let eventFailure: string | undefined;

	if (enabled) {
		try {
			await ctx.storage.remove(LEGACY_EVENT_FAILURE_KEY);
		} catch {
			eventFailure = "persistent state unavailable; automatic compaction is disabled";
		}
	}

	async function serialized<T>(sessionID: string, work: () => Promise<T>): Promise<T> {
		const previous = locks.get(sessionID) ?? Promise.resolve();
		let release!: () => void;
		const hold = new Promise<void>((resolve) => (release = resolve));
		const tail = previous.catch(() => undefined).then(() => hold);
		locks.set(sessionID, tail);
		await previous.catch(() => undefined);
		try {
			return await work();
		} finally {
			release();
			if (locks.get(sessionID) === tail) locks.delete(sessionID);
		}
	}

	async function stateFor(sessionID: string): Promise<AutoState> {
		let state = states.get(sessionID);
		if (!state) {
			try {
				state = readState(await ctx.storage.get(`${STATE_PREFIX}${sessionID}`)) ?? initialState();
			} catch {
				state = initialState();
				state.status = "disabled";
				state.note = "persistent state unavailable; automatic compaction is disabled";
			}
			states.set(sessionID, state);
			announce(state);
		}
		if (eventFailure && state.status !== "disabled") {
			state.status = "disabled";
			state.note = eventFailure;
		}
		return state;
	}

	async function save(sessionID: string, state: AutoState): Promise<boolean> {
		states.set(sessionID, state);
		try {
			await ctx.storage.set(`${STATE_PREFIX}${sessionID}`, JSON.stringify(state));
			return true;
		} catch {
			state.status = "disabled";
			state.note = "persistent state unavailable; automatic compaction is disabled";
			return false;
		}
	}

	async function measure(sessionID: string, state: AutoState): Promise<Measurement> {
		const model = getModel(sessionID);
		const window = model ? modelWindow(getModels(), model.providerID, model.id) : undefined;
		try {
			const messages = (await ctx.session.context({ sessionID })) as readonly StoredMessage[];
			return { used: lastUsage(messages, state.completedAt), window };
		} catch {
			return { window };
		}
	}

	function appendEvent(state: AutoState, eventID: string): boolean {
		if (state.processedEvents.includes(eventID)) return false;
		state.processedEvents = [...state.processedEvents.slice(-31), eventID];
		return true;
	}

	function announce(state: AutoState) {
		if (!state.pendingID || !state.pendingSummary) return;
		announced.add(state.pendingID);
		suppliedSummaries().requests.add(state.pendingID);
	}

	function withdraw(id: string) {
		announced.delete(id);
		suppliedSummaries().requests.delete(id);
	}

	function clearPending(state: AutoState) {
		if (state.pendingID) withdraw(state.pendingID);
		state.pendingID = undefined;
		state.pendingSource = undefined;
		state.pendingSummary = undefined;
		state.pendingApplied = undefined;
		state.pendingFresh = undefined;
		state.pendingPreviousStatus = undefined;
		state.pendingUsed = undefined;
		state.pendingWindow = undefined;
		state.pendingAt = undefined;
		state.pendingStageKey = undefined;
		state.pendingExternalOverlap = false;
	}

	function clearActive(state: AutoState) {
		state.activeID = undefined;
		state.activeEventID = undefined;
		state.activeReason = undefined;
		state.activeAt = undefined;
		state.activeOwned = false;
	}

	const selfSummarizing = (sessionID: string) => summarizesItself(getModel(sessionID)?.providerID ?? "");
	const providerNote = (sessionID: string) =>
		selfSummarizing(sessionID)
			? " This model's provider writes the summary itself; yours stays in the session instructions until the next completed compaction."
			: "";

	/** Keeps the checkpoint in the instructions only where the hook cannot supply it, and drops an older one otherwise. */
	async function placeCheckpoint(sessionID: string, key: string, checkpoint: string) {
		if (selfSummarizing(sessionID)) {
			await ctx.session.instructions.entry.put({ sessionID, key, value: checkpoint });
			return;
		}
		await ctx.session.instructions.entry.remove({ sessionID, key }).catch(() => undefined);
	}

	async function manualPendingResult(sessionID: string, state: AutoState, checkpoint: string, fresh: boolean): Promise<string | undefined> {
		if (!state.pendingID && !state.activeEventID) return undefined;

		let messages: readonly StoredMessage[] | undefined;
		try {
			messages = (await ctx.session.context({ sessionID })) as readonly StoredMessage[];
		} catch {
			// Explicit manual actions remain available when session context is unavailable.
		}
		const since = state.pendingAt ?? state.activeAt;
		const compaction = messages
			?.filter((message) => message.type === "compaction" && (since === undefined || message.time.created >= since))
			.at(-1);
		if (state.activeEventID && !state.pendingID) {
			const activeCompaction = messages
				?.filter(
					(message) =>
						message.type === "compaction" &&
						message.reason === state.activeReason &&
						state.activeAt !== undefined &&
						message.time.created >= state.activeAt,
				)
				.at(-1);
			if (activeCompaction?.status === "completed" || activeCompaction?.status === "failed") {
				if (activeCompaction.status === "completed") {
					state.generation += 1;
					state.attempt = 0;
					state.failures = 0;
					state.baselinePending = true;
					state.stageBaselinePending = true;
					state.completedAt = activeCompaction.time.created;
				}
				clearActive(state);
				state.stageSignal = undefined;
				await save(sessionID, state);
				return undefined;
			}
			return "A compaction is still pending or running for this session.";
		}
		if (state.activeEventID && (!state.activeOwned || state.activeID !== state.pendingID)) {
			return "A different compaction is already pending or running for this session.";
		}
		const ambiguousTerminal = state.pendingExternalOverlap && (compaction?.status === "completed" || compaction?.status === "failed");
		if ((compaction?.status === "completed" || compaction?.status === "failed") && !ambiguousTerminal) {
			const stageKey = state.pendingStageKey;
			if (compaction.status === "completed") {
				state.generation += 1;
				state.attempt = 0;
				state.failures = 0;
				state.baselinePending = true;
				state.stageBaselinePending = true;
				state.completedAt = compaction.time.created;
			}
			clearPending(state);
			clearActive(state);
			state.stageSignal = undefined;
			if (stageKey) await ctx.session.instructions.entry.remove({ sessionID, key: stageKey }).catch(() => undefined);
			await save(sessionID, state);
			return undefined;
		}
		if (compaction && !ambiguousTerminal) return "A compaction is still pending or running for this session.";
		if (state.activeEventID) return "A compaction is still pending or running for this session.";

		if (state.pendingID) {
			const id = state.pendingID;
			const replaced = state.pendingSource === "manual";
			// A failure of a manual request restores the automatic status it interrupted.
			if (!replaced) state.pendingPreviousStatus = state.status === "disabled" ? "disabled" : undefined;
			try {
				await placeCheckpoint(sessionID, CHECKPOINT_KEY, checkpoint);
			} catch {
				return "Checkpoint could not be saved; the already queued compaction was not changed.";
			}
			state.pendingSource = "manual";
			state.pendingSummary = checkpoint;
			announce(state);
			state.pendingApplied = undefined;
			state.pendingFresh = fresh;
			state.pendingStageKey = undefined;
			state.stageSignal = undefined;
			await save(sessionID, state);
			await ctx.session.instructions.entry.remove({ sessionID, key: STAGE_KEY }).catch(() => undefined);
			try {
				// Admission is idempotent by ID: a request still waiting stays as it is, one the user removed is queued again.
				await ctx.session.compact({ sessionID, id, delivery: "steer" });
			} catch (error) {
				await failedAttempt(sessionID, state, id, httpStatus(error));
				return failureMessage(httpStatus(error));
			}
			const replacement = replaced
				? `The earlier pending summary was replaced (${id}). Compaction runs before your next response; then continue the same task.`
				: `Your summary replaced the one of the pending automatic compaction (${id}). It runs when the current turn ends at the latest; continue the same task.`;
			return replacement + providerNote(sessionID);
		}

		clearActive(state);
		state.stageSignal = undefined;
		await save(sessionID, state);
		return undefined;
	}

	async function failedAttempt(sessionID: string, state: AutoState, id: string, status?: number) {
		if (state.lastFailureID === id) return;
		state.lastFailureID = id;
		const source = state.pendingSource;
		const stageKey = state.pendingStageKey;
		if (stageKey) await ctx.session.instructions.entry.remove({ sessionID, key: stageKey }).catch(() => undefined);
		if (source === "manual") {
			// The summary was not used, so a copy kept for a provider that writes its own is outdated.
			await ctx.session.instructions.entry.remove({ sessionID, key: CHECKPOINT_KEY }).catch(() => undefined);
			state.status = state.pendingPreviousStatus;
			if (state.status !== "disabled") state.note = undefined;
		} else {
			state.failures += 1;
			state.status = state.failures >= 3 ? "disabled" : "cooldown";
			state.retryAfter =
				state.pendingUsed !== undefined && state.pendingWindow !== undefined
					? state.pendingUsed + Math.ceil(state.pendingWindow / 20)
					: undefined;
			state.waitForRetryBaseline = state.retryAfter === undefined;
			state.note =
				state.failures >= 3
					? "3 automatic compaction attempts failed; automatic compaction is disabled, manual compact remains available"
					: `${failureMessage(status)} Retry waits for at least 5% more measured window usage.`;
		}
		clearActive(state);
		clearPending(state);
		await save(sessionID, state);
	}

	async function queue(
		sessionID: string,
		state: AutoState,
		usage: Measurement | undefined,
		source: Source,
		summary?: string,
		fresh = false,
	): Promise<string> {
		if (source !== "manual" && (usage?.used === undefined || usage.window === undefined)) {
			return "Compaction skipped: measured usage or the current model window is unknown.";
		}
		const attempt = state.attempt + 1;
		const id = await sidecar.compactID(sessionID, state.generation, attempt);
		const previousStatus = state.status;
		const stageKey = source === "stage" ? STAGE_KEY : undefined;
		state.attempt = attempt;
		if (state.status !== "disabled") state.status = "pending";
		state.pendingID = id;
		state.pendingSource = source;
		state.pendingSummary = summary;
		announce(state);
		state.pendingApplied = undefined;
		state.pendingFresh = fresh;
		state.pendingPreviousStatus = source === "manual" ? previousStatus : undefined;
		state.pendingUsed = usage?.used;
		state.pendingWindow = usage?.window;
		state.pendingAt = Date.now();
		state.pendingStageKey = stageKey;
		state.pendingExternalOverlap = false;
		clearActive(state);
		if (source !== "manual") state.note = undefined;
		if (!(await save(sessionID, state)) && source !== "manual") {
			clearPending(state);
			return "Automatic compaction disabled: persistent state could not be saved.";
		}

		if (source === "manual" && summary) {
			try {
				await placeCheckpoint(sessionID, CHECKPOINT_KEY, summary);
			} catch {
				await failedAttempt(sessionID, state, id);
				return "Checkpoint could not be saved; no compaction was queued.";
			}
			// The newer manual checkpoint supersedes the retained stage one.
			await ctx.session.instructions.entry.remove({ sessionID, key: STAGE_KEY }).catch(() => undefined);
		}
		if (stageKey && summary) {
			try {
				await placeCheckpoint(sessionID, stageKey, `Stage transition checkpoint: ${summary}`);
			} catch {
				await failedAttempt(sessionID, state, id);
				return "Stage checkpoint could not be saved; no compaction was queued.";
			}
		}

		try {
			// Automatic compaction waits for the turn to end. The agent asked for the manual one and continues from its
			// summary, so it runs at the next step, after the tools of the current step have finished.
			const admitted = await ctx.session.compact({ sessionID, id, delivery: source === "manual" ? "steer" : "queue" });
			if (admitted.id !== id) {
				await failedAttempt(sessionID, state, id);
				return "Compaction API returned an unexpected ID; the request was not treated as accepted.";
			}
			const measured = usage?.used !== undefined && usage.window !== undefined ? `; measured ${usage.used}/${usage.window} tokens` : "";
			const effect = source === "manual" ? ` It runs before your next response; then continue the same task.${providerNote(sessionID)}` : "";
			return `Compaction queued (${id}, ${source}${measured}).${effect}`;
		} catch (error) {
			await failedAttempt(sessionID, state, id, httpStatus(error));
			return `${failureMessage(httpStatus(error))} Automatic retries wait for at least 5% more measured usage.`;
		}
	}

	async function prepareMeasurement(sessionID: string, state: AutoState, usage: Measurement) {
		const result = { idleBaseline: false, stageBaseline: false, retryBaseline: false };
		if (usage.used === undefined || usage.window === undefined) return result;
		let changed = false;
		if (state.baselinePending) {
			state.baseline = usage.used;
			state.baselinePending = false;
			state.status = state.status === "disabled" ? "disabled" : undefined;
			state.retryAfter = undefined;
			state.waitForRetryBaseline = false;
			state.note = state.status === "disabled" ? state.note : undefined;
			result.idleBaseline = true;
			changed = true;
		}
		if (state.stageBaselinePending) {
			state.stageBaseline = usage.used;
			state.stageBaselinePending = false;
			result.stageBaseline = true;
			changed = true;
		}
		if (state.waitForRetryBaseline) {
			state.retryAfter = usage.used + Math.ceil(usage.window / 20);
			state.waitForRetryBaseline = false;
			result.retryBaseline = true;
			changed = true;
		}
		if (changed) await save(sessionID, state);
		return result;
	}

	async function onContext(sessionID: string, messages: readonly StoredMessage[], window?: number) {
		if (!enabled) return { used: lastUsage(messages) };
		return serialized(sessionID, async () => {
			const state = await stateFor(sessionID);
			const used = lastUsage(messages, state.completedAt);
			await prepareMeasurement(sessionID, state, { used, window });
			const policy = await sidecar.policy({ used, window, baseline: 0 });
			if (
				state.status !== "disabled" &&
				!state.pendingID &&
				!state.activeEventID &&
				used !== undefined &&
				window !== undefined &&
				used >= policy.idleThreshold &&
				state.stageNudgeGeneration !== state.generation
			) {
				state.stageNudgeGeneration = state.generation;
				const saved = await save(sessionID, state);
				return { used, stageNudge: saved ? `${await sidecar.compactID(sessionID, state.generation, 0)}_nudge` : undefined };
			}
			return { used };
		});
	}

	async function onIdle(sessionID: string, hasBackground: boolean) {
		if (!enabled || eventFailure || hasBackground) return;
		await serialized(sessionID, async () => {
			const state = await stateFor(sessionID);
			if (state.status === "disabled" || state.pendingID || state.activeEventID) return;
			const usage = await measure(sessionID, state);
			const prepared = await prepareMeasurement(sessionID, state, usage);
			if (prepared.idleBaseline || prepared.retryBaseline) return;
			if (state.stageSignal !== undefined) {
				const summary = state.stageSignal;
				state.stageSignal = undefined;
				const policy = await sidecar.policy({ ...usage, baseline: state.stageBaseline, retryAfter: state.retryAfter });
				if (!policy.stageEligible) {
					await save(sessionID, state);
					return;
				}
				await queue(sessionID, state, usage, "stage", summary);
				return;
			}
			const policy = await sidecar.policy({ ...usage, baseline: state.baseline, retryAfter: state.retryAfter });
			if (!policy.idleEligible) return;
			await queue(sessionID, state, usage, "idle");
		});
	}

	async function manual(sessionID: string, input: unknown): Promise<string> {
		if (!record(input) || typeof input.summary !== "string") return "Compaction needs a non-empty summary.";
		const checkpoint = input.summary.trim();
		if (!checkpoint) return "Compaction needs a non-empty summary.";
		const fresh = input.fresh === true;
		return serialized(sessionID, async () => {
			const state = await stateFor(sessionID);
			const pendingResult = await manualPendingResult(sessionID, state, checkpoint, fresh);
			if (pendingResult) return pendingResult;
			state.stageSignal = undefined;
			return queue(sessionID, state, undefined, "manual", checkpoint, fresh);
		});
	}

	async function stage(sessionID: string, input: unknown): Promise<string> {
		if (!enabled) return "Automatic stage compaction is off; manual compact remains available.";
		if (!record(input) || typeof input.summary !== "string") return "Stage compaction needs a summary.";
		const summary = input.summary.trim();
		if (!summary) return "Stage compaction needs a non-empty summary.";
		if (summary.length > 8_000) return "Stage summary is too long; provide a concise checkpoint under 8,000 characters.";
		return serialized(sessionID, async () => {
			const state = await stateFor(sessionID);
			if (state.pendingID || state.activeEventID) return "A compaction is already pending or running for this session.";
			if (state.status === "disabled") return `Automatic stage compaction disabled: ${state.note ?? "event state unavailable"}.`;
			if (state.stageSignal !== undefined) return "A stage compaction is already deferred until the session becomes idle.";
			const usage = await measure(sessionID, state);
			const prepared = await prepareMeasurement(sessionID, state, usage);
			if (prepared.idleBaseline || prepared.stageBaseline || prepared.retryBaseline) {
				return "Stage compaction skipped: the first measurement became the baseline; wait for measurable research growth.";
			}
			if (usage.used === undefined || usage.window === undefined) {
				return "Stage compaction skipped: measured usage or the current model window is unknown.";
			}
			if (state.retryAfter !== undefined && usage.used < state.retryAfter) {
				return `Stage compaction cooling down: wait until measured usage reaches ${state.retryAfter} tokens.`;
			}
			const baseline = state.stageBaseline ?? usage.used;
			const growth = usage.used - baseline;
			const policy = await sidecar.policy({ ...usage, baseline: state.stageBaseline, retryAfter: state.retryAfter });
			const minimumUsed = policy.usedThreshold;
			const minimumGrowth = policy.stageGrowth;
			if (!policy.stageEligible) {
				return `Stage compaction skipped: measured ${usage.used}/${usage.window}, growth ${growth}; requires used >= ${minimumUsed} tokens (30% of window) and growth >= ${minimumGrowth} tokens (15% of window) since baseline ${baseline}.`;
			}
			state.stageSignal = summary;
			if (!(await save(sessionID, state))) return "Stage compaction disabled: persistent state could not be saved.";
			return `Stage checkpoint accepted: measured ${usage.used}/${usage.window} tokens (minimum ${minimumUsed} tokens used), growth ${growth}; minimum growth ${minimumGrowth} tokens (15% of window). Compaction is deferred until the session is idle and will not interrupt current work.`;
		});
	}

	async function onCompaction(sessionID: string, providerID: string): Promise<CompactionAnswer> {
		return serialized(sessionID, async () => {
			// The hook does not name its request. OpenCode records a compaction as running before it calls the hook, a
			// requested one under the request's ID, and records nothing for a background summary.
			let messages: readonly StoredMessage[];
			try {
				messages = (await ctx.session.context({ sessionID })) as readonly StoredMessage[];
			} catch {
				return { background: false };
			}
			const running = messages.filter((message) => message.type === "compaction" && message.status === "running").at(-1);
			if (!running) return { background: true };
			const state = await stateFor(sessionID);
			if (summarizesItself(providerID) || running.id !== state.pendingID) return { background: false };
			if (!state.pendingSummary) return { background: false };
			state.pendingApplied = true;
			await save(sessionID, state);
			return { background: false, summary: state.pendingSummary, fresh: state.pendingFresh === true };
		});
	}

	async function onEvent(event: unknown) {
		if (!record(event) || typeof event.type !== "string") return;
		const data = event.data;
		if (!record(data)) return;
		const type = event.type;
		if (type !== "session.compaction.started" && type !== "session.compaction.ended" && type !== "session.compaction.failed") return;
		const eventID = typeof event.id === "string" ? event.id : "";
		const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
		const reason = data.reason;
		if (!eventID || !sessionID || (reason !== "auto" && reason !== "manual")) {
			eventLost();
			return;
		}
		let stageContinuation: { id: string; summary: string } | undefined;
		let failedRequest: { id: string; resume: boolean } | undefined;
		await serialized(sessionID, async () => {
			const state = await stateFor(sessionID);
			if (!appendEvent(state, eventID)) return;
			// Any completed compaction makes earlier checkpoints outdated, including those left by a previous plugin
			// version. Only the checkpoint of a pending request that the hook did not apply is still needed.
			const waiting = state.pendingSource === "manual" || state.pendingSource === "stage";
			if (type === "session.compaction.ended" && (!waiting || state.pendingApplied)) {
				for (const key of [CHECKPOINT_KEY, STAGE_KEY]) {
					await ctx.session.instructions.entry.remove({ sessionID, key }).catch(() => undefined);
				}
			}
			const inputID = typeof data.inputID === "string" ? data.inputID : undefined;
			if (type === "session.compaction.started") {
				state.stageSignal = undefined;
				if (state.activeEventID) {
					state.status = "disabled";
					state.note = "overlapping compaction start events; automatic compaction disabled to avoid duplicates";
					clearActive(state);
					await save(sessionID, state);
					return;
				}
				state.activeEventID = eventID;
				state.activeID = inputID;
				state.activeReason = reason;
				state.activeAt = typeof event.created === "number" ? event.created : Date.now();
				state.activeOwned = state.pendingID !== undefined && inputID === state.pendingID;
				if (state.pendingID && !state.activeOwned) {
					state.pendingExternalOverlap = true;
					state.status = "disabled";
					state.note = "unmatched compaction start while a request was pending; automatic compaction disabled";
				} else {
					if (state.activeOwned) state.pendingExternalOverlap = false;
					if (state.status !== "disabled") {
						state.status = "compacting";
					}
				}
				await save(sessionID, state);
				return;
			}
			if (type === "session.compaction.failed") {
				if (state.pendingID && inputID === state.pendingID) {
					if (state.pendingSource !== "idle") {
						const cancelled = record(data.error) && data.error.type === "aborted";
						failedRequest = { id: state.pendingID, resume: !cancelled && state.attempt <= MAX_RESUMED_FAILURES };
					}
					await failedAttempt(sessionID, state, state.pendingID, record(data.error) ? httpStatus(data.error) : undefined);
					return;
				}
				if (state.pendingID) {
					state.pendingExternalOverlap = true;
					state.status = "disabled";
					state.note = "unmatched compaction failure while a request was pending; automatic compaction disabled";
					await save(sessionID, state);
					return;
				}
				const failedAt = typeof event.created === "number" ? event.created : Date.now();
				const matchesActive =
					state.activeEventID !== undefined &&
					state.activeReason === reason &&
					(inputID === undefined ? state.activeID === undefined : state.activeID === inputID) &&
					(state.activeAt === undefined || failedAt >= state.activeAt);
				if (matchesActive) {
					clearActive(state);
					state.status = state.status === "disabled" ? "disabled" : enabled ? "cooldown" : undefined;
					state.waitForRetryBaseline = enabled && state.status !== "disabled";
					state.note = enabled && state.status !== "disabled"
						? "a compaction failed; automatic retry waits for a new measurement and at least 5% more usage"
						: state.note;
				}
				await save(sessionID, state);
				return;
			}
			if (!state.activeEventID) {
				if (enabled && !eventFailure && state.status !== "disabled" && !state.pendingID) {
					try {
						const messages = (await ctx.session.context({ sessionID })) as readonly StoredMessage[];
						const endedAt = typeof event.created === "number" ? event.created : Date.now();
						const completedAfter = state.completedAt === undefined ? controllerStartedAt : state.completedAt + 1;
						const completed = messages
							.filter(
								(message) =>
									message.type === "compaction" &&
									message.status === "completed" &&
									message.reason === reason &&
									message.time.created >= completedAfter &&
									message.time.created <= endedAt,
							)
							.at(-1);
						if (completed) {
							state.generation += 1;
							state.attempt = 0;
							state.failures = 0;
							state.baseline = undefined;
							state.baselinePending = true;
							state.stageBaseline = undefined;
							state.stageBaselinePending = true;
							state.stageSignal = undefined;
							state.completedAt = completed.time.created;
							state.retryAfter = undefined;
							state.waitForRetryBaseline = false;
							state.pendingExternalOverlap = false;
							state.status = undefined;
							state.note = undefined;
							await save(sessionID, state);
							return;
						}
					} catch {
						// Without the completed session record, preserve the fail-safe disable below.
					}
				}
				if (enabled) {
					state.status = "disabled";
					state.note = "compaction ended without a matching start; automatic compaction disabled";
				}
				await save(sessionID, state);
				return;
			}
			// The public ended event has no inputID; only consume it for the active session/reason in chronological order.
			const endedAt = typeof event.created === "number" ? event.created : Date.now();
			if (state.activeReason !== reason || (state.activeAt !== undefined && endedAt < state.activeAt)) {
				await save(sessionID, state);
				return;
			}
			const ownsPending = state.activeOwned && state.pendingID !== undefined && state.activeID === state.pendingID;
			const pendingOther = state.pendingID !== undefined && !ownsPending;
			if (ownsPending && state.pendingSource === "stage" && state.pendingSummary) {
				stageContinuation = {
					id: await sidecar.stageContinuationID(sessionID, state.generation + 1),
					summary: state.pendingSummary,
				};
			}
			state.generation += 1;
			if (!pendingOther) {
				state.attempt = 0;
				state.failures = 0;
			}
			state.baseline = undefined;
			state.baselinePending = true;
			state.stageBaseline = undefined;
			state.stageBaselinePending = true;
			state.completedAt = typeof event.created === "number" ? event.created : undefined;
			state.retryAfter = undefined;
			state.waitForRetryBaseline = false;
			if (ownsPending) clearPending(state);
			if (pendingOther) {
				state.status = "disabled";
				state.note = "another compaction completed while a request was pending; automatic compaction disabled";
			} else if (state.status !== "disabled") {
				state.status = undefined;
				state.note = undefined;
			}
			clearActive(state);
			await save(sessionID, state);
		});
		if (failedRequest) {
			// The agent was told that its summary would replace the context and the task would go on. A plugin error in the
			// compaction ends OpenCode's turn, so the notice resumes it. A turn the user stopped stays stopped.
			await ctx.session
				.synthetic({
					sessionID,
					id: `${failedRequest.id}_failed`,
					text: failureNotice,
					description: "Compaction failed",
					delivery: "steer",
					resume: failedRequest.resume,
				})
				.catch(() => console.warn("compact: unable to report a failed compaction"));
		}
		if (stageContinuation) {
			try {
				await ctx.session.synthetic({
					sessionID,
					id: stageContinuation.id,
					text: "Continue the same task from the completed stage checkpoint. Do not wait for another user prompt.",
					description: "Resume after stage compaction",
					delivery: "steer",
				});
			} catch {
				await serialized(sessionID, async () => {
					const state = await stateFor(sessionID);
					state.status = "disabled";
					state.note = "stage compaction completed, but its synthetic continuation could not be queued; automatic compaction is disabled";
					await save(sessionID, state);
				});
			}
		}
	}

	function eventLost() {
		if (enabled) eventFailure ??= EVENTS_LOST;
	}

	/** Drops the cached state: a moved session is continued by the plugin of its new folder, a deleted one by nobody. */
	async function forget(sessionID: string, deleted: boolean) {
		await serialized(sessionID, async () => {
			const pendingID = states.get(sessionID)?.pendingID;
			states.delete(sessionID);
			if (!deleted) return;
			if (pendingID) withdraw(pendingID);
			await ctx.storage.remove(`${STATE_PREFIX}${sessionID}`).catch(() => undefined);
		});
	}

	async function status(sessionID: string): Promise<string> {
		if (eventFailure) return ` | auto-compact disabled: ${eventFailure}`;
		return serialized(sessionID, async () => {
			const state = await stateFor(sessionID);
			if (state.pendingID) return " | compact pending";
			if (state.activeEventID) return " | compact running";
			if (!enabled) return " | auto-compact off";
			if (state.status === "disabled") return ` | auto-compact disabled: ${state.note ?? "state unavailable"}`;
			if (state.status === "cooldown" && state.note) return ` | auto-compact cooldown: ${state.note}`;
			return "";
		});
	}

	function dispose() {
		for (const id of [...announced]) withdraw(id);
	}

	return { enabled, onIdle, onEvent, eventLost, forget, onContext, manual, stage, onCompaction, dispose, status };
}
