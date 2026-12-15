import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import plugin from "../src/index.js";
import type { ModelList, StoredMessage } from "../src/usage-source.js";

interface ContextEvent {
	sessionID: string;
	model: { providerID: string; id: string };
	system: { type: "text"; text: string }[];
	messages: unknown[];
}

interface FakeTool {
	execute(input: unknown, context: { sessionID: string }): Promise<{ content: string }>;
}

const model = { providerID: "p", id: "m" };

/** A plugin host that records what the plugin asks OpenCode to do. */
async function start(stored: Record<string, StoredMessage[]> = {}, options: { contextFails?: boolean } = {}) {
	let models: ModelList = { data: [{ ...model, limit: { context: 10_000 } }] };
	let hook: ((event: ContextEvent) => Promise<void>) | undefined;
	let modelUpdated: (() => void) | undefined;
	let nextPulled: (() => void) | undefined;
	let subscription: AbortSignal | undefined;
	const tools = new Map<string, FakeTool>();
	const calls: unknown[] = [];
	const ctx = {
		model: { list: async () => models },
		event: {
			subscribe: ({ signal }: { signal: AbortSignal }) => {
				subscription = signal;
				return (async function* () {
					while (true) {
						const update = Promise.withResolvers<void>();
						modelUpdated = update.resolve;
						signal.addEventListener("abort", () => update.resolve(), { once: true });
						// The plugin is back for the next event, so it has handled the previous one.
						nextPulled?.();
						await update.promise;
						if (signal.aborted) return;
						yield { type: "model.updated" };
					}
				})();
			},
		},
		session: {
			hook: async (name: string, callback: (event: ContextEvent) => Promise<void>) => {
				expect(name).toBe("context");
				hook = callback;
				return { dispose: async () => void calls.push("dispose hook") };
			},
			context: async ({ sessionID }: { sessionID: string }) => {
				if (options.contextFails) throw new Error("unavailable");
				return stored[sessionID] ?? [];
			},
			instructions: { entry: { put: async (input: unknown) => void calls.push(["put", input]) } },
			compact: async (input: unknown) => {
				calls.push(["compact", input]);
				return { id: "inbox-1" };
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
	const contextHook = hook;

	return {
		calls,
		/** Runs the context hook for one model request and returns the line it added. */
		async request(sessionID: string) {
			const event: ContextEvent = { sessionID, model, system: [], messages: [] };
			await contextHook(event);
			expect(event.system).toHaveLength(1);
			return event.system[0].text;
		},
		async tool(name: string, sessionID: string, input: unknown = {}) {
			const tool = tools.get(name);
			if (!tool) throw new Error(`tool ${name} is not registered`);
			return (await tool.execute(input, { sessionID })).content;
		},
		/** Emits model.updated and returns once the plugin has handled it. */
		async updateModels(next: ModelList) {
			models = next;
			const handled = Promise.withResolvers<void>();
			nextPulled = handled.resolve;
			modelUpdated?.();
			await handled.promise;
		},
		cleanup,
		subscription: () => subscription,
	};
}

const tokens = (input: number, output: number, reasoning: number, read: number, write = 0) => ({
	input,
	output,
	reasoning,
	cache: { read, write },
});

test("строка запроса считает последний измеренный ответ и окно модели", async () => {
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

	const line = await host.request("s1");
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
	expect(await host.request("before")).not.toContain("call compact");
	expect(await host.request("at")).toContain("54400 left of 272000 | 80% used");
	expect(await host.tool("context_usage", "at")).toContain("call compact");
	await host.cleanup();
});

test("окно ограничено контекстом, нулевой или отсутствующий лимит не участвует", async () => {
	const host = await start({ s: [{ type: "assistant", time: { created: Date.now() }, tokens: tokens(100, 0, 0, 0) }] });
	for (const limit of [{ input: 2000, context: 1000 }, { input: 1000 }, { input: 0, context: 1000 }, { input: 1000, context: 0 }]) {
		await host.updateModels({ data: [{ ...model, limit }] });
		expect(await host.request("s")).toContain("900 left of 1000 | 10% used");
	}
	await host.updateModels({ data: [{ ...model, limit: { input: 0, context: 0 } }] });
	expect(await host.request("s")).toContain("window unknown");
	await host.cleanup();
});

test("без сохранённого контекста числа не угадываются", async () => {
	const host = await start({}, { contextFails: true });
	const line = await host.request("s1");
	expect(line).toContain("session 0s | tokens unknown | window unknown");
	expect(line).not.toContain("compact");
});

test("context_usage отчитывается по своей сессии и считает запросы", async () => {
	const created = Date.now();
	const host = await start({ s1: [{ type: "assistant", time: { created }, tokens: tokens(900, 100, 0, 0) }] });
	await host.request("s1");
	await host.request("s1");
	await host.request("s2");

	expect(await host.tool("context_usage", "s1")).toMatch(/9000 left of 10000 \| 10% used \| requests 2$/);
	expect(await host.tool("context_usage", "s2")).toMatch(/tokens unknown \| window unknown \| requests 1$/);
	expect(await host.tool("context_usage", "s3")).toStartWith("Context usage unknown");
});

test("compact сохраняет checkpoint до запроса сжатия и сбрасывает счётчик", async () => {
	const host = await start();
	await host.request("s1");

	const result = await host.tool("compact", "s1", { summary: "  Цель и состояние  " });
	expect(result).toStartWith("Compaction admitted (inbox-1).");
	expect(host.calls).toEqual([
		["put", { sessionID: "s1", key: "checkpoint", value: "Цель и состояние" }],
		["compact", { sessionID: "s1" }],
	]);
	expect(await host.tool("context_usage", "s1")).toEndWith("requests 0");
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
	expect(await host.request("s1")).toContain("19000 left of 20000 | 5% used");

	await host.cleanup();
	expect(host.subscription()?.aborted).toBe(true);
	expect(host.calls).toEqual(["dispose hook", "dispose tools"]);
});
