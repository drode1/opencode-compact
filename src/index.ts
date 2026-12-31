import { setTimeout as sleep } from "node:timers/promises";
import type { Plugin } from "@opencode/plugin";
import { createAutoController } from "./auto-controller.js";
import { contextLine } from "./context-usage.js";
import { startCompactSidecar } from "./sidecar.js";
import { modelWindow, type ModelList, type StoredMessage } from "./usage-source.js";

const RESUBSCRIBE_MS = 1_000;
const stageNudge =
	"Measured context usage has reached at least 55% of the current window. If a milestone is complete or stale output has piled up, call compact({summary}) with the assignment word for word, what is not done yet, findings, decisions, files, constraints and next step, then continue. Otherwise continue the current work; this reminder does not itself compact or interrupt.";

interface Snapshot {
	used?: number;
	window?: number;
	/** Model requests since the plugin started or since the last `compact`. */
	requests: number;
	at: number;
	started: number;
	model: { providerID: string; id: string };
}

const plugin: Plugin.Plugin = {
	id: "compact",
	async setup(ctx) {
		const snapshots = new Map<string, Snapshot>();
		let models: ModelList | undefined = await ctx.model.list().catch(() => undefined);
		const sidecar = await startCompactSidecar();
		const auto = await createAutoController(ctx, () => models, (sessionID) => snapshots.get(sessionID)?.model, sidecar).catch(async (error) => {
			await sidecar.close().catch(() => undefined);
			throw error;
		});
		const controller = new AbortController();
		const eventTypes = ["model.updated", "session.compaction.started", "session.compaction.ended", "session.compaction.failed", "session.moved", "session.deleted"] as const;
		// OpenCode sends the events of a session to the plugin of every open folder. Only the one of the session's own
		// folder queued its compactions, and another one would overwrite the stored state with its older copy.
		const elsewhere = async (sessionID: string) => {
			const session = await ctx.session.get({ sessionID }).catch(() => undefined);
			return session?.location !== undefined && session.location.directory !== ctx.location.directory;
		};
		const eventTask = (async () => {
			while (!controller.signal.aborted) {
				try {
					for await (const event of ctx.event.subscribe({ types: eventTypes, signal: controller.signal })) {
						if (event.type === "model.updated") {
							models = await ctx.model.list().catch(() => models);
						} else if (event.type === "session.deleted") {
							snapshots.delete(event.data.sessionID);
							await auto.forget(event.data.sessionID, true);
						} else if (event.type === "session.moved") {
							await auto.forget(event.data.sessionID, false);
						} else if (!(await elsewhere(event.data.sessionID))) {
							await auto.onEvent(event).catch(() => auto.eventLost());
						}
					}
				} catch {
					// Reported below, like a stream that ended.
				}
				if (controller.signal.aborted) return;
				auto.eventLost();
				await sleep(RESUBSCRIBE_MS, undefined, { signal: controller.signal, ref: false }).catch(() => undefined);
			}
		})();

		const registration = await ctx.session.hook("context", async (event) => {
			const now = Date.now();
			const stored = await ctx.session.context({ sessionID: event.sessionID }).catch(() => []);
			const window = modelWindow(models, event.model.providerID, event.model.id);
			const previous = snapshots.get(event.sessionID);
			// An error in this hook fails the whole turn, and the turn does not need the measurement.
			const measurement = await auto.onContext(event.sessionID, stored as readonly StoredMessage[], window).catch((error: unknown) => {
				console.warn(`opencode-compact: context measurement skipped: ${error instanceof Error ? error.message : String(error)}`);
				return { used: previous?.used, stageNudge: undefined };
			});
			const { used, stageNudge: nudgeID } = measurement;
			const started = previous?.started ?? stored[0]?.time.created ?? now;
			snapshots.set(event.sessionID, {
				used,
				window,
				requests: (previous?.requests ?? 0) + 1,
				at: now,
				started,
				model: { providerID: event.model.providerID, id: event.model.id },
			});
			// The instructions on when to compact live in the tool descriptions: an extra system part
			// would differ from OpenCode's compaction request and miss the history cache.
			if (auto.enabled) {
				if (nudgeID) {
					await ctx.session.synthetic({
						sessionID: event.sessionID,
						id: nudgeID,
						text: stageNudge,
						description: "Context usage reminder",
						delivery: "steer",
					}).catch(() => console.warn("compact: unable to deliver context reminder"));
				}
			}
		});

		const compactionRegistration = await ctx.session.hook("compaction", async (event) => {
			const { background, summary, fresh } = await auto.onCompaction(event.sessionID, event.model.providerID);
			// OpenCode would use a held background summary without asking again, in place of the agent's own. Rejecting
			// fails only that background attempt, before its model request; OpenCode gives up after two per compaction.
			if (background) throw new Error("opencode-compact declined a background summary: the agent writes its own");
			// With a result OpenCode skips its own summary request and still keeps the recent messages beside it.
			// Its `keepID` names the first of those messages; a null one keeps none.
			if (summary) event.result = fresh ? { summary, metadata: { keepID: null } } : { summary };
		});

		const idleRegistration = auto.enabled
			? await ctx.session.hook("experimental.idle", async (event) => {
					const ownShellOrCodemode = event.background.some(
						(work) => work.sessionID === event.sessionID && (work.kind === "shell" || work.kind === "codemode"),
					);
					// An error in this hook marks the finished turn as failed.
					await auto.onIdle(event.sessionID, ownShellOrCodemode).catch((error: unknown) => {
						console.warn(`opencode-compact: idle check skipped: ${error instanceof Error ? error.message : String(error)}`);
					});
				})
			: undefined;

		const tools = await ctx.tool.transform((editor) => {
			editor.add({
				name: "context_usage",
				description: "Report the last measured context usage of this session and automatic compaction state without changing it.",
				input: { type: "object", properties: {}, additionalProperties: false },
				options: { codemode: true },
				execute: async (_input, context) => {
					const snapshot = snapshots.get(context.sessionID);
					if (!snapshot) {
						return { content: `Context usage unknown: no model request has been recorded in this session yet.${await auto.status(context.sessionID)}` };
					}
					const line = contextLine({ ...snapshot, now: snapshot.at, elapsed: snapshot.at - snapshot.started });
					return { content: `${line} | requests ${snapshot.requests}${await auto.status(context.sessionID)}` };
				},
			});
			editor.add({
				name: "compact",
				description:
					"Replace older context with your summary and continue the task from it. It takes effect before your next response. Call it after every completed milestone, such as planning before implementation or implementation before testing, when stale tool output piles up, and before switching to another task; do not wait for the context to fill up. Call it by itself, without other tools in the same step. The summary is what remains of the older context, so include the goal, findings, files, decisions, constraints and next step. Copy the assignment you work on word for word, with its rules and IDs, and list what is not done yet: details you leave out are lost. A newer call replaces a summary that is still waiting. This action is not subject to auto thresholds.",
				input: {
					type: "object",
					properties: {
						summary: {
							type: "string",
							description: "The assignment with its rules and IDs word for word, current state, findings, changed files, decisions, constraints, what is not done yet and next actions.",
						},
						fresh: {
							type: "boolean",
							description:
								"true continues from the summary alone, without the recent messages. Use it when the next stage needs a clean context, such as reviewing your own work with fresh eyes. Default: false.",
						},
					},
					required: ["summary"],
					additionalProperties: false,
				},
				options: { codemode: false },
				execute: async (input, context) => {
					const result = await auto.manual(context.sessionID, input);
					const previous = snapshots.get(context.sessionID);
					if (previous && result.startsWith("Compaction queued")) snapshots.set(context.sessionID, { ...previous, requests: 0, at: Date.now() });
					return {
						content: result,
					};
				},
			});
			if (auto.enabled) {
				editor.add({
					name: "compact_stage",
					description:
						"The deferred variant of compact, for a stage boundary where the current turn must finish first; otherwise prefer compact. Pass a checkpoint of the assignment with its rules and IDs word for word, findings, decisions, files, constraints, what is not done yet and next step: it becomes the summary. Compaction waits until the session is idle, then the task continues from the checkpoint. It requires at least 30% measured usage and 15% growth since the first measurement of this session or after the last completed compaction.",
					input: {
						type: "object",
						properties: {
							summary: {
								type: "string",
								description: "The stage checkpoint: the assignment word for word, findings, files, decisions, constraints, what is not done yet and next step.",
							},
						},
						required: ["summary"],
						additionalProperties: false,
					},
					options: { codemode: false },
					execute: async (input, context) => ({ content: await auto.stage(context.sessionID, input) }),
				});
			}
		});

		return async () => {
			controller.abort();
			await registration.dispose();
			await compactionRegistration.dispose();
			await idleRegistration?.dispose();
			await tools.dispose();
			await eventTask;
			auto.dispose();
			await sidecar.close().catch(() => undefined);
		};
	},
};

export default plugin;
