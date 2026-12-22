import type { Plugin } from "@opencode/plugin";
import { createAutoController } from "./auto-controller.js";
import { contextLine } from "./context-usage.js";
import { modelWindow, type ModelList, type StoredMessage } from "./usage-source.js";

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
		const auto = await createAutoController(ctx, () => models, (sessionID) => snapshots.get(sessionID)?.model);
		const controller = new AbortController();
		const eventTypes = ["model.updated", "session.compaction.started", "session.compaction.ended", "session.compaction.failed"] as const;
		const eventTask = (async () => {
			try {
				for await (const event of ctx.event.subscribe({ types: eventTypes, signal: controller.signal })) {
					if (event.type === "model.updated") {
						models = await ctx.model.list().catch(() => models);
					} else {
						await auto.onEvent(event);
					}
				}
				if (!controller.signal.aborted) await auto.eventLost();
			} catch {
				if (!controller.signal.aborted) await auto.eventLost();
			}
		})();

		const registration = await ctx.session.hook("context", async (event) => {
			const now = Date.now();
			const stored = await ctx.session.context({ sessionID: event.sessionID }).catch(() => []);
			const window = modelWindow(models, event.model.providerID, event.model.id);
			const measurement = await auto.onContext(event.sessionID, stored as readonly StoredMessage[], window);
			const { used, followupSummary } = measurement;
			const previous = snapshots.get(event.sessionID);
			const started = previous?.started ?? stored[0]?.time.created ?? now;
			snapshots.set(event.sessionID, {
				used,
				window,
				requests: (previous?.requests ?? 0) + 1,
				at: now,
				started,
				model: { providerID: event.model.providerID, id: event.model.id },
			});
			// Dynamic telemetry invalidates the cached system prefix on every step.
			if (ctx.options.systemTelemetry !== false) {
				const status = await auto.status(event.sessionID);
				event.system.push({ type: "text", text: `${contextLine({ used, window, now, elapsed: now - started })}${status}` });
			}
			if (followupSummary) {
				event.system.push({ type: "text", text: `Stage checkpoint from the completed compaction: ${followupSummary}` });
			}
		});

		const idleRegistration = auto.enabled
			? await ctx.session.hook("experimental.idle", async (event) => {
					const ownShellOrCodemode = event.background.some(
						(work) => work.sessionID === event.sessionID && (work.kind === "shell" || work.kind === "codemode"),
					);
					await auto.onIdle(event.sessionID, ownShellOrCodemode);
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
					"Manually compact at a stage boundary. Include the goal, findings, files, decisions, constraints and next step in the checkpoint. This manual action is not subject to auto thresholds.",
				input: {
					type: "object",
					properties: {
						summary: {
							type: "string",
							description: "Goal, current state, findings, changed files, decisions, constraints and next actions.",
						},
					},
					required: ["summary"],
					additionalProperties: false,
				},
				options: { codemode: true },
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
						"At an explicit research-to-implementation or other stage boundary, defer compaction until the session is idle. It requires at least 30% measured usage and 15% growth since the first measurement of this session or after the last completed compaction. Summarize the goal, findings, files, decisions, constraints and next step.",
					input: {
						type: "object",
						properties: {
							summary: {
								type: "string",
								description: "A brief stage checkpoint: goal, findings, files, decisions, constraints and next step.",
							},
						},
						required: ["summary"],
						additionalProperties: false,
					},
					options: { codemode: true },
					execute: async (input, context) => ({ content: await auto.stage(context.sessionID, input) }),
				});
			}
		});

		return async () => {
			controller.abort();
			await registration.dispose();
			await idleRegistration?.dispose();
			await tools.dispose();
			await eventTask;
		};
	},
};

export default plugin;
