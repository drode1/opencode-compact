import { Plugin } from "@opencode/plugin";
import { contextLine } from "./context-usage.js";
import { lastUsage, modelWindow, type ModelList } from "./usage-source.js";

/** What the last model request of a session measured; `context_usage` reports it. */
interface Snapshot {
	used?: number;
	window?: number;
	/** Model requests since the plugin started or since the last `compact`. */
	requests: number;
	at: number;
	started: number;
}

export default Plugin.define({
	id: "opencode-compact",
	async setup(ctx) {
		const snapshots = new Map<string, Snapshot>();
		let models: ModelList | undefined = await ctx.model.list().catch(() => undefined);
		const controller = new AbortController();
		void (async () => {
			try {
				for await (const _ of ctx.event.subscribe({ types: ["model.updated"], signal: controller.signal })) {
					models = await ctx.model.list().catch(() => models);
				}
			} catch {
				// Without the stream the last known windows stay in use.
			}
		})();

		const registration = await ctx.session.hook("context", async (event) => {
			const now = Date.now();
			const stored = await ctx.session.context({ sessionID: event.sessionID }).catch(() => []);
			const used = lastUsage(stored);
			const window = modelWindow(models, event.model.providerID, event.model.id);
			const previous = snapshots.get(event.sessionID);
			const started = previous?.started ?? stored[0]?.time.created ?? now;
			snapshots.set(event.sessionID, { used, window, requests: (previous?.requests ?? 0) + 1, at: now, started });
			event.system.push({ type: "text", text: contextLine({ used, window, now, elapsed: now - started }) });
		});

		const tools = await ctx.tool.transform((editor) => {
			editor.add({
				name: "context_usage",
				description: "Report the measured context usage of this session without changing it.",
				input: { type: "object", properties: {}, additionalProperties: false },
				options: { codemode: true },
				execute: async (_input, context) => {
					const snapshot = snapshots.get(context.sessionID);
					if (!snapshot) {
						return { content: "Context usage unknown: no model request has been recorded in this session yet." };
					}
					const line = contextLine({ ...snapshot, now: snapshot.at, elapsed: snapshot.at - snapshot.started });
					return { content: `${line} | requests ${snapshot.requests}` };
				},
			});
			editor.add({
				name: "compact",
				description:
					"Replace older context with a checkpoint summary at the end of a step. The session continues with the same task.",
				input: {
					type: "object",
					properties: {
						summary: {
							type: "string",
							description: "Goal, current state, next actions, decisions and task-specific facts.",
						},
					},
					required: ["summary"],
					additionalProperties: false,
				},
				options: { codemode: true },
				execute: async (input, context) => {
					const { summary } = input as { summary?: unknown };
					const checkpoint = typeof summary === "string" ? summary.trim() : "";
					if (!checkpoint) return { content: "Compaction needs a non-empty summary." };
					await ctx.session.instructions.entry.put({ sessionID: context.sessionID, key: "checkpoint", value: checkpoint });
					const admitted = await ctx.session.compact({ sessionID: context.sessionID });
					const previous = snapshots.get(context.sessionID);
					if (previous) snapshots.set(context.sessionID, { ...previous, requests: 0, at: Date.now() });
					return {
						content: `Compaction admitted (${admitted.id}). Continue the same task; the checkpoint is carried into the next request.`,
					};
				},
			});
		});

		return async () => {
			controller.abort();
			await registration.dispose();
			await tools.dispose();
		};
	},
});
