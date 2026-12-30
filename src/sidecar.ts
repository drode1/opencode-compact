import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROTOCOL = "v1";
const MAX_OUTPUT_BYTES = 64 * 1024;

export interface PolicyInput {
	readonly used?: number;
	readonly window?: number;
	readonly baseline?: number;
	readonly retryAfter?: number;
}

export interface PolicyResult {
	readonly idleEligible: boolean;
	readonly stageEligible: boolean;
	readonly idleThreshold: number;
	readonly usedThreshold: number;
	readonly stageGrowth: number;
}

export interface CompactSidecar {
	policy(input: PolicyInput): Promise<PolicyResult>;
	compactID(sessionID: string, generation: number, attempt: number): Promise<string>;
	stageContinuationID(sessionID: string, generation: number): Promise<string>;
	close(): Promise<void>;
}

function executableName() {
	return process.platform === "win32" ? "compact-sidecar.exe" : "compact-sidecar";
}

function platformKey() {
	return `${process.platform}-${process.arch}`;
}

function resolveSidecarPath() {
	const configured = process.env.OPENCODE_COMPACT_SIDECAR?.trim();
	if (configured) return configured;
	const moduleDirectory = dirname(fileURLToPath(import.meta.url));
	const executable = executableName();
	const platform = platformKey();
	const packaged = join(moduleDirectory, "..", "dist", "sidecar", platform, executable);
	if (existsSync(packaged)) return packaged;
	const localDebug = join(moduleDirectory, "..", "rust", "compact-core", "target", "debug", executable);
	if (existsSync(localDebug)) return localDebug;
	throw Error(`opencode-compact Rust sidecar is unavailable for ${platform}; published releases currently include linux-x64 only`);
}

function encode(value: string) {
	return Buffer.from(value, "utf8").toString("base64");
}

function decode(value: string) {
	return Buffer.from(value, "base64").toString("utf8");
}

function parseResponse(line: string) {
	const fields = line.split("\t");
	if (fields[0] !== PROTOCOL || fields.length < 2) throw Error("opencode-compact sidecar returned an invalid response");
	if (fields[1] === "error") throw Error(decode(fields[2] ?? "") || "opencode-compact sidecar rejected the request");
	if (fields[1] !== "ok") throw Error("opencode-compact sidecar returned an invalid response status");
	return fields;
}

function optionalToken(value: number | undefined) {
	if (value === undefined || !Number.isSafeInteger(value) || value < 0) return "-";
	return String(value);
}

function requiredNumber(value: number) {
	if (!Number.isSafeInteger(value) || value < 0) throw Error("opencode-compact sidecar received an invalid integer");
	return String(value);
}

export async function startCompactSidecar(): Promise<CompactSidecar> {
	const child = spawn(resolveSidecarPath(), [], { stdio: ["pipe", "pipe", "pipe"] });
	let buffer = "";
	let pending: { resolve(fields: string[]): void; reject(error: Error): void } | undefined;
	let closed = false;
	let closeResolve!: () => void;
	let closeReject!: (error: Error) => void;
	const closedPromise = new Promise<void>((resolve, reject) => {
		closeResolve = resolve;
		closeReject = reject;
	});

	const fail = (error: Error) => {
		if (pending) {
			const current = pending;
			pending = undefined;
			current.reject(error);
		}
		if (!closed) child.kill();
	};
	child.on("error", () => fail(Error("opencode-compact Rust sidecar failed to start")));
	child.stdin.on("error", () => fail(Error("opencode-compact sidecar stopped")));
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		if (Buffer.byteLength(buffer, "utf8") > MAX_OUTPUT_BYTES) {
			fail(Error("opencode-compact sidecar response is too large"));
			return;
		}
		while (true) {
			const end = buffer.indexOf("\n");
			if (end < 0) break;
			const line = buffer.slice(0, end).replace(/\r$/, "");
			buffer = buffer.slice(end + 1);
			if (!pending) {
				fail(Error("opencode-compact sidecar returned an unexpected response"));
				return;
			}
			const current = pending;
			pending = undefined;
			try {
				current.resolve(parseResponse(line));
			} catch (error) {
				current.reject(error instanceof Error ? error : Error("invalid sidecar response"));
			}
		}
	});
	child.stderr.resume();
	child.on("close", (code) => {
		closed = true;
		if (pending) {
			const current = pending;
			pending = undefined;
			current.reject(Error(code === 0 ? "opencode-compact sidecar closed unexpectedly" : "opencode-compact Rust sidecar exited unexpectedly"));
		}
		if (code === 0) closeResolve();
		else closeReject(Error("opencode-compact Rust sidecar exited unexpectedly"));
	});

	const command = (name: string, fields: string[] = []) => {
		if (closed) return Promise.reject(Error("opencode-compact sidecar is closed"));
		if (pending) return Promise.reject(Error("opencode-compact sidecar has an outstanding request"));
		return new Promise<string[]>((resolve, reject) => {
			pending = { resolve, reject };
			child.stdin.write([PROTOCOL, name, ...fields].join("\t") + "\n");
		});
	};

	try {
		const response = await command("ping");
		if (response.length !== 3 || response[2] !== "ready") throw Error("opencode-compact sidecar failed its startup check");
	} catch (error) {
		child.kill();
		await closedPromise.catch(() => undefined);
		throw error;
	}

	return {
		async policy(input) {
			const baseline = input.baseline !== undefined && Number.isSafeInteger(input.baseline) && input.baseline >= 0 ? input.baseline : 0;
			const response = await command("policy", [optionalToken(input.used), optionalToken(input.window), String(baseline), optionalToken(input.retryAfter)]);
			if (response.length !== 7) throw Error("opencode-compact sidecar returned an invalid policy response");
			const numbers = response.slice(2).map((value) => Number(value));
			if (numbers.some((value) => !Number.isSafeInteger(value) || value < 0) || (numbers[0] !== 0 && numbers[0] !== 1) || (numbers[1] !== 0 && numbers[1] !== 1)) {
				throw Error("opencode-compact sidecar returned invalid policy values");
			}
			return {
				idleEligible: numbers[0] === 1,
				stageEligible: numbers[1] === 1,
				idleThreshold: numbers[2],
				usedThreshold: numbers[3],
				stageGrowth: numbers[4],
			};
		},
		async compactID(sessionID, generation, attempt) {
			const response = await command("compact-id", [encode(sessionID), requiredNumber(generation), requiredNumber(attempt)]);
			if (response.length !== 3) throw Error("opencode-compact sidecar returned an invalid compact ID response");
			return decode(response[2]);
		},
		async stageContinuationID(sessionID, generation) {
			const response = await command("stage-continuation-id", [encode(sessionID), requiredNumber(generation)]);
			if (response.length !== 3) throw Error("opencode-compact sidecar returned an invalid continuation ID response");
			return decode(response[2]);
		},
		async close() {
			if (closed) {
				await closedPromise;
				return;
			}
			child.stdin.end();
			await closedPromise;
		},
	};
}
