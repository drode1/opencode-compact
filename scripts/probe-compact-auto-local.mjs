// Isolated CLI probe for compact-auto. Uses only a local synthetic OpenAI-compatible model.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { appendFile, mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const cli = process.env.OPENCODE_CLI ?? "/Applications/OpenCode Dev.app/Contents/Resources/opencode-cli";
const projectRoot = path.resolve(import.meta.dirname, "..");
const expectedVersion = process.env.OPENCODE_EXPECTED_VERSION ?? "v0.0.0-dev-1582";
const version = spawnSync(cli, ["--version"], { encoding: "utf8" });
assert.equal(version.status, 0, version.stderr);
assert.ok(version.stdout.includes(expectedVersion), `Expected ${expectedVersion}, got ${version.stdout.trim()}`);

const tempBase = process.env.OPENCODE_AUTO_TEST_DIR ?? path.join(process.env.TMPDIR ?? os.tmpdir(), "opencode", "compact-auto");
await mkdir(tempBase, { recursive: true });
const runDir = await mkdtemp(path.join(tempBase, "probe-"));
const home = path.join(runDir, "home");
const project = path.join(runDir, "project");
const xdg = {
	config: path.join(runDir, "xdg-config"),
	data: path.join(runDir, "xdg-data"),
	cache: path.join(runDir, "xdg-cache"),
	state: path.join(runDir, "xdg-state"),
};
await Promise.all([home, project, ...Object.values(xdg)].map((directory) => mkdir(directory, { recursive: true })));

const env = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	HOME: home,
	XDG_CONFIG_HOME: xdg.config,
	XDG_DATA_HOME: xdg.data,
	XDG_CACHE_HOME: xdg.cache,
	XDG_STATE_HOME: xdg.state,
	TMPDIR: runDir,
	LANG: "en_US.UTF-8",
	NO_COLOR: "1",
	OPENCODE_PASSWORD: "compact-auto-local-only",
};

function listen(server) {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve(server.address().port);
		});
	});
}

function closeServer(server) {
	return new Promise((resolve) => server.close(() => resolve()));
}

function processHandle(args, cwd, logPath) {
	const child = spawn(cli, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
	const chunks = [];
	child.stdout.on("data", (chunk) => chunks.push(chunk));
	child.stderr.on("data", (chunk) => chunks.push(chunk));
	const done = new Promise((resolve) => child.once("close", resolve)).then(async () => {
		const output = Buffer.concat(chunks).toString("utf8");
		await writeFile(logPath, output.replace(/^server password .*$/gim, "server password [redacted]"), { mode: 0o600 });
		return output;
	});
	return { child, done };
}

const runInvocations = [];
async function runCli(args, logPath, timeout = 45_000) {
	runInvocations.push(args);
	const running = processHandle(args, project, logPath);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		running.child.kill("SIGTERM");
	}, timeout);
	try {
		const output = await running.done;
		assert.equal(timedOut, false, `OpenCode command timed out after ${timeout}ms`);
		assert.equal(running.child.exitCode, 0, `OpenCode exited with ${running.child.exitCode ?? running.child.signalCode}: ${output}`);
		return output;
	} finally {
		clearTimeout(timer);
		if (running.child.exitCode === null && running.child.signalCode === null) {
			running.child.kill("SIGKILL");
			await running.done;
		}
	}
}

function api(serverURL, method, requestPath, body) {
	const args = ["--server", serverURL, "api", method, requestPath];
	if (body !== undefined) args.push("--data", JSON.stringify(body));
	const result = spawnSync(cli, args, { cwd: project, env, encoding: "utf8", timeout: 15_000 });
	assert.equal(result.status, 0, `${method} ${requestPath}: ${result.stderr}`);
	return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}

async function waitForCompaction(serverURL, sessionID) {
	const requestPath = `/api/session/${encodeURIComponent(sessionID)}/context`;
	const deadline = Date.now() + 30_000;
	let messages = [];
	while (Date.now() < deadline) {
		const response = api(serverURL, "GET", requestPath);
		messages = Array.isArray(response) ? response : response?.data ?? [];
		const compaction = messages.find((message) => message.type === "compaction");
		if (compaction && ["completed", "failed"].includes(compaction.status)) return { messages, compaction };
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	return { messages, compaction: undefined };
}

async function waitForCompactionStart(serverURL, sessionID) {
	const requestPath = "/api/session/" + encodeURIComponent(sessionID) + "/context";
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		const response = api(serverURL, "GET", requestPath);
		const messages = Array.isArray(response) ? response : response?.data ?? [];
		const compaction = messages.find((message) => message.type === "compaction");
		if (compaction) return { messages, compaction };
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	return { messages: [], compaction: undefined };
}

const modelRequests = [];
const toolResults = [];
let nudgeStep = 0;
let searchRequested = false;
let stageMeasurementRequested = false;
let idleThresholdReturned = false;
let queueThresholdReturned = false;
const queueRequestOrder = [];

function messageText(message) {
	const content = message.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((part) => typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "").join("\n");
	return "";
}

let stageInvoked = false;
const stageCheckpointText = "Goal: move from research to implementation. Findings: isolated local harness. Files: plugin source and tests. Decisions: preserve queued compaction. Next: continue implementation.";
const stageFollowUp = "Second stage follow-up: continue the implementation.";
const manualSummaryText = "Goal: finish the manual probe. Findings: agent-written summary. Next: continue after compact.";
const manualRequests = [];
const checkpointRequests = [];
const compactionModelRequests = [];
const toolCall = (id, name, input) => ({ id, type: "function", function: { name, arguments: JSON.stringify(input) } });
const compactCall = (id, input) => toolCall(id, "compact", input);
/** Each scenario is found by its tag, which stays in the prompt or in the summary that replaces it. `steps` are the model's replies. */
const compactScenarios = {
	"[replace-probe]": {
		steps: [
			{ toolCalls: [compactCall("call_replace_1", { summary: "[replace-probe] First text." }), compactCall("call_replace_2", { summary: "[replace-probe] Second text." })] },
		],
	},
	"[failure-probe]": { steps: [{ toolCalls: [compactCall("call_failure", { summary: "[failure-probe] REJECT this compaction." })] }] },
	"[cancel-probe]": { steps: [{ toolCalls: [compactCall("call_cancel", { summary: "[cancel-probe] HOLD this compaction." })] }] },
	"[fresh-probe]": { steps: [{ toolCalls: [compactCall("call_fresh", { summary: "[fresh-probe] HOLD this compaction.", fresh: true })] }] },
	"[tail-probe]": { steps: [{ content: "First part done." }, { toolCalls: [compactCall("call_tail", { summary: "[tail-probe] Agent text." })] }] },
	"[background-probe]": {
		steps: [
			// OpenCode counts its lead from the first measured response, so a session that opens large starts no background summary.
			{ promptTokens: 20_000, toolCalls: [toolCall("call_background_0", "execute", { code: "return 0" })] },
			{ promptTokens: 130_000, toolCalls: [toolCall("call_background_1", "execute", { code: "return 1" })] },
			{ promptTokens: 131_000, delay: 3_000, toolCalls: [toolCall("call_background_2", "execute", { code: "return 2" })] },
			{ promptTokens: 132_000, delay: 1_000, toolCalls: [compactCall("call_background_3", { summary: "[background-probe] Agent text." })] },
		],
	},
};
const scenarioRequests = Object.fromEntries(Object.keys(compactScenarios).map((tag) => [tag, []]));
const usageObservations = [];
const modelServer = createServer(async (request, response) => {
	if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
		response.writeHead(404).end("not found");
		return;
	}
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	modelRequests.push(body);

	const availableTools = body.tools?.map((tool) => tool.function?.name).filter(Boolean) ?? [];
	for (const message of body.messages ?? []) {
		if (message.role === "tool") toolResults.push(String(message.content ?? "").slice(0, 1200));
	}
	const userMessages = body.messages.filter((message) => message.role === "user" && typeof message.content === "string");
	const userText = userMessages.map((message) => message.content).join("\n");
	const lastUserText = userMessages.at(-1)?.content ?? "";
	const allText = body.messages.map(messageText).join("\n");
	const compactionTurn =
		allText.includes("You MUST summarize the conversation above into a structured summary") ||
		allText.includes("You MUST use this format in your response") ||
		allText.includes("required summary template") ||
		allText.includes("exact section headings from the template");
	if (allText.includes(stageCheckpointText)) checkpointRequests.push({ request: modelRequests.length, text: allText });
	if (!compactionTurn) {
		for (const message of userMessages) {
			if (message.content.includes("Queue message A") && !queueRequestOrder.includes("A")) queueRequestOrder.push("A");
			if (message.content.includes("Queue message B") && !queueRequestOrder.includes("B")) queueRequestOrder.push("B");
		}
	}
	const scenarioTag = Object.keys(compactScenarios).find((tag) => allText.includes(tag));
	const scenarioStep = scenarioTag && !compactionTurn ? compactScenarios[scenarioTag].steps[scenarioRequests[scenarioTag].push(body) - 1] : undefined;
	if (scenarioStep?.delay) await new Promise((resolve) => setTimeout(resolve, scenarioStep.delay));
	if (compactionTurn) {
		compactionModelRequests.push(modelRequests.length);
		await new Promise((resolve) => setTimeout(resolve, 1_200));
	}

	let content = "Local simulated model reply.";
	let toolCalls;
	let promptTokens = 65_000;
	if (compactionTurn) {
		content = [
			"## Objective",
			"- Continue from the research stage to implementation.",
			"",
			"## Requirements",
			"- Use the local-only simulator and preserve the stage checkpoint.",
			"",
			"## Decisions",
			"- Use queued compaction and continue from the checkpoint.",
			"",
			"## Work State",
			"Break the objective into smaller goals and report which are completed, which are being worked on, and which are blocked.",
			"",
			"### Completed",
			"- Research stage completed.",
			"",
			"### Active",
			"- Implementation continuation.",
			"",
			"### Blocked",
			"- (none)",
			"",
			"## Next Move",
			"1. Continue implementation.",
			"",
			"## Relevant Files",
			"(none)",
			"",
			"## Important Context",
			"- None.",
		].join("\n");
		promptTokens = 700;
	} else if (scenarioTag) {
		content = scenarioStep ? (scenarioStep.content ?? "") : "Scenario continued.";
		toolCalls = scenarioStep?.toolCalls;
		promptTokens = scenarioStep?.promptTokens ?? 20_000;
	} else if (allText.includes(manualSummaryText)) {
		manualRequests.push({ kind: "continuation", request: modelRequests.length });
		content = "Manual probe continued from the agent's summary.";
		promptTokens = 20_000;
	} else if (userText.includes("Manual compact probe") && availableTools.includes("compact")) {
		manualRequests.push({ kind: "tool", request: modelRequests.length });
		toolCalls = [{
			id: "call_manual_compact",
			type: "function",
			function: { name: "compact", arguments: JSON.stringify({ summary: manualSummaryText }) },
		}];
		content = "";
	} else if (userText.includes("Context reminder probe")) {
		promptTokens = 112_000;
		if (++nudgeStep <= 2) {
			toolCalls = [{
				id: "call_nudge_" + nudgeStep, type: "function",
				function: { name: "execute", arguments: JSON.stringify({ code: "return 1" }) },
			}];
			content = "";
		} else {
			content = "Reminder probe completed.";
			promptTokens = 20_000;
		}
	} else if (allText.includes(stageCheckpointText)) {
		content = "Implementation continued after the explicit research checkpoint.";
		promptTokens = 20_000;
	} else if (userText.includes("Queue-order threshold probe") && !queueThresholdReturned) {
		queueThresholdReturned = true;
		content = "Queue-order threshold response.";
		promptTokens = 120_000;
	} else if (userText.includes("Queue message A") && userText.includes("Queue message B")) {
		content = "Processed queued message A in order. Processed queued message B in order.";
		promptTokens = 10_000;
	} else if ((userText.includes("Queue message A") || userText.includes("Queue message B")) && lastUserText.includes("Queue message A")) {
		content = "Processed queued message A in order.";
		promptTokens = 10_000;
	} else if ((userText.includes("Queue message A") || userText.includes("Queue message B")) && lastUserText.includes("Queue message B")) {
		content = "Processed queued message B in order.";
		promptTokens = 10_000;
	} else if (userText.includes("Idle threshold probe") && !idleThresholdReturned) {
		idleThresholdReturned = true;
		content = "Idle threshold response.";
		promptTokens = 120_000;
	} else if (!searchRequested && availableTools.includes("execute")) {
		searchRequested = true;
		toolCalls = [{
			id: "call_search_stage_local",
			type: "function",
			function: { name: "execute", arguments: JSON.stringify({ code: 'return search("context_usage")' }) },
		}];
		content = "";
	} else if (searchRequested && !stageMeasurementRequested && body.messages.some((message) => message.role === "tool")) {
		stageMeasurementRequested = true;
		promptTokens = 95_000;
		toolCalls = [{
			id: "call_measure_stage_local",
			type: "function",
			function: {
				name: "execute",
				arguments: JSON.stringify({ code: "return await tools.context_usage()" }),
			},
		}];
		content = "";
	} else if (stageMeasurementRequested && !stageInvoked && body.messages.some((message) => message.role === "tool")) {
		assert.ok(availableTools.includes("compact_stage") && availableTools.includes("compact"));
		stageInvoked = true;
		promptTokens = 95_000;
		toolCalls = [{
			id: "call_stage_local_1",
			type: "function",
			function: {
				name: "compact_stage",
				arguments: JSON.stringify({ summary: stageCheckpointText }),
			},
		}];
		content = "";
	} else if (stageInvoked && body.messages.some((message) => message.role === "tool")) {
		content = "Implementation continued after the explicit research checkpoint.";
		promptTokens = 100_000;
	}
	const usage = {
		prompt_tokens: promptTokens,
		completion_tokens: 30,
		total_tokens: promptTokens + 30,
		prompt_tokens_details: { cached_tokens: 0 },
	};
	usageObservations.push({
		request: modelRequests.length,
		measuredTokens: promptTokens + usage.completion_tokens,
		hasStageCheckpoint: allText.includes(stageCheckpointText),
		compactionTurn,
	});
	const id = `chatcmpl-local-${modelRequests.length}`;
	const created = Math.floor(Date.now() / 1000);
	if (body.stream) {
		response.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const delta = toolCalls ? { role: "assistant", tool_calls: toolCalls } : { role: "assistant", content };
		response.write(`data: ${JSON.stringify({
			id, object: "chat.completion.chunk", created, model: "sim",
			choices: [{ index: 0, delta, finish_reason: null }],
		})}\n\n`);
		response.write(`data: ${JSON.stringify({
			id, object: "chat.completion.chunk", created, model: "sim",
			choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? "tool_calls" : "stop" }],
			usage,
		})}\n\n`);
		response.end("data: [DONE]\n\n");
		return;
	}
	response.writeHead(200, { "content-type": "application/json" });
	response.end(JSON.stringify({
		id,
		object: "chat.completion",
		created,
		model: "sim",
		choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls ? "tool_calls" : "stop" }],
		usage,
	}));
});

let openCodeProcess;
try {
	const modelPort = await listen(modelServer);
	const stepProbePath = path.join(runDir, "experimental-step-probe.log");
	const config = {
		model: "compact-sim/sim",
		providers: {
			"compact-sim": {
				name: "Local compact-auto simulator",
				package: "@opencode/ai/providers/openai-compatible",
				settings: { baseURL: `http://127.0.0.1:${modelPort}/v1`, apiKey: "local-only" },
				models: {
					sim: { name: "Local simulator", limit: { context: 200_000, input: 200_000, output: 1_000 } },
				},
			},
		},
		plugins: [
			{ package: "./plugins/compact-auto", options: { auto: true } },
			{ package: "./plugins/step-hook-probe", options: { output: stepProbePath } },
		],
	};
	const pluginDir = path.join(project, "plugins");
	await mkdir(pluginDir, { recursive: true });
	await symlink(projectRoot, path.join(pluginDir, "compact-auto"), "dir");
	const stepPluginDir = path.join(pluginDir, "step-hook-probe");
	await mkdir(stepPluginDir, { recursive: true });
	await writeFile(path.join(stepPluginDir, "package.json"), JSON.stringify({ name: "compact-auto-step-hook-probe", type: "module", exports: "./index.mjs" }), { mode: 0o600 });
	const stepPluginSource = [
		'import { appendFile } from "node:fs/promises";',
		'export default {',
		'  id: "compact-auto-step-hook-probe",',
		'  async setup(ctx) {',
		'    const output = ctx.options.output;',
		'    await appendFile(output, "registered\\n", { mode: 0o600 });',
		'    const compaction = await ctx.session.hook("compaction", async (event) => {',
		'      const summary = event.result?.summary ?? "";',
		'      if (summary.includes("HOLD")) await new Promise((resolve) => setTimeout(resolve, 4000));',
		'      if (summary.includes("REJECT")) throw new Error("rejected by the probe");',
		'    });',
		'    try {',
		'      const registration = await ctx.session.hook("experimental.step", async (event) => {',
		'        await appendFile(output, JSON.stringify({ type: "event", keys: Object.keys(event) }) + "\\n", { mode: 0o600 });',
		'      });',
		'      await appendFile(output, "accepted\\n", { mode: 0o600 });',
		'      return async () => { await registration.dispose(); await compaction.dispose(); };',
		'    } catch (error) {',
		'      await appendFile(output, "error: " + String(error) + "\\n", { mode: 0o600 });',
		'    }',
		'  },',
		'};',
	].join("\n");
	await writeFile(path.join(stepPluginDir, "index.mjs"), stepPluginSource, { mode: 0o600 });
	assert.deepEqual(config.plugins.map((plugin) => plugin.package), ["./plugins/compact-auto", "./plugins/step-hook-probe"]);
	assert.equal(new URL(config.providers["compact-sim"].settings.baseURL).hostname, "127.0.0.1");
	await writeFile(path.join(project, "opencode.json"), JSON.stringify(config, null, 2), { mode: 0o600 });

	const portProbe = createServer();
	const serverPort = await listen(portProbe);
	await closeServer(portProbe);
	const serverURL = `http://127.0.0.1:${serverPort}`;
	const serverLog = path.join(runDir, "opencode-server.log");
	openCodeProcess = processHandle(
		["serve", "--hostname", "127.0.0.1", "--port", String(serverPort)],
		project,
		serverLog,
	);
	const serverDeadline = Date.now() + 20_000;
	let serverReady = false;
	while (Date.now() < serverDeadline) {
		if (openCodeProcess.child.exitCode !== null) throw new Error(`OpenCode server exited: ${await openCodeProcess.done}`);
		try {
			if ((await fetch(`${serverURL}/global/health`)).ok) {
				serverReady = true;
				break;
			}
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.ok(serverReady, "Isolated OpenCode server did not become ready.");

	const firstOutput = await runCli(
		["--server", serverURL, "run", "--model", "compact-sim/sim", "--format", "json", "--title", "compact-auto stage probe", "Research the task, then cross the implementation stage boundary."],
		path.join(runDir, "stage-run.log"),
	);
	assert.ok(stageInvoked, "The local simulator did not invoke compact_stage.");
	const stageToolResult = toolResults.find((result) => result.includes("Stage checkpoint accepted:"));
	assert.ok(stageToolResult?.includes("deferred until the session is idle"), "compact_stage did not defer until idle.");
	const stageMeasurement = stageToolResult.match(/measured (\d+)\/200000 tokens \(minimum (\d+) tokens used\), growth (\d+); minimum growth (\d+) tokens/);
	assert.deepEqual(stageMeasurement?.slice(1), ["95030", "60000", "30000", "30000"], `Stage compaction did not accept the exact potential-reclaim boundary: ${stageToolResult}`);
	assert.ok(Number(stageMeasurement[1]) < 110_000, "Stage probe must exercise early compaction below the 55% idle threshold.");
	const stageSessionResponse = api(serverURL, "GET", "/api/session");
	const stageSessions = Array.isArray(stageSessionResponse) ? stageSessionResponse : stageSessionResponse?.data;
	const stageSession = stageSessions?.find((session) => session.title === "compact-auto stage probe");
	assert.ok(stageSession?.id, "Isolated stage session was not created.");
	const stageSessionID = stageSession.id;
	const stageResult = await waitForCompaction(serverURL, stageSessionID);
	assert.equal(stageResult.compaction?.status, "completed", `Stage compaction did not complete: ${JSON.stringify(stageResult.compaction)}; output ${firstOutput.slice(-1200)}`);
	const completionIndex = stageResult.messages.findIndex((message) => message.type === "compaction" && message.status === "completed");
	const continuationIndex = stageResult.messages.findIndex((message, index) => index > completionIndex && message.type === "assistant");
	assert.ok(completionIndex >= 0 && continuationIndex > completionIndex, "steer did not continue the session after stage compaction.");
	assert.equal(
		runInvocations.filter((args) => args.includes("compact-auto stage probe") || args.includes(stageSessionID)).length,
		1,
		"Stage continuation required another CLI prompt instead of the one synthetic steer continuation.",
	);
	assert.equal(checkpointRequests.length, 1, "The stage checkpoint did not reach exactly one model request after compaction.");
	const checkpointUsage = usageObservations.filter((observation) => observation.hasStageCheckpoint && !observation.compactionTurn);
	assert.equal(checkpointUsage.length, 1, "Expected exactly one post-compaction model response carrying the stage checkpoint.");
	const observedReduction = Number(stageMeasurement[1]) - checkpointUsage[0].measuredTokens;
	assert.equal(checkpointUsage[0].measuredTokens, 20_030, "The synthetic continuation measurement changed unexpectedly.");
	assert.equal(observedReduction, 75_000, "The simulated post-compaction token reduction changed unexpectedly.");
	assert.ok(observedReduction >= 30_000, "The synthetic continuation did not measure the minimum 15%-window reduction.");
	assert.equal(stageResult.messages.filter((message) => message.type === "compaction").length, 1, "Stage continuation caused a duplicate compaction cycle.");

	await runCli(
		["--server", serverURL, "run", "--session", stageSessionID, "--model", "compact-sim/sim", "--format", "json", stageFollowUp],
		path.join(runDir, "stage-follow-up-run.log"),
	);
	const firstAfterStage = modelRequests[checkpointRequests[0].request - 1];
	const secondAfterStage = checkpointRequests.map((entry) => modelRequests[entry.request - 1])
		.find((body) => body !== firstAfterStage && body.messages.some((message) => message.role === "user" && messageText(message).includes(stageFollowUp)));
	assert.ok(secondAfterStage, "The second post-stage model request did not carry the stage checkpoint.");
	const systemMessages = (body) => body.messages.filter((message) => message.role === "system" || message.role === "developer");
	const systems = [firstAfterStage, secondAfterStage].map((body) => JSON.stringify(systemMessages(body)));
	await writeFile(path.join(runDir, "stage-system-1.json"), systems[0], { mode: 0o600 });
	await writeFile(path.join(runDir, "stage-system-2.json"), systems[1], { mode: 0o600 });
	await writeFile(path.join(runDir, "model-requests.json"), JSON.stringify(modelRequests, null, 1), { mode: 0o600 });
	assert.equal(stageResult.compaction.summary, stageCheckpointText, "OpenCode did not save the stage checkpoint as the summary.");
	assert.equal(compactionModelRequests.length, 0, "Stage compaction still asked the model for a summary.");
	for (const body of [firstAfterStage, secondAfterStage]) {
		assert.ok(!body.messages.some((message) => messageText(message).includes("Stage transition checkpoint:")), "The stage checkpoint is still duplicated in the session instructions.");
	}
	assert.equal(
		JSON.stringify(secondAfterStage.messages.slice(0, firstAfterStage.messages.length)),
		JSON.stringify(firstAfterStage.messages),
		"The second post-stage request does not keep the first request as its message prefix.",
	);
	assert.equal(systems[1], systems[0], "System messages changed between the two post-stage requests.");
	const layout = (body) => body.messages.map((message, index) => `${index}:${message.role}${messageText(message).includes(stageCheckpointText) ? "*" : ""}`).join(" ");
	console.log(`Post-stage request 1: ${layout(firstAfterStage)}`);
	console.log(`Post-stage request 2: ${layout(secondAfterStage)}`);
	console.log(`PASS: stage checkpoint became the summary without a model request and is present in both post-stage requests; system messages byte-identical, first request is a message prefix of the second (${Buffer.byteLength(systems[0])} bytes, sha256 ${createHash("sha256").update(systems[0]).digest("hex")}).`);

	await runCli(
		["--server", serverURL, "run", "--model", "compact-sim/sim", "--format", "json", "--title", "compact-auto nudge", "Context reminder probe."],
		path.join(runDir, "nudge-run.log"),
	);
	const nudged = modelRequests.filter(body => body.messages.some(m => messageText(m).includes("Context reminder probe")));
	assert.ok(nudged.length >= 3);
	assert.equal(new Set(nudged.map(body => JSON.stringify(systemMessages(body)))).size, 1);
	const reminders = nudged.at(-1).messages.filter(m => messageText(m).includes("Measured context usage has reached"));
	assert.equal(reminders.length, 1, "Expected one synthetic reminder in history");
	assert.equal(reminders[0].role, "user");
	console.log("PASS: one synthetic reminder during a multi-step turn, stable system prefix.");

	const manualCompactionsBefore = compactionModelRequests.length;
	const manualOutput = await runCli(
		["--server", serverURL, "run", "--model", "compact-sim/sim", "--format", "json", "--title", "compact-auto manual probe", "Manual compact probe."],
		path.join(runDir, "manual-run.log"),
	);
	const manualSessionsResponse = api(serverURL, "GET", "/api/session");
	const manualSessions = Array.isArray(manualSessionsResponse) ? manualSessionsResponse : manualSessionsResponse?.data;
	const manualSession = manualSessions?.find((session) => session.title === "compact-auto manual probe");
	assert.ok(manualSession?.id, "Isolated manual session was not created.");
	const manualResult = await waitForCompaction(serverURL, manualSession.id);
	assert.equal(manualResult.compaction?.status, "completed", `Manual compaction did not complete: ${JSON.stringify(manualResult.compaction)}; output ${manualOutput.slice(-1200)}`);
	assert.equal(manualResult.compaction.summary, manualSummaryText, "OpenCode did not save the agent's text as the summary.");
	assert.equal(compactionModelRequests.length, manualCompactionsBefore, "Manual compaction still asked the model for a summary.");
	assert.deepEqual(manualRequests.map((entry) => entry.kind), ["tool", "continuation"], "The turn did not continue once, right after the compaction.");
	assert.ok(
		!modelRequests[manualRequests[1].request - 1].messages.some((message) => messageText(message).includes('<context key="checkpoint">')),
		"The manual checkpoint is still duplicated in the session instructions.",
	);
	console.log("PASS: compact ran mid-turn, saved the agent's text as the summary without a model request, and the same turn continued from it.");

	const scenarioPrompt = "Do the first part of the scenario.";
	const startScenario = (tag) =>
		runCli(
			["--server", serverURL, "run", "--model", "compact-sim/sim", "--format", "json", "--title", tag, `${tag} ${scenarioPrompt}`],
			path.join(runDir, `scenario-${tag.replace(/\W/g, "")}.log`),
		).then((output) => ({ output }), (error) => ({ error }));
	const scenarioSession = async (tag) => {
		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline) {
			const response = api(serverURL, "GET", "/api/session");
			const found = (Array.isArray(response) ? response : response?.data)?.find((session) => session.title === tag);
			if (found) return found.id;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error(`Session of ${tag} was not created.`);
	};
	const failureText = "Compaction failed or was cancelled";
	const bodyText = (body) => body.messages.map(messageText).join("\n");
	const compactionsOf = async (sessionID) => (await waitForCompaction(serverURL, sessionID)).messages.filter((message) => message.type === "compaction");
	const requestsBeforeScenarios = compactionModelRequests.length;

	await startScenario("[replace-probe]");
	const replaced = await compactionsOf(await scenarioSession("[replace-probe]"));
	assert.deepEqual(replaced.map((message) => [message.status, message.summary]), [["completed", "[replace-probe] Second text."]], "The second call did not replace the pending text.");
	assert.equal(scenarioRequests["[replace-probe]"].length, 2, "The turn did not continue once after the replaced compaction.");
	console.log("PASS: a second compact call replaced the pending text; one compaction ran, with the newer text.");

	await startScenario("[failure-probe]");
	const rejected = await compactionsOf(await scenarioSession("[failure-probe]"));
	assert.deepEqual(rejected.map((message) => message.status), ["failed"], "The rejected compaction did not fail.");
	const resumeDeadline = Date.now() + 10_000;
	while (Date.now() < resumeDeadline && scenarioRequests["[failure-probe]"].length < 2) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(scenarioRequests["[failure-probe]"].length, 2, "The task did not continue once after the failed compaction.");
	assert.ok(bodyText(scenarioRequests["[failure-probe]"][1]).includes(failureText), "The agent was not told that its compaction failed.");
	assert.ok(bodyText(scenarioRequests["[failure-probe]"][1]).includes(scenarioPrompt), "The older context is missing after the failed compaction.");
	console.log("PASS: a failed compaction kept the older context, and the task continued with a message about it.");

	const cancelRun = startScenario("[cancel-probe]");
	const cancelSession = await scenarioSession("[cancel-probe]");
	assert.ok((await waitForCompactionStart(serverURL, cancelSession)).compaction, "The compaction to cancel did not start.");
	api(serverURL, "POST", `/api/session/${encodeURIComponent(cancelSession)}/interrupt`, {});
	await cancelRun;
	assert.deepEqual((await compactionsOf(cancelSession)).map((message) => message.status), ["failed"], "The cancelled compaction did not end as failed.");
	await new Promise((resolve) => setTimeout(resolve, 1_500));
	assert.equal(scenarioRequests["[cancel-probe]"].length, 1, "The notice woke a session that the user had stopped.");
	await runCli(
		["--server", serverURL, "run", "--session", cancelSession, "--model", "compact-sim/sim", "--format", "json", "Go on."],
		path.join(runDir, "scenario-cancel-follow-up.log"),
	);
	assert.ok(bodyText(scenarioRequests["[cancel-probe]"][1]).includes(failureText), "The agent was not told that its compaction was cancelled.");
	console.log("PASS: a cancelled compaction did not wake the stopped session; the next prompt told the agent about it.");

	const freshRun = startScenario("[fresh-probe]");
	const freshSession = await scenarioSession("[fresh-probe]");
	assert.ok((await waitForCompactionStart(serverURL, freshSession)).compaction, "The fresh compaction did not start.");
	api(serverURL, "POST", `/api/session/${encodeURIComponent(freshSession)}/prompt`, { text: "Sent during the fresh compaction.", delivery: "steer" });
	await freshRun;
	assert.deepEqual((await compactionsOf(freshSession)).map((message) => message.status), ["completed"], "The fresh compaction did not complete.");
	const afterFresh = bodyText(scenarioRequests["[fresh-probe]"][1]);
	assert.ok(afterFresh.includes("<summary>") && !afterFresh.includes("<recent-context>"), "Fresh compaction kept recent messages.");
	assert.ok(!afterFresh.includes(scenarioPrompt), "Fresh compaction kept the original prompt.");
	assert.ok(scenarioRequests["[fresh-probe]"].some((body) => bodyText(body).includes("Sent during the fresh compaction.")), "A message sent during the fresh compaction was lost.");
	console.log("PASS: fresh continued from the summary alone and kept a message sent during it.");

	await startScenario("[tail-probe]");
	const tailSession = await scenarioSession("[tail-probe]");
	await runCli(
		["--server", serverURL, "run", "--session", tailSession, "--model", "compact-sim/sim", "--format", "json", "Do the second part."],
		path.join(runDir, "scenario-tail-follow-up.log"),
	);
	const afterTail = bodyText(scenarioRequests["[tail-probe]"][2]);
	assert.ok(afterTail.includes("<recent-context>") && afterTail.includes("Do the second part."), "Compaction without fresh lost the latest exchange.");
	assert.ok(!afterTail.includes(scenarioPrompt), "Compaction without fresh kept the older exchange.");
	console.log("PASS: without fresh the latest exchange stayed beside the summary.");

	await startScenario("[background-probe]");
	const overBackground = await compactionsOf(await scenarioSession("[background-probe]"));
	assert.deepEqual(overBackground.map((message) => [message.status, message.summary]), [["completed", "[background-probe] Agent text."]], "OpenCode's background summary replaced the agent's text.");
	assert.equal(compactionModelRequests.length, requestsBeforeScenarios, "A compaction with the agent's text still asked the model for a summary.");
	const serverLogText = await readFile(path.join(xdg.data, "opencode", "log", "opencode.log"), "utf8");
	const declined = serverLogText.split("\n").filter((line) => line.includes("background compaction failed")).length;
	assert.ok(declined >= 1 && declined <= 2, `Expected one or two declined background summaries, got ${declined}; without one this scenario proves nothing.`);
	console.log(`PASS: at 130,000/200,000 tokens the agent's text won over OpenCode's background summary, with no summary request (${declined} declined in the server log).`);

	const idleOutput = await runCli(
		["--server", serverURL, "run", "--model", "compact-sim/sim", "--format", "json", "--title", "compact-auto idle probe", "Idle threshold probe."],
		path.join(runDir, "idle-run.log"),
	);
	const idleSessionsResponse = api(serverURL, "GET", "/api/session");
	const idleSessions = Array.isArray(idleSessionsResponse) ? idleSessionsResponse : idleSessionsResponse?.data;
	const idleSession = idleSessions?.find((session) => session.title === "compact-auto idle probe");
	assert.ok(idleSession?.id, "Isolated idle-threshold session was not created.");
	const idleResult = await waitForCompaction(serverURL, idleSession.id);
	assert.equal(idleResult.compaction?.status, "completed", `Idle compaction did not complete: ${JSON.stringify(idleResult.compaction)}; output ${idleOutput.slice(-1200)}`);
	const queueCompactionsBefore = compactionModelRequests.length;
	const queueRun = runCli(
		["--server", serverURL, "run", "--model", "compact-sim/sim", "--format", "json", "--title", "compact-auto queue-order probe", "Queue-order threshold probe."],
		path.join(runDir, "queue-order-run.log"),
	).then((output) => ({ output }), (error) => ({ error }));
	const queueSessionDeadline = Date.now() + 15_000;
	let queueSession;
	while (Date.now() < queueSessionDeadline && !queueSession) {
		const response = api(serverURL, "GET", "/api/session");
		const sessions = Array.isArray(response) ? response : response?.data;
		queueSession = sessions?.find((session) => session.title === "compact-auto queue-order probe");
		if (!queueSession) await new Promise((resolve) => setTimeout(resolve, 30));
	}
	assert.ok(queueSession?.id, "Isolated queue-order session was not created.");
	const queueSessionID = queueSession.id;
	const queueStart = await waitForCompactionStart(serverURL, queueSessionID);
	assert.ok(queueStart.compaction, "Queue-order session did not start automatic compaction.");
	assert.ok(
		!["completed", "failed"].includes(queueStart.compaction.status),
		"Queue-order compaction finished before messages could be admitted.",
	);
	const queuedA = api(serverURL, "POST", "/api/session/" + encodeURIComponent(queueSessionID) + "/prompt", {
		text: "Queue message A: preserve this exact order.",
		delivery: "queue",
	});
	const queuedB = api(serverURL, "POST", "/api/session/" + encodeURIComponent(queueSessionID) + "/prompt", {
		text: "Queue message B: process after message A.",
		delivery: "queue",
	});
	assert.ok(queuedA && queuedB, "OpenCode did not accept both queued user messages.");
	const queueRunResult = await queueRun;
	assert.ok(!queueRunResult.error, "Queue-order CLI run failed: " + String(queueRunResult.error ?? ""));
	const queueCompactionResult = await waitForCompaction(serverURL, queueSessionID);
	assert.equal(queueCompactionResult.compaction?.status, "completed", "Queue-order compaction did not complete.");
	const queueDoneDeadline = Date.now() + 30_000;
	let queueFinalMessages = queueCompactionResult.messages;
	while (Date.now() < queueDoneDeadline) {
		const response = api(serverURL, "GET", "/api/session/" + encodeURIComponent(queueSessionID) + "/context");
		queueFinalMessages = Array.isArray(response) ? response : response?.data ?? [];
		const serialized = JSON.stringify(queueFinalMessages);
		if (
			serialized.includes("Queue message A") &&
			serialized.includes("Queue message B") &&
			serialized.includes("Processed queued message A") &&
			serialized.includes("Processed queued message B")
		) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	const queueContext = JSON.stringify(queueFinalMessages);
	assert.ok(queueContext.includes("Queue message A") && queueContext.includes("Queue message B"), "Both queued messages did not reach session context.");
	assert.ok(queueContext.indexOf("Queue message A") < queueContext.indexOf("Queue message B"), "Queued user messages changed order.");
	assert.deepEqual(queueRequestOrder, ["A", "B"], "The model did not receive queued prompts in FIFO order.");
	assert.ok(queueContext.includes("Processed queued message A") && queueContext.includes("Processed queued message B"), "The model did not complete both queued messages.");
	const queueCompactions = queueFinalMessages.filter((message) => message.type === "compaction");
	assert.equal(queueCompactions.length, 1, "Queued messages caused a duplicate compaction cycle.");
	assert.equal(compactionModelRequests.length - queueCompactionsBefore, 1, "Expected exactly one compaction model request for the queue-order session.");

	const stepProbeOutput = await readFile(stepProbePath, "utf8").catch(() => "");
	assert.ok(stepProbeOutput.includes("registered"), "The isolated experimental.step probe plugin did not initialize.");
	const stepEvents = stepProbeOutput.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
	const idleCompactions = idleResult.messages.filter((message) => message.type === "compaction");
	assert.equal(idleCompactions.length, 1, `Expected one idle compaction, got ${idleCompactions.length}.`);

	console.log(`PASS: OpenCode ${version.stdout.trim()} loaded the plugin and local-only model.`);
	console.log("PASS: stage compaction accepted 30,000 measured growth at the exact 15%-window boundary (95,030/200,000), queued until idle, then one synthetic steer continued without a second CLI prompt and received the checkpoint.");
	console.log("PASS: synthetic continuation measured 20,030 tokens after compaction (75,000-token simulated reduction); this does not guarantee real-provider savings.");
	console.log("PASS: idle at 120,000/200,000 measured tokens completed one automatic queued compaction.");
	console.log("PASS: two user messages queued during compaction reached the model in FIFO order; no duplicate compaction cycle.");
	console.log("PASS: this CLI probe used only loopback; the in-memory Fleet receiver transport check is exercised by npm test, with no Fleet endpoint configured.");
	console.log("experimental.step registration: " + (stepProbeOutput.includes("accepted") ? "accepted" : "rejected") + "; callback events observed: " + stepEvents.length + ".");
	console.log(`Observed local model requests: ${modelRequests.length}; isolated data/logs: ${runDir}`);
} catch (error) {
	console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
	console.error(`Isolated data/logs: ${runDir}`);
	if (modelRequests.length) console.error(`Local model requests before failure: ${modelRequests.length}`);
	process.exitCode = 1;
} finally {
	if (openCodeProcess?.child.exitCode === null && openCodeProcess?.child.signalCode === null) {
		openCodeProcess.child.kill("SIGTERM");
		await Promise.race([
			openCodeProcess.done,
			new Promise((resolve) => setTimeout(resolve, 3_000)),
		]);
		if (openCodeProcess.child.exitCode === null && openCodeProcess.child.signalCode === null) {
			openCodeProcess.child.kill("SIGKILL");
			await openCodeProcess.done;
		}
	}
	await closeServer(modelServer);
}
