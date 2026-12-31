import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import plugin from "../src/index.js";
import type { ModelList, StoredMessage } from "../src/usage-source.js";
import { suppliedSummaries } from "../src/supplied-summaries.js";
import { IsolatedFleetReceiverSimulator } from "./fleet-receiver-simulator.js";

interface ContextEvent {
	sessionID: string;
	model: { providerID: string; id: string };
	system: { type: "text"; text: string }[];
	messages: unknown[];
}

interface FakeTool {
	description?: string;
	options?: { codemode?: boolean };
	execute(input: unknown, context: { sessionID: string }): Promise<{ content: string }>;
}

const model = { providerID: "p", id: "m" };

// Expected wire values used by the host assertions; production IDs come from the Rust sidecar.
const expectedSessionID = (sessionID: string) => sessionID.replace(/[^a-zA-Z0-9_-]/g, "_");
const compactID = (sessionID: string, generation: number, attempt: number) =>
	`msg_compactauto_${expectedSessionID(sessionID)}_g${generation}_a${attempt}`;
const stageContinuationID = (sessionID: string, generation: number) =>
	`msg_compactauto_${expectedSessionID(sessionID)}_g${generation}_continue`;

/** A plugin host that records what the plugin asks OpenCode to do. */
async function start(
	stored: Record<string, StoredMessage[]> = {},
	options: { contextFails?: boolean; storageSetFails?: boolean; auto?: boolean; omitAutoOption?: boolean; storage?: Map<string, string>; compactErrors?: unknown[]; syntheticErrors?: unknown[]; fleetReceiver?: IsolatedFleetReceiverSimulator; directory?: string } = {},
) {
	let models: ModelList = { data: [{ ...model, limit: { context: 10_000 } }] };
	let hook: ((event: ContextEvent) => Promise<void>) | undefined;
	let lastMessages: unknown[] = [];
	const hooks = new Map<string, (event: any) => Promise<void>>();
	const tools = new Map<string, FakeTool>();
	const calls: unknown[] = [];
	const storage = options.storage ?? new Map<string, string>();
	const compactErrors = options.compactErrors ?? [];
	const syntheticErrors = options.syntheticErrors ?? [];
	const queue: { event?: unknown; error?: Error; done: ReturnType<typeof Promise.withResolvers<void>> }[] = [];
	let wake: () => void = () => undefined;
	let subscription: AbortSignal | undefined;
	const subscribed = Promise.withResolvers<void>();

	const ctx = {
		location: { directory: options.directory ?? "/project" },
		options: options.omitAutoOption ? {} : { auto: options.auto ?? false },
		storage: {
			get: async (key: string) => storage.get(key),
			set: async (key: string, value: string) => {
				if (options.storageSetFails) throw new Error("storage unavailable");
				storage.set(key, value);
			},
			remove: async (key: string) => void storage.delete(key),
			scan: async () => ({ entries: [], next: undefined }),
		},
		model: { list: async () => models },
		event: {
			subscribe: ({ signal }: { signal: AbortSignal }) =>
				(async function* () {
					subscription = signal;
					subscribed.resolve();
					while (!signal.aborted) {
						const next = queue.shift();
						if (!next) {
							await new Promise<void>((resolve) => {
								wake = resolve;
								signal.addEventListener("abort", () => resolve(), { once: true });
							});
							continue;
						}
						if (next.error) {
							next.done.resolve();
							throw next.error;
						}
						try {
							yield next.event;
						} finally {
							next.done.resolve();
						}
					}
				})(),
		},
		session: {
			hook: async (name: string, callback: (event: any) => Promise<void>) => {
				if (name === "context") hook = callback as (event: ContextEvent) => Promise<void>;
				hooks.set(name, callback);
				return { dispose: async () => void calls.push(`dispose ${name}`) };
			},
			// Every session of these tests is in /project.
			get: async () => ({ location: { directory: "/project" } }),
			context: async ({ sessionID }: { sessionID: string }) => {
				if (options.contextFails) throw new Error("unavailable");
				return stored[sessionID] ?? [];
			},
			instructions: {
				entry: {
					put: async (input: unknown) => void calls.push(["put", input]),
					remove: async (input: unknown) => void calls.push(["remove", input]),
				},
			},
			compact: async (input: { sessionID: string; id?: string; delivery?: string }) => {
				calls.push(["compact", input]);
				if (compactErrors.length) throw compactErrors.shift();
				return { id: input.id ?? "inbox-1" };
			},
			synthetic: async (input: { sessionID: string; id?: string; text: string; description?: string; delivery?: string }) => {
				calls.push(["synthetic", input]);
				options.fleetReceiver?.receive({ kind: "opencode.session.synthetic", payload: input });
				if (syntheticErrors.length) throw syntheticErrors.shift();
				return { id: input.id ?? "synthetic-1" };
			},
		},
		tool: {
			transform: async (callback: (editor: { add(tool: FakeTool & { name: string }): void }) => void) => {
				callback({ add: (tool) => tools.set(tool.name, tool) });
				return { dispose: async () => void calls.push("dispose tools") };
			},
		},
	};
	const cleanup = await plugin.setup(ctx as unknown as Plugin.Context);
	if (!hook || !cleanup) throw new Error("plugin did not register its hook and cleanup");
	await subscribed.promise;
	const contextHook = hook;

	return {
		calls,
		hooks,
		storage,
		toolNames: () => [...tools.keys()],
		toolOptions: (name: string) => tools.get(name)?.options,
		toolDescription: (name: string) => tools.get(name)?.description,
		messages: () => lastMessages,
		reminders: () => calls.filter(call => Array.isArray(call) && call[0] === "synthetic" && call[1]?.description === "Context usage reminder"),
		async request(sessionID: string, initialMessages: unknown[] = [], providerID = model.providerID) {
			const event: ContextEvent = { sessionID, model: { ...model, providerID }, system: [], messages: [...initialMessages] };
			await contextHook(event);
			lastMessages = event.messages;
			return event.system.map((part) => part.text).join("\n");
		},
		async usage(sessionID: string) {
			await this.request(sessionID);
			return this.tool("context_usage", sessionID);
		},
		async tool(name: string, sessionID: string, input: unknown = {}) {
			const tool = tools.get(name);
			if (!tool) throw new Error(`tool ${name} is not registered`);
			return (await tool.execute(input, { sessionID })).content;
		},
		async updateModels(next: ModelList) {
			models = next;
			await this.emit({ type: "model.updated" });
		},
		async emit(event: unknown) {
			const done = Promise.withResolvers<void>();
			queue.push({ event, done });
			wake();
			await done.promise;
		},
		/** Runs the compaction hook as OpenCode does: with the running compaction's record already in history. */
		async compaction(sessionID: string, runningID?: string, providerID = model.providerID) {
			const history = stored[sessionID] ?? [];
			if (runningID) stored[sessionID] = [...history, { id: runningID, type: "compaction", status: "running", time: { created: Date.now() } }];
			const event: { sessionID: string; model: typeof model; messages: unknown[]; result?: { summary: string; metadata?: Record<string, unknown> } } = {
				sessionID,
				model: { ...model, providerID },
				messages: [],
			};
			await hooks.get("compaction")?.(event);
			stored[sessionID] = history;
			return event.result;
		},
		async idle(sessionID: string, background: unknown[] = []) {
			const idle = hooks.get("experimental.idle");
			if (idle) await idle({ sessionID, background });
		},
		setStored(sessionID: string, messages: StoredMessage[]) {
			stored[sessionID] = messages;
		},
		failEvents() {
			const done = Promise.withResolvers<void>();
			queue.push({ error: new Error("event stream lost"), done });
			wake();
			return done.promise.then(() => Bun.sleep(0));
		},
		subscription: () => subscription,
		cleanup,
	};
}

const tokens = (input: number, output: number, reasoning: number, read: number, write = 0) => ({
	input,
	output,
	reasoning,
	cache: { read, write },
});


const compactIDs = (host: Awaited<ReturnType<typeof start>>) =>
	(host.calls as [string, { id?: string }][]).filter(([name]) => name === "compact").map(([, input]) => input.id);

test("context_usage считает последний измеренный ответ и окно модели", async () => {
	const created = Date.now() - 65_000;
	const host = await start({
		s1: [
			{ type: "user", time: { created } },
			{ type: "assistant", time: { created }, tokens: tokens(6000, 1000, 500, 500) },
			{ type: "user", time: { created } },
			// The answer that is still streaming has no token count yet.
			{ type: "assistant", time: { created } },
		],
	});

	const line = await host.usage("s1");
	expect(line).toContain("session 1m 5s");
	expect(line).toContain("2000 left of 10000 | 80% used");
	expect(line).toContain("write a checkpoint and call compact");
});

test("порог Astra учитывает входной лимит и запись в кеш", async () => {
	const time = { created: Date.now() };
	const host = await start({
		before: [{ type: "assistant", time, tokens: tokens(217_000, 300, 100, 100, 99) }],
		at: [{ type: "assistant", time, tokens: tokens(217_000, 300, 100, 100, 100) }],
	});
	await host.updateModels({ data: [{ ...model, limit: { context: 400_000, input: 272_000 } }] });
	expect(await host.usage("before")).not.toContain("call compact");
	const at = await host.usage("at");
	expect(at).toContain("54400 left of 272000 | 80% used");
	expect(at).toContain("call compact");
	await host.cleanup();
});

test("окно ограничено контекстом, нулевой или отсутствующий лимит не участвует", async () => {
	const host = await start({ s: [{ type: "assistant", time: { created: Date.now() }, tokens: tokens(100, 0, 0, 0) }] });
	for (const limit of [{ input: 2000, context: 1000 }, { input: 1000 }, { input: 0, context: 1000 }, { input: 1000, context: 0 }]) {
		await host.updateModels({ data: [{ ...model, limit }] });
		expect(await host.usage("s")).toContain("900 left of 1000 | 10% used");
	}
	await host.updateModels({ data: [{ ...model, limit: { input: 0, context: 0 } }] });
	expect(await host.usage("s")).toContain("window unknown");
	await host.cleanup();
});

test("без сохранённого контекста числа не угадываются", async () => {
	const host = await start({}, { contextFails: true });
	const line = await host.usage("s1");
	expect(line).toContain("session 0s | tokens unknown | window unknown");
	expect(line).not.toContain("call compact");
});

test("context_usage отчитывается по своей сессии и считает запросы", async () => {
	const created = Date.now();
	const host = await start({ s1: [{ type: "assistant", time: { created }, tokens: tokens(900, 100, 0, 0) }] });
	await host.request("s1");
	await host.request("s1");
	await host.request("s2");

	expect(await host.tool("context_usage", "s1")).toMatch(/9000 left of 10000 \| 10% used \| requests 2 \| auto-compact off$/);
	expect(await host.tool("context_usage", "s2")).toMatch(/tokens unknown \| window unknown \| requests 1 \| auto-compact off$/);
	expect(await host.tool("context_usage", "s3")).toStartWith("Context usage unknown");
});

test("compact запрашивает сжатие посреди хода, убирает старый checkpoint и сбрасывает счётчик", async () => {
	const host = await start();
	await host.request("s1");

	const result = await host.tool("compact", "s1", { summary: "  Цель и состояние  " });
	expect(result).toStartWith("Compaction queued (msg_compactauto_s1_g0_a1, manual).");
	expect(host.calls).toEqual([
		["remove", { sessionID: "s1", key: "checkpoint" }],
		["remove", { sessionID: "s1", key: "compact-auto-stage" }],
		["compact", { sessionID: "s1", id: compactID("s1", 0, 1), delivery: "steer" }],
	]);
	expect(await host.tool("context_usage", "s1")).toContain("requests 0 | compact pending");
});

test("compact без summary не трогает сессию", async () => {
	const host = await start();
	expect(await host.tool("compact", "s1", { summary: "   " })).toBe("Compaction needs a non-empty summary.");
	expect(await host.tool("compact", "s1", {})).toBe("Compaction needs a non-empty summary.");
	expect(host.calls).toEqual([]);
});

test("окно обновляется по model.updated, cleanup снимает регистрации", async () => {
	const host = await start({ s1: [{ type: "assistant", time: { created: Date.now() }, tokens: tokens(1000, 0, 0, 0) }] });
	await host.updateModels({ data: [{ ...model, limit: { context: 20_000 } }] });
	expect(await host.usage("s1")).toContain("19000 left of 20000 | 5% used");

	await host.cleanup();
	expect(host.subscription()?.aborted).toBe(true);
	expect(host.calls).toEqual(["dispose context", "dispose compaction", "dispose tools"]);
});


const measured = (used: number, created = Date.now()): StoredMessage => ({
	type: "assistant",
	time: { created },
	tokens: tokens(used, 0, 0, 0),
});

test("idle auto-compact queues once at threshold, but skips background and unknown usage", async () => {
	const host = await start({
		threshold: [measured(5500)],
		low: [measured(5499)],
	}, { auto: true });
	await host.request("threshold");
	await host.request("low");
	await host.request("unknown");

	await host.idle("threshold");
	await host.idle("threshold");
	await host.idle("low");
	await host.idle("threshold", [{ id: "shell-1" }]);
	await host.idle("unknown");

	const compactions = host.calls.filter((call) => Array.isArray(call) && call[0] === "compact");
	expect(compactions).toEqual([["compact", {
		sessionID: "threshold",
		id: compactID("threshold", 0, 1),
		delivery: "queue",
	}]]);
	expect(await host.tool("context_usage", "threshold")).toContain("compact pending");
	await host.cleanup();
});

test("idle waits only for shell or codemode owned by this session", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	await host.idle("session", [{ kind: "shell", sessionID: "session", shellID: "own-shell", command: "sleep" }]);
	await host.idle("session", [{ kind: "codemode", sessionID: "session", jobID: "own-codemode" }]);
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);

	await host.idle("session", [
		{ kind: "shell", sessionID: "child-session", shellID: "child-shell", command: "sleep" },
		{ kind: "codemode", sessionID: "child-session", jobID: "child-codemode" },
		{ kind: "subagent", sessionID: "session", childSessionID: "child-session", agent: "explore", description: "child" },
	]);
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([[
		"compact",
		{ sessionID: "session", id: compactID("session", 0, 1), delivery: "queue" },
	]]);
	await host.cleanup();
});

test("a pending compaction ID survives plugin reload and prevents duplicate enqueue", async () => {
	const storage = new Map<string, string>();
	const input = { session: [measured(6000)] };
	const first = await start(input, { auto: true, storage });
	await first.request("session");
	await first.idle("session");
	const firstCompactions = first.calls.filter((call) => Array.isArray(call) && call[0] === "compact");
	expect(firstCompactions).toEqual([["compact", {
		sessionID: "session",
		id: compactID("session", 0, 1),
		delivery: "queue",
	}]]);
	await first.cleanup();

	const restarted = await start(input, { auto: true, storage });
	await restarted.request("session");
	await restarted.idle("session");
	expect(restarted.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);
	expect(await restarted.tool("context_usage", "session")).toContain("compact pending");
	await restarted.cleanup();
});

test("completed external compaction with missed start re-arms the stage reminder", async () => {
	const host = await start({ s: [measured(5500)] }, { auto: true });
	const prefix = await host.request("s");
	expect(host.reminders()).toHaveLength(1);
	const created = Date.now();
	host.setStored("s", [{ type: "compaction", status: "completed", reason: "auto", time: { created } }, measured(5600, created + 1)]);
	await host.emit({ id: "end", created, type: "session.compaction.ended", data: { sessionID: "s", reason: "auto", text: "done" } });
	expect(await host.request("s")).toBe(prefix);
	expect(host.reminders()).toHaveLength(2);
	await host.request("s");
	expect(host.reminders()).toHaveLength(2);
	await host.cleanup();
});

test("an unmatched compaction end cannot clear a pending request or reset its generation", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	await host.idle("session");
	const id = compactID("session", 0, 1);
	await host.emit({
		id: "evt-orphan-end",
		created: Date.now(),
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: "unmatched" },
	});
	const state = JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}");
	expect(state.generation).toBe(0);
	expect(state.pendingID).toBe(id);
	expect(state.status).toBe("disabled");
	expect(await host.tool("context_usage", "session")).toContain("compact pending");
	await host.cleanup();
});

test("compaction end must follow and match the active request before establishing a baseline", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	await host.idle("session");
	const id = compactID("session", 0, 1);
	const startedAt = Date.now();
	await host.emit({
		id: "evt-matched-start",
		created: startedAt,
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto", inputID: id },
	});
	await host.emit({
		id: "evt-end-before-start",
		created: startedAt - 1,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: "out of order" },
	});
	await host.emit({
		id: "evt-end-wrong-reason",
		created: startedAt + 1,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "manual", text: "different request" },
	});

	let state = JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}");
	expect(state.generation).toBe(0);
	expect(state.pendingID).toBe(id);
	expect(state.activeEventID).toBe("evt-matched-start");

	const endedAt = startedAt + 2;
	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: endedAt } },
		measured(20_000, endedAt + 1),
	]);
	await host.emit({
		id: "evt-matched-end",
		created: endedAt,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: "completed" },
	});
	state = JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}");
	expect(state.generation).toBe(1);
	expect(state.baselinePending).toBe(true);
	await host.request("session");
	state = JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}");
	expect(state.baseline).toBe(20_000);
	expect(state.baselinePending).toBe(false);
	await host.cleanup();
});

test("completed compaction establishes a new measured baseline before idle threshold", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	await host.idle("session");
	const id = compactID("session", 0, 1);
	const startedAt = Date.now();
	await host.emit({
		id: "evt-start",
		created: startedAt,
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto", inputID: id },
	});
	await host.emit({
		id: "evt-end",
		created: startedAt + 1,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: "summary" },
	});

	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: startedAt + 1 } },
		measured(3500, startedAt + 2),
	]);
	await host.request("session");
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(1);

	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: startedAt + 1 } },
		measured(6500, startedAt + 3),
	]);
	await host.request("session");
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([
		["compact", { sessionID: "session", id, delivery: "queue" }],
		["compact", { sessionID: "session", id: compactID("session", 1, 1), delivery: "queue" }],
	]);
	await host.cleanup();
});

test("HTTP 409 is not acceptance; retry waits for 5% usage growth", async () => {
	const host = await start({ session: [measured(6000)] }, {
		auto: true,
		compactErrors: [{ status: 409 }],
	});
	await host.request("session");
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(1);
	expect(await host.tool("context_usage", "session")).toContain("auto-compact cooldown");
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(1);

	host.setStored("session", [measured(6499)]);
	await host.request("session");
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(1);
	host.setStored("session", [measured(6500)]);
	await host.request("session");
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(2);
	await host.cleanup();
});

test("three failed attempts disable auto but leave manual compact available", async () => {
	const host = await start({ session: [measured(5500)] }, {
		auto: true,
		compactErrors: [new Error("offline"), new Error("offline"), new Error("offline")],
	});
	await host.request("session");
	await host.idle("session");
	for (const used of [6000, 6500]) {
		host.setStored("session", [measured(used)]);
		await host.request("session");
		await host.idle("session");
	}
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(3);
	expect(await host.tool("context_usage", "session")).toContain("auto-compact disabled");
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(3);

	const result = await host.tool("compact", "session", { summary: "Manual checkpoint" });
	expect(result).toStartWith("Compaction queued");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(4);
	expect(await host.compaction("session", compactID("session", 0, 4))).toEqual({ summary: "Manual checkpoint" });
	await host.cleanup();
});

test("manual and idle compaction serialize in either invocation order", async () => {
	for (const manualFirst of [true, false]) {
		const host = await start({ session: [measured(6000)] }, { auto: true });
		await host.request("session");
		const id = compactID("session", 0, 1);
		if (manualFirst) {
			const manual = host.tool("compact", "session", { summary: "Manual text" });
			const idle = host.idle("session");
			expect(await manual).toStartWith("Compaction queued");
			await idle;
		} else {
			const idle = host.idle("session");
			const manual = host.tool("compact", "session", { summary: "Manual text" });
			expect(await manual).toStartWith("Your summary replaced the one of the pending automatic compaction");
			await idle;
		}
		// The second request names the same ID, which OpenCode joins to the first.
		expect(new Set(compactIDs(host))).toEqual(new Set([id]));
		expect(await host.compaction("session", id)).toEqual({ summary: "Manual text" });
		await host.cleanup();
	}
});

test("manual and deferred stage compact serialize in either invocation order", async () => {
	for (const stageFirst of [true, false]) {
		const host = await start({ session: [measured(100_000)] }, { auto: true });
		await host.updateModels({ data: [{ ...model, limit: { context: 200_000 } }] });
		await host.request("session");
		host.setStored("session", [measured(130_000)]);
		await host.request("session");
		if (stageFirst) {
			await host.tool("compact_stage", "session", { summary: "Stage checkpoint" });
			expect(await host.tool("compact", "session", { summary: "Manual takes priority" })).toContain("manual");
		} else {
			expect(await host.tool("compact", "session", { summary: "Manual first" })).toContain("manual");
			expect(await host.tool("compact_stage", "session", { summary: "Stage waits" })).toContain("already pending or running");
		}
		await host.idle("session");
		expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(1);
		expect(host.calls).not.toContainEqual(["put", {
			sessionID: "session",
			key: "compact-auto-stage",
			value: "Stage transition checkpoint: Stage checkpoint",
		}]);
		await host.cleanup();
	}
});

test("manual compact cannot overlap native compaction and is available after it ends", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	await host.emit({
		id: "evt-native-start",
		created: Date.now(),
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto", inputID: "native-compaction" },
	});
	expect(await host.tool("compact", "session", { summary: "Wait for native" })).toContain("pending or running");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);
	await host.emit({
		id: "evt-native-end",
		created: Date.now() + 1,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: "native summary" },
	});
	expect(await host.tool("compact", "session", { summary: "Manual after native" })).toContain("manual");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(1);
	await host.cleanup();
});

test("manual, idle and stage share a guard with native compaction in either order", async () => {
	for (const nativeFirst of [true, false]) {
		const host = await start({ session: [measured(6000)] }, { auto: true });
		await host.request("session");
		let nativeStart = Date.now();
		if (!nativeFirst) await host.idle("session");
		const ownID = compactID("session", 0, 1);
		await host.emit({
			id: `evt-native-start-${nativeFirst}`,
			created: nativeStart,
			type: "session.compaction.started",
			data: { sessionID: "session", reason: "auto", inputID: nativeFirst ? "native-request" : "native-request-after-queue" },
		});
		await host.idle("session");
		expect(await host.tool("compact_stage", "session", { summary: "Stage while native compaction runs" })).toContain("already pending or running");
		const duringNative = await host.tool("compact", "session", { summary: "Manual while native compaction runs" });
		expect(duringNative).toContain("pending or running");
		expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(nativeFirst ? 0 : 1);

		const endedAt = Date.now() + 1000;
		host.setStored("session", [{ type: "compaction", status: "completed", time: { created: endedAt } }]);
		await host.emit({
			id: `evt-native-end-${nativeFirst}`,
			created: endedAt,
			type: "session.compaction.ended",
			data: { sessionID: "session", reason: "auto", text: "native completion" },
		});
		const afterNative = await host.tool("compact", "session", { summary: "Manual after native compaction" });
		if (nativeFirst) {
			expect(afterNative).toStartWith("Compaction queued");
			expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(1);
		} else {
			expect(afterNative).toContain(`pending automatic compaction (${ownID})`);
			expect(compactIDs(host)).toEqual([ownID, ownID]);
		}
		await host.cleanup();
	}
});

test("short research over large initial context does not stage-compact", async () => {
	const host = await start({ session: [measured(150_000)] }, { auto: true });
	await host.updateModels({ data: [{ ...model, limit: { context: 200_000 } }] });
	await host.request("session");
	const result = await host.tool("compact_stage", "session", { summary: "Short research; implementation next." });
	expect(result).toContain("growth 0");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);
	await host.cleanup();
});

test("large context without an explicit stage transition does not stage-compact", async () => {
	const host = await start({ session: [measured(100_000)] }, { auto: true });
	await host.updateModels({ data: [{ ...model, limit: { context: 200_000 } }] });
	await host.request("session");
	host.setStored("session", [measured(105_000)]);
	await host.request("session");
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);
	await host.cleanup();
});

test("a completed external compaction discards a deferred stage signal", async () => {
	const host = await start({ session: [measured(100_000)] }, { auto: true });
	await host.updateModels({ data: [{ ...model, limit: { context: 200_000 } }] });
	await host.request("session");
	host.setStored("session", [measured(130_000)]);
	await host.request("session");
	expect(await host.tool("compact_stage", "session", { summary: "Research complete; implementation next." })).toContain("deferred until the session is idle");

	const startedAt = Date.now();
	await host.emit({
		id: "evt-external-stage-start",
		created: startedAt,
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto", inputID: "external-compaction" },
	});
	await host.emit({
		id: "evt-external-stage-end",
		created: startedAt + 1,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: "external summary" },
	});
	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: startedAt + 1 } },
		measured(20_000, startedAt + 2),
	]);
	await host.idle("session");
	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: startedAt + 1 } },
		measured(60_000, startedAt + 3),
	]);
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);
	await host.cleanup();
});

test("long research defers stage compaction until idle, then carries one checkpoint forward", async () => {
	const fleetReceiver = new IsolatedFleetReceiverSimulator();
	fleetReceiver.receive({ kind: "fleet.task.assignment", taskID: "fleet-task-test", sessionID: "session", prompt: "Begin implementation." });
	const host = await start({ session: [measured(100_000)] }, { auto: true, fleetReceiver });
	await host.updateModels({ data: [{ ...model, limit: { context: 200_000 } }] });
	await host.request("session");
	host.setStored("session", [measured(130_000)]);
	await host.request("session");

	const summary = "Research findings; implementation next.";
	const stageResult = await host.tool("compact_stage", "session", { summary });
	expect(stageResult).toContain("deferred until the session is idle");
	expect(stageResult).toContain("measured 130000/200000 tokens (minimum 60000 tokens used), growth 30000; minimum growth 30000 tokens");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([["compact", {
		sessionID: "session",
		id: compactID("session", 0, 1),
		delivery: "queue",
	}]]);
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "put")).toEqual([]);
	expect(await host.compaction("session", compactID("session", 0, 1))).toEqual({ summary });

	const duplicate = await host.tool("compact_stage", "session", { summary: "duplicate" });
	expect(duplicate).toContain("already pending");
	await host.emit({
		id: "evt-stage-start",
		created: Date.now(),
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto", inputID: compactID("session", 0, 1) },
	});
	await host.emit({
		id: "evt-stage-end",
		created: Date.now() + 1,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: summary },
	});
	expect(host.calls).toContainEqual(["synthetic", {
		sessionID: "session",
		id: stageContinuationID("session", 1),
		text: "Continue the same task from the completed stage checkpoint. Do not wait for another user prompt.",
		description: "Resume after stage compaction",
		delivery: "steer",
	}]);
	expect(fleetReceiver.assignments).toEqual([{
		taskID: "fleet-task-test",
		sessionID: "session",
		prompt: "Begin implementation.",
	}]);
	expect(fleetReceiver.received).toContainEqual({
		kind: "opencode.session.synthetic",
		payload: {
			sessionID: "session",
			id: stageContinuationID("session", 1),
			text: "Continue the same task from the completed stage checkpoint. Do not wait for another user prompt.",
			description: "Resume after stage compaction",
			delivery: "steer",
		},
	});
	expect(JSON.stringify(fleetReceiver.received.at(-1))).not.toContain(summary);
	expect(fleetReceiver.assignments.map((event) => event.taskID)).toEqual(["fleet-task-test"]);

	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: Date.now() } },
		measured(2000, Date.now() + 2),
	]);
	await host.cleanup();
});

test("Cursor keeps the stage checkpoint in the instructions until manual compact, and system stays unchanged", async () => {
	const host = await start({ session: [measured(100_000)] }, { auto: true });
	await host.updateModels({ data: [{ ...model, providerID: "cursor", limit: { context: 200_000 } }] });
	await host.request("session", [], "cursor");
	host.setStored("session", [measured(130_000)]);
	await host.request("session", [], "cursor");
	await host.tool("compact_stage", "session", { summary: "Research findings; implementation next." });
	await host.idle("session");
	expect(host.calls).toContainEqual(["put", {
		sessionID: "session",
		key: "compact-auto-stage",
		value: "Stage transition checkpoint: Research findings; implementation next.",
	}]);
	expect(await host.compaction("session", compactID("session", 0, 1), "cursor")).toBeUndefined();
	const startedAt = Date.now();
	await host.emit({
		id: "evt-stable-start",
		created: startedAt,
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto", inputID: compactID("session", 0, 1) },
	});
	await host.emit({
		id: "evt-stable-end",
		created: startedAt + 1,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: "summary" },
	});
	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: startedAt + 1 } },
		measured(2000, startedAt + 2),
	]);
	const stageRemoval = ["remove", { sessionID: "session", key: "compact-auto-stage" }];
	const first = await host.request("session", [], "cursor");
	expect(await host.request("session", [], "cursor")).toBe(first);
	expect(first).toBe("");
	expect(host.calls).not.toContainEqual(stageRemoval);

	expect(await host.tool("compact", "session", { summary: "Newer checkpoint" })).toStartWith("Compaction queued");
	expect(host.calls).toContainEqual(stageRemoval);
	await host.cleanup();
});

test("external compaction clears a deferred stage signal", async () => {
	const host = await start({ session: [measured(100_000)] }, { auto: true });
	await host.updateModels({ data: [{ ...model, limit: { context: 200_000 } }] });
	await host.request("session");
	host.setStored("session", [measured(130_000)]);
	await host.request("session");
	expect(await host.tool("compact_stage", "session", { summary: "Research done; implementation next." })).toContain("deferred until the session is idle");

	await host.emit({
		id: "evt-external-start",
		created: Date.now(),
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto", inputID: "external-compaction" },
	});
	await host.emit({
		id: "evt-external-end",
		created: Date.now() + 1,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: "external summary" },
	});
	const completedAt = Date.now();
	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: completedAt } },
		measured(20_000, completedAt + 1),
	]);
	await host.idle("session");
	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: completedAt } },
		measured(60_000, completedAt + 2),
	]);
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);
	await host.cleanup();
});

test("failed synthetic continuation disables auto but leaves manual compact available", async () => {
	const host = await start({ session: [measured(100_000)] }, {
		auto: true,
		syntheticErrors: [new Error("reminder offline"), new Error("continuation offline")],
	});
	await host.updateModels({ data: [{ ...model, limit: { context: 200_000 } }] });
	await host.request("session");
	host.setStored("session", [measured(130_000)]);
	await host.request("session");
	await host.tool("compact_stage", "session", { summary: "Stage checkpoint" });
	await host.idle("session");
	await host.emit({
		id: "evt-resume-start",
		created: Date.now(),
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto", inputID: compactID("session", 0, 1) },
	});
	await host.emit({
		id: "evt-resume-end",
		created: Date.now() + 1,
		type: "session.compaction.ended",
		data: { sessionID: "session", reason: "auto", text: "summary" },
	});
	expect(await host.tool("context_usage", "session")).toContain("automatic compaction is disabled");
	expect(await host.tool("compact", "session", { summary: "Manual recovery" })).toStartWith("Compaction queued");
	await host.cleanup();
});

test("event loss disables auto-compact without disabling the manual tool", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	await host.emit({
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto", inputID: compactID("session", 0, 1) },
	});
	expect(await host.tool("context_usage", "session")).toContain("auto-compact disabled");
	await host.idle("session");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(0);
	expect(await host.tool("compact", "session", { summary: "Still available" })).toStartWith("Compaction queued");
	await host.cleanup();
});

test("event loss turns automatic compaction off until the next start, not for good", async () => {
	const storage = new Map([["compact-auto:v1:events-unavailable", "left by 1.0.5"]]);
	const options = { auto: true, storage };
	const first = await start({ session: [measured(6000)] }, options);
	await first.request("session");
	expect(await first.tool("context_usage", "session")).not.toContain("disabled");
	await first.failEvents();
	await first.request("session");
	await first.idle("session");
	expect(await first.tool("context_usage", "session")).toContain("auto-compact disabled");
	expect(await first.tool("compact_stage", "session", { summary: "s" })).toContain("disabled");
	expect(compactIDs(first)).toEqual([]);
	await first.cleanup();

	const next = await start({ session: [measured(6000)] }, options);
	await next.request("session");
	await next.idle("session");
	expect(compactIDs(next)).toEqual([compactID("session", 0, 1)]);
	await next.cleanup();
});

test("events are read again after the stream breaks", async () => {
	const host = await start({ session: [measured(6000)] });
	await host.request("session");
	await host.failEvents();
	await host.updateModels({ data: [{ ...model, limit: { context: 20_000 } }] });
	expect(await host.usage("session")).toContain("14000 left of 20000");
	await host.cleanup();
});

test("a deleted session leaves no stored state", async () => {
	const host = await start({ session: [measured(6000)] });
	await host.tool("compact", "session", { summary: "Kept" });
	const id = compactID("session", 0, 1);
	expect(host.storage.size).toBe(1);
	expect(suppliedSummaries().requests.has(id)).toBe(true);
	await host.emit({ id: "gone", type: "session.deleted", data: { sessionID: "session" } });
	expect(host.storage.size).toBe(0);
	expect(suppliedSummaries().requests.has(id)).toBe(false);
	await host.cleanup();
});

test("a session that comes back from another folder does not reuse a finished request ID", async () => {
	const storage = new Map<string, string>();
	const home = await start({}, { storage });
	const away = await start({}, { storage });
	const compactOnce = async (host: typeof home, at: number) => {
		await host.tool("compact", "session", { summary: `summary ${at}` });
		const id = compactIDs(host).at(-1);
		await host.emit({ id: `start-${at}`, type: "session.compaction.started", created: at, data: { sessionID: "session", reason: "manual", inputID: id } });
		await host.emit({ id: `end-${at}`, type: "session.compaction.ended", created: at + 1, data: { sessionID: "session", reason: "manual" } });
	};
	const moved = async () => {
		for (const host of [home, away]) await host.emit({ id: "moved", type: "session.moved", data: { sessionID: "session" } });
	};
	await compactOnce(home, 10);
	await moved();
	await compactOnce(away, 20);
	await moved();
	await compactOnce(home, 30);
	expect(new Set([...compactIDs(home), ...compactIDs(away)]).size).toBe(3);
	await home.cleanup();
	await away.cleanup();
});

test("a sidecar that stops working never fails a turn that has finished", async () => {
	const directory = mkdtempSync(join(tmpdir(), "opencode-compact-plugin-"));
	const executable = join(directory, "sidecar");
	const previous = process.env.OPENCODE_COMPACT_SIDECAR;
	// It answers the startup check and nothing else.
	writeFileSync(executable, "#!/bin/sh\nread line && printf 'v1\\tok\\tready\\n'\nread line\nexit 3\n", { mode: 0o755 });
	process.env.OPENCODE_COMPACT_SIDECAR = executable;
	try {
		const host = await start({ session: [measured(6000)] }, { auto: true });
		await host.request("session");
		await host.idle("session");
		expect(compactIDs(host)).toEqual([]);
		await host.cleanup();
	} finally {
		if (previous === undefined) delete process.env.OPENCODE_COMPACT_SIDECAR;
		else process.env.OPENCODE_COMPACT_SIDECAR = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});

test("manual checkpoint adopts a pending auto compaction after event loss and the next manual can follow completion", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	await host.idle("session");
	await host.failEvents();

	const firstManual = await host.tool("compact", "session", { summary: "Manual checkpoint one" });
	expect(firstManual).toContain("replaced the one of the pending automatic compaction");
	expect(compactIDs(host)).toEqual([compactID("session", 0, 1), compactID("session", 0, 1)]);
	const firstState = JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}");
	const completedAt = Math.max(Date.now(), firstState.pendingAt + 1);
	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: completedAt } },
		measured(1000, completedAt + 1),
	]);
	const secondManual = await host.tool("compact", "session", { summary: "Manual checkpoint two" });
	expect(secondManual).toStartWith("Compaction queued (msg_compactauto_session_g1_a1, manual)");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([
		["compact", { sessionID: "session", id: compactID("session", 0, 1), delivery: "queue" }],
		["compact", { sessionID: "session", id: compactID("session", 0, 1), delivery: "steer" }],
		["compact", { sessionID: "session", id: compactID("session", 1, 1), delivery: "steer" }],
	]);
	await host.cleanup();
});

test("manual fallback can recover an activeEventID after its compaction completes without events", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	const firstManual = await host.tool("compact", "session", { summary: "First manual" });
	expect(firstManual).toStartWith("Compaction queued");
	const id = compactID("session", 0, 1);
	const startedAt = Date.now();
	await host.emit({
		id: "evt-manual-start",
		created: startedAt,
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "manual", inputID: id },
	});
	await host.failEvents();
	host.setStored("session", [{ type: "compaction", status: "running", time: { created: startedAt + 1 } }]);
	expect(await host.tool("compact", "session", { summary: "Too early" })).toContain("still pending or running");
	const completedAt = startedAt + 2;
	host.setStored("session", [{ type: "compaction", status: "completed", time: { created: completedAt } }]);
	expect(await host.tool("compact", "session", { summary: "Second manual" })).toStartWith("Compaction queued (msg_compactauto_session_g1_a1, manual)");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(2);
	await host.cleanup();
});

test("manual recovers native compaction completion from history after event loss with auto off or on", async () => {
	for (const auto of [false, true]) {
		const host = await start({ session: [measured(6000)] }, { auto });
		await host.request("session");
		const startedAt = Date.now();
		await host.emit({
			id: `evt-native-manual-recovery-start-${auto}`,
			created: startedAt,
			type: "session.compaction.started",
			data: { sessionID: "session", reason: "manual" },
		});
		await host.failEvents();

		host.setStored("session", [{
			type: "compaction",
			status: "running",
			reason: "manual",
			time: { created: startedAt + 1 },
		}]);
		expect(await host.tool("compact", "session", { summary: "Still running" })).toContain("still pending or running");
		expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);
		expect(JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}").activeEventID).toBe(`evt-native-manual-recovery-start-${auto}`);

		const completedAt = startedAt + 2;
		host.setStored("session", [{
			type: "compaction",
			status: "completed",
			reason: "manual",
			time: { created: completedAt },
		}]);
		expect(await host.tool("compact", "session", { summary: "Manual after native completion" })).toStartWith("Compaction queued");
		expect(JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}").activeEventID).toBeUndefined();
		expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(1);
		await host.cleanup();
	}
});

test("manual native recovery does not clear a conflicting compaction history entry", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: false });
	await host.request("session");
	const startedAt = Date.now();
	await host.emit({
		id: "evt-native-conflict-start",
		created: startedAt,
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "manual" },
	});
	await host.failEvents();
	host.setStored("session", [{
		type: "compaction",
		status: "completed",
		reason: "auto",
		time: { created: startedAt + 1 },
	}]);
	expect(await host.tool("compact", "session", { summary: "Do not overlap another operation" })).toContain("still pending or running");
	expect(JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}").activeEventID).toBe("evt-native-conflict-start");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([]);
	await host.cleanup();
});

test("two consecutive manual compactions work after event-stream loss", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	await host.failEvents();
	expect(await host.tool("compact", "session", { summary: "Manual after loss one" })).toStartWith("Compaction queued (msg_compactauto_session_g0_a1, manual)");
	const firstState = JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}");
	const completedAt = Math.max(Date.now(), firstState.pendingAt + 1);
	host.setStored("session", [{ type: "compaction", status: "completed", time: { created: completedAt } }]);
	expect(await host.tool("compact", "session", { summary: "Manual after loss two" })).toStartWith("Compaction queued (msg_compactauto_session_g1_a1, manual)");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(2);
	await host.cleanup();
});

test("manual compact proceeds when state storage fails and can be repeated after completion", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true, storageSetFails: true });
	await host.request("session");
	expect(await host.tool("compact", "session", { summary: "Storage fallback one" })).toStartWith("Compaction queued");
	const state = host.storage.get("compact-auto:v1:session");
	expect(state).toBeUndefined();
	const completedAt = Date.now() + 2;
	host.setStored("session", [
		{ type: "compaction", status: "completed", time: { created: completedAt } },
		measured(1000, completedAt + 1),
	]);
	expect(await host.tool("compact", "session", { summary: "Storage fallback two" })).toStartWith("Compaction queued (msg_compactauto_session_g1_a1, manual)");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(2);
	await host.cleanup();
});

test("manual compaction can run twice after event loss while automatic compaction is off", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: false });
	const first = await host.tool("compact", "session", { summary: "Manual after lost events one" });
	expect(first).toStartWith("Compaction queued (msg_compactauto_session_g0_a1, manual)");
	const completedAt = Date.now() + 1;
	host.setStored("session", [{ type: "compaction", status: "completed", time: { created: completedAt } }]);
	await host.failEvents();
	const second = await host.tool("compact", "session", { summary: "Manual after lost events two" });
	expect(second).toStartWith("Compaction queued (msg_compactauto_session_g1_a1, manual)");
	expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toEqual([
		["compact", { sessionID: "session", id: compactID("session", 0, 1), delivery: "steer" }],
		["compact", { sessionID: "session", id: compactID("session", 1, 1), delivery: "steer" }],
	]);
	await host.cleanup();
});

test("failed compaction without inputID clears only an unambiguous active native request", async () => {
	const host = await start({ session: [measured(6000)] }, { auto: true });
	await host.request("session");
	const startedAt = Date.now();
	await host.emit({
		id: "evt-native-no-input-start",
		created: startedAt,
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "manual" },
	});
	let state = JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}");
	expect(state.activeEventID).toBe("evt-native-no-input-start");
	await host.emit({
		id: "evt-native-no-input-failed",
		created: startedAt + 1,
		type: "session.compaction.failed",
		data: { sessionID: "session", reason: "manual", error: { name: "Error", message: "native failed" } },
	});
	state = JSON.parse(host.storage.get("compact-auto:v1:session") ?? "{}");
	expect(state.activeEventID).toBeUndefined();
	expect(state.activeID).toBeUndefined();
	expect(await host.tool("compact", "session", { summary: "Manual after native failure" })).toStartWith("Compaction queued");
	await host.cleanup();

	const pending = await start({ session: [measured(6000)] }, { auto: true });
	await pending.request("session");
	await pending.idle("session");
	const pendingID = compactID("session", 0, 1);
	await pending.emit({
		id: "evt-native-overlap-no-input-start",
		created: startedAt,
		type: "session.compaction.started",
		data: { sessionID: "session", reason: "auto" },
	});
	await pending.emit({
		id: "evt-native-overlap-no-input-failed",
		created: startedAt + 1,
		type: "session.compaction.failed",
		data: { sessionID: "session", reason: "auto", error: { name: "Error", message: "native failed" } },
	});
	state = JSON.parse(pending.storage.get("compact-auto:v1:session") ?? "{}");
	expect(state.activeEventID).toBe("evt-native-overlap-no-input-start");
	expect(state.pendingID).toBe(pendingID);
	expect(await pending.tool("compact", "session", { summary: "Do not overlap native failure" })).toContain("different compaction is already pending or running");
	expect(pending.calls.filter((call) => Array.isArray(call) && call[0] === "compact")).toHaveLength(1);
	await pending.cleanup();
});

test("auto is off by default, enabled only by explicit option, and cleanup disposes hooks", async () => {
	const defaultDisabled = await start({}, { omitAutoOption: true });
	expect(defaultDisabled.hooks.has("experimental.idle")).toBe(false);
	expect(defaultDisabled.toolNames()).not.toContain("compact_stage");
	expect(defaultDisabled.toolNames()).toContain("compact");
	await defaultDisabled.cleanup();

	const disabled = await start();
	expect(disabled.hooks.has("experimental.idle")).toBe(false);
	expect(disabled.toolNames()).not.toContain("compact_stage");
	await disabled.cleanup();

	const enabled = await start({}, { auto: true });
	expect(enabled.hooks.has("experimental.idle")).toBe(true);
	expect(enabled.hooks.has("experimental.step")).toBe(false);
	expect(enabled.toolOptions("context_usage")).toEqual({ codemode: true });
	expect(enabled.toolOptions("compact")).toEqual({ codemode: false });
	expect(enabled.toolOptions("compact_stage")).toEqual({ codemode: false });
	expect(await enabled.tool("compact_stage", "session", { summary: "" })).toBe("Stage compaction needs a non-empty summary.");
	await enabled.cleanup();
	expect(enabled.calls).toContain("dispose experimental.idle");
	expect(enabled.subscription()?.aborted).toBe(true);
});

test("the reminder survives a reload without duplicating or starting compaction mid-turn", async () => {
	const storage = new Map<string, string>();
	const options = { auto: true, storage };
	const first = await start({ s: [measured(5500)] }, options);
	await first.request("s");
	expect(first.reminders()).toHaveLength(1);
	expect(first.calls.some(call => Array.isArray(call) && call[0] === "compact")).toBe(false);
	await first.cleanup();
	const next = await start({ s: [measured(5800)] }, options);
	await next.request("s");
	expect(next.reminders()).toHaveLength(0);
	await next.cleanup();
});

test("stable system prefix and one stage nudge after the 55% threshold", async () => {
	const host = await start({ s: [measured(5499)] }, { auto: true });
	try {
		const firstPrefix = await host.request("s");
		expect(firstPrefix).toBe("");
		expect(host.messages()).toEqual([]);

		// A measured jump past 60% still receives the first nudge; there is no lossy upper cap.
		host.setStored("s", [measured(6200)]);
		expect(await host.request("s")).toBe(firstPrefix);
		expect(host.reminders()).toEqual([["synthetic", {
			sessionID: "s",
			id: "msg_compactauto_s_g0_a0_nudge",
			text: expect.stringContaining("55%"),
			description: "Context usage reminder",
			delivery: "steer",
		}]]);

		expect(await host.request("s")).toBe(firstPrefix);
		expect(host.messages()).toEqual([]);
		expect(host.reminders()).toHaveLength(1);
		expect(await host.tool("context_usage", "s")).toContain("3800 left");
	} finally {
		await host.cleanup();
	}
});

test("с auto системный префикс пуст, а указания о том, когда сжимать, живут в описаниях инструментов", async () => {
	const host = await start({ s: [measured(9000)] }, { auto: true });
	try {
		// The compaction request carries the same system as an ordinary turn, so it reads the history from cache.
		expect(await host.request("s")).toBe("");
		host.setStored("s", [measured(12_000)]);
		expect(await host.request("s")).toBe("");
		expect(host.toolDescription("compact")).toContain("after every completed milestone");
		expect(host.toolDescription("compact_stage")).toContain("otherwise prefer compact");
	} finally {
		await host.cleanup();
	}
});

test("без auto плагин ничего не добавляет в системный префикс", async () => {
	const host = await start({ s: [measured(9000)] });
	expect(await host.request("s")).toBe("");
	await host.cleanup();
});

const manualEvents = (host: Awaited<ReturnType<typeof start>>, id: string, at: number) => ({
	start: () => host.emit({ id: `${id}-start`, created: at, type: "session.compaction.started", data: { sessionID: "session", reason: "manual", inputID: id } }),
	end: () => host.emit({ id: `${id}-end`, created: at + 1, type: "session.compaction.ended", data: { sessionID: "session", reason: "manual", text: "summary" } }),
});

const checkpointCalls = (host: Awaited<ReturnType<typeof start>>) =>
	(host.calls as [string, { key?: string }][]).filter(([, input]) => input?.key === "checkpoint").map(([name]) => name);

test("the agent's summary becomes the compaction only for the plugin's own manual request", async () => {
	const host = await start({ session: [measured(3000)] });
	const id = compactID("session", 0, 1);
	await host.request("session");
	expect(await host.compaction("session", "msg_native")).toBeUndefined();

	await host.tool("compact", "session", { summary: "Goal, findings, next step" });
	// A native compaction runs under its own ID.
	expect(await host.compaction("session", "msg_native")).toBeUndefined();
	expect(await host.compaction("other", id)).toBeUndefined();

	const own = manualEvents(host, id, Date.now());
	await own.start();
	expect(await host.compaction("session", id)).toEqual({ summary: "Goal, findings, next step" });
	await own.end();
	expect(await host.compaction("session", id)).toBeUndefined();
	expect(checkpointCalls(host)).not.toContain("put");
	await host.cleanup();
});

test("a newer compact call replaces the pending summary under the same request", async () => {
	const host = await start({ session: [measured(3000)] }, { compactErrors: [] });
	const id = compactID("session", 0, 1);
	await host.request("session");
	await host.tool("compact", "session", { summary: "First text" });
	expect(await host.tool("compact", "session", { summary: "Second text" })).toStartWith(`The earlier pending summary was replaced (${id})`);
	expect(await host.tool("compact", "session", { summary: " " })).toBe("Compaction needs a non-empty summary.");
	expect(compactIDs(host)).toEqual([id, id]);
	expect(await host.compaction("session", id)).toEqual({ summary: "Second text" });
	await host.cleanup();
});

test("a replacement that OpenCode refuses clears the pending request", async () => {
	const compactErrors: unknown[] = [];
	const host = await start({ session: [measured(3000)] }, { compactErrors });
	await host.request("session");
	await host.tool("compact", "session", { summary: "First text" });
	compactErrors.push({ status: 409 });
	expect(await host.tool("compact", "session", { summary: "Second text" })).toContain("HTTP 409");
	expect(await host.tool("compact", "session", { summary: "Third text" })).toStartWith(`Compaction queued (${compactID("session", 0, 2)}, manual)`);
	await host.cleanup();
});

test("fresh drops the recent messages, and the newest call decides", async () => {
	const host = await start({ session: [measured(3000)] });
	const id = compactID("session", 0, 1);
	await host.request("session");
	await host.tool("compact", "session", { summary: "Review my work", fresh: true });
	expect(await host.compaction("session", id)).toEqual({ summary: "Review my work", metadata: { keepID: null } });
	await host.tool("compact", "session", { summary: "Keep the tail" });
	expect(await host.compaction("session", id)).toEqual({ summary: "Keep the tail" });
	await host.tool("compact", "session", { summary: "Clean again", fresh: true });
	expect(await host.compaction("session", id)).toEqual({ summary: "Clean again", metadata: { keepID: null } });
	await host.cleanup();
});

test("the agent learns that its compaction was cancelled, without waking a stopped session", async () => {
	for (const source of ["manual", "stage", "idle"]) {
		const host = await start({ session: [measured(1000)] }, { auto: true });
		const id = compactID("session", 0, 1);
		await host.request("session");
		host.setStored("session", [measured(4000)]);
		await host.request("session");
		if (source === "manual") await host.tool("compact", "session", { summary: "Not applied" });
		if (source === "stage") await host.tool("compact_stage", "session", { summary: "Not applied" });
		if (source === "idle") host.setStored("session", [measured(5500)]);
		await host.idle("session");
		const now = Date.now();
		await host.emit({ id: "start", created: now, type: "session.compaction.started", data: { sessionID: "session", reason: "manual", inputID: id } });
		await host.emit({ id: "fail", created: now + 1, type: "session.compaction.failed", data: { sessionID: "session", reason: "manual", inputID: id, error: { type: "aborted", message: "Compaction cancelled" } } });
		await host.tool("context_usage", "session");
		const notices = (host.calls as [string, any][]).filter(([name, input]) => name === "synthetic" && input.description === "Compaction failed");
		expect(notices).toHaveLength(source === "idle" ? 0 : 1);
		if (source === "idle") continue;
		expect(notices[0][1]).toMatchObject({ sessionID: "session", id: `${id}_failed`, delivery: "steer", resume: false });
		expect(notices[0][1].text).toContain("your summary was not applied");
		expect(await host.tool("compact", "session", { summary: "Again" })).toStartWith("Compaction queued");
		await host.cleanup();
	}
});

test("the task goes on after a failed compaction, three times at most", async () => {
	const host = await start({ session: [measured(3000)] });
	await host.request("session");
	const resumed: boolean[] = [];
	for (let attempt = 1; attempt <= 4; attempt++) {
		const id = compactID("session", 0, attempt);
		const at = Date.now();
		await host.tool("compact", "session", { summary: `Text ${attempt}` });
		await host.emit({ id: `start-${attempt}`, created: at, type: "session.compaction.started", data: { sessionID: "session", reason: "manual", inputID: id } });
		await host.emit({ id: `fail-${attempt}`, created: at + 1, type: "session.compaction.failed", data: { sessionID: "session", reason: "manual", inputID: id, error: { type: "compaction.failed", message: "broken" } } });
		await host.tool("context_usage", "session");
		const notice = (host.calls as [string, any][]).find(([name, input]) => name === "synthetic" && input.id === `${id}_failed`);
		resumed.push(notice?.[1].resume);
	}
	expect(resumed).toEqual([true, true, true, false]);
	await host.cleanup();
});

test("background summaries are declined, so OpenCode never holds one in place of the agent's text", async () => {
	const host = await start({ session: [measured(3000)] });
	await host.request("session");
	await expect(host.compaction("session")).rejects.toThrow("declined a background summary");
	await host.tool("compact", "session", { summary: "Agent text" });
	await expect(host.compaction("session")).rejects.toThrow("declined a background summary");
	expect(await host.compaction("session", compactID("session", 0, 1))).toEqual({ summary: "Agent text" });
	await host.cleanup();

	// Without the history the plugin cannot tell a background summary from a real compaction, so it stays out.
	const unreadable = await start({}, { contextFails: true });
	expect(await unreadable.compaction("session")).toBeUndefined();
	await unreadable.cleanup();
});

test("the hook answers even when OpenCode calls it before the start event arrives", async () => {
	const host = await start({ session: [measured(3000)] });
	const id = compactID("session", 0, 1);
	await host.request("session");
	await host.tool("compact", "session", { summary: "Hook first" });
	expect(await host.compaction("session", id)).toEqual({ summary: "Hook first" });
	const own = manualEvents(host, id, Date.now());
	await own.start();
	await own.end();
	expect(await host.tool("context_usage", "session")).not.toContain("compact pending");
	await host.cleanup();
});

test("a manual summary survives a plugin reload before its compaction runs", async () => {
	const storage = new Map<string, string>();
	const first = await start({ session: [measured(3000)] }, { storage });
	await first.request("session");
	await first.tool("compact", "session", { summary: "Kept across reload" });
	await first.cleanup();
	const second = await start({ session: [measured(3000)] }, { storage });
	expect(await second.compaction("session", compactID("session", 0, 1))).toEqual({ summary: "Kept across reload" });
	await second.cleanup();
});

test("idle compaction keeps OpenCode's own summary, a stage one uses the agent's, and both wait for the end of the turn", async () => {
	for (const source of ["idle", "stage"]) {
		const host = await start({ session: [measured(1000)] }, { auto: true });
		const id = compactID("session", 0, 1);
		await host.request("session");
		host.setStored("session", [measured(6000)]);
		await host.request("session");
		if (source === "stage") expect(await host.tool("compact_stage", "session", { summary: "Stage text" })).toContain("accepted");
		await host.idle("session");
		expect(host.calls).toContainEqual(["compact", { sessionID: "session", id, delivery: "queue" }]);
		expect(await host.compaction("session", id)).toEqual(source === "stage" ? { summary: "Stage text" } : undefined);
		await host.cleanup();
	}
});

test("a checkpoint left by an earlier version is dropped after any completed compaction", async () => {
	for (const auto of [false, true]) {
		const host = await start({ session: [measured(3000)] }, { auto });
		await host.request("session");
		const now = Date.now();
		await host.emit({ id: "native-start", created: now, type: "session.compaction.started", data: { sessionID: "session", reason: "auto" } });
		expect(checkpointCalls(host)).toEqual([]);
		await host.emit({ id: "native-end", created: now + 1, type: "session.compaction.ended", data: { sessionID: "session", reason: "auto", text: "summary" } });
		await host.tool("context_usage", "session");
		expect(checkpointCalls(host)).toEqual(["remove"]);
		await host.cleanup();
	}
});

test("a Cursor provider that accepts supplied summaries gets the agent's text as the summary", async () => {
	const { providers, requests } = suppliedSummaries();
	providers.add("cursor");
	try {
		for (const source of ["manual", "stage"]) {
			const host = await start({ session: [measured(1000)] }, { auto: true });
			const id = compactID("session", 0, 1);
			await host.updateModels({ data: [{ ...model, providerID: "cursor", limit: { context: 10_000 } }] });
			await host.request("session", [], "cursor");
			host.setStored("session", [measured(4000)]);
			await host.request("session", [], "cursor");
			if (source === "manual") expect(await host.tool("compact", "session", { summary: "Agent text" })).not.toContain("provider writes");
			else {
				await host.tool("compact_stage", "session", { summary: "Agent text" });
				await host.idle("session");
			}
			// Announced before the compaction runs, so the provider does not ask Cursor even if its hook runs first.
			expect(requests.has(id)).toBe(true);
			const own = manualEvents(host, id, Date.now());
			await own.start();
			expect(await host.compaction("session", id, "cursor")).toEqual({ summary: "Agent text" });
			await own.end();
			await host.tool("context_usage", "session");
			expect(host.calls.filter((call) => Array.isArray(call) && call[0] === "put")).toEqual([]);
			expect(requests.has(id)).toBe(false);
			await host.cleanup();
		}
	} finally {
		providers.delete("cursor");
	}
});

test("a summary is announced again after a plugin reload and withdrawn when the plugin stops", async () => {
	const { requests } = suppliedSummaries();
	const storage = new Map<string, string>();
	const id = compactID("session", 0, 1);
	const first = await start({ session: [measured(3000)] }, { storage });
	await first.request("session");
	await first.tool("compact", "session", { summary: "Kept" });
	expect(requests.has(id)).toBe(true);
	await first.cleanup();
	expect(requests.has(id)).toBe(false);
	const second = await start({ session: [measured(3000)] }, { storage });
	await second.tool("context_usage", "session");
	expect(requests.has(id)).toBe(true);
	await second.cleanup();
	expect(requests.has(id)).toBe(false);
});

test("Cursor writes its own summary, so the checkpoint stays in the instructions until the next compaction", async () => {
	const host = await start({ session: [measured(3000)] });
	const id = compactID("session", 0, 1);
	const now = Date.now();
	await host.request("session", [], "cursor");
	expect(await host.tool("compact", "session", { summary: "Cursor checkpoint" })).toContain("provider writes the summary itself");
	expect(host.calls).toContainEqual(["put", { sessionID: "session", key: "checkpoint", value: "Cursor checkpoint" }]);
	const own = manualEvents(host, id, now);
	await own.start();
	expect(await host.compaction("session", id, "cursor")).toBeUndefined();
	await own.end();
	expect(checkpointCalls(host)).toEqual(["put"]);

	await host.emit({ id: "later-start", created: now + 10, type: "session.compaction.started", data: { sessionID: "session", reason: "auto" } });
	await host.emit({ id: "later-end", created: now + 11, type: "session.compaction.ended", data: { sessionID: "session", reason: "auto", text: "summary" } });
	expect(checkpointCalls(host)).toEqual(["put", "remove"]);
	await host.cleanup();
});

test("the plugin of another open folder leaves the session's compaction alone", async () => {
	const storage = new Map<string, string>();
	const own = await start({}, { auto: true, storage });
	const other = await start({}, { auto: true, storage, directory: "/other" });
	const both = async (event: unknown) => {
		await own.emit(event);
		await other.emit(event);
	};
	await own.request("s1", [], "cursor");
	for (const round of [1, 2]) {
		await own.tool("compact", "s1", { summary: `summary ${round}` });
		const id = compactIDs(own).at(-1);
		await both({ id: `start-${round}`, type: "session.compaction.started", created: round * 10, data: { sessionID: "s1", reason: "manual", inputID: id } });
		await both({ id: `end-${round}`, type: "session.compaction.ended", created: round * 10 + 1, data: { sessionID: "s1", reason: "manual" } });
	}
	// Cursor writes its own summary, so the agent's stays in the instructions: nobody else may remove it.
	expect(other.calls).toEqual([]);
	const stored = storage.get("compact-auto:v1:s1");
	await other.emit({ id: "start-3", type: "session.compaction.started", created: 30, data: { sessionID: "s1", reason: "auto" } });
	expect(storage.get("compact-auto:v1:s1")).toBe(stored);
	await own.cleanup();
	await other.cleanup();
});
