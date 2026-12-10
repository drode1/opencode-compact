import { Plugin } from "@opencode/plugin";
import { contextLine, type Usage } from "./context-usage.js";
import { lastUsage, modelWindow } from "./usage-source.js";

interface Snapshot extends Usage {
	slots: number;
	at: number;
	elapsed?: number;
}

const snapshots = new Map<string, Snapshot>();

function elapsedSince(started: number | undefined, now: number): number | undefined {
	if (started === undefined || !Number.isFinite(started) || started > now) return undefined;
	return now - started;
}

export default Plugin.define({
	id: "opencode-compact",
	async setup(ctx) {
		const registration = await ctx.session.hook("context", async (event) => {
			const now = Date.now();
			const usage = lastUsage(event.messages);
			const models = await ctx.model.list().catch(() => undefined);
			const window = modelWindow(models, event.model.providerID, event.model.id);
			const session = snapshots.get(event.sessionID);
			const slots = (session?.slots ?? 0) + 1;
			const elapsed = session?.elapsed ?? 0;
			snapshots.set(event.sessionID, { ...usage, window, slots, at: now, elapsed });
			event.system.push({
				type: "text",
				text: contextLine({ used: usage.used, window, now, elapsed }),
			});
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
					return {
						content: `${contextLine({
							used: snapshot.used,
							window: snapshot.window,
							now: snapshot.at,
							elapsed: snapshot.elapsed,
						})} | requests ${snapshot.slots}`,
					};
				},
			});
			editor.add({
				name: "compact",
				description:
					"Replace older context with a checkpoint summary at the end of a step. The session continues with the same task.",
				input: {
					type: "object",
					properties: {
						summary: { type: "string", description: "Goal, current state, next actions, decisions and task-specific facts." },
					},
					required: ["summary"],
					additionalProperties: false,
				},
				options: { codemode: true },
				execute: async (input, context) => {
					const summary = typeof (input as { summary?: unknown }).summary === "string" ? (input as { summary: string }).summary.trim() : "";
					if (!summary) return { content: "Compaction needs a non-empty summary." };
					await ctx.session.instructions.entry.put({
						sessionID: context.sessionID,
						key: "checkpoint",
						value: summary,
					});
					await ctx.session.compact({ sessionID: context.sessionID });
					snapshots.set(context.sessionID, {
						slots: 0,
						at: Date.now(),
						elapsed: snapshots.get(context.sessionID)?.elapsed ?? 0,
					});
					return { content: "Compaction admitted. Continue the same task; the checkpoint is carried into the next request." };
				},
			});
		});

		return async () => {
			await registration.dispose();
			await tools.dispose();
		};
	},
});
