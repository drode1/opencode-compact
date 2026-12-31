import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCompactSidecar } from "../src/sidecar.js";

test("a stopped sidecar is started again and the lost request is repeated", async () => {
	const root = mkdtempSync(join(tmpdir(), "opencode-compact-sidecar-"));
	const executable = join(root, "sidecar");
	const starts = join(root, "starts");
	// Each start answers the check and one request, then exits on the next request without an answer.
	writeFileSync(executable, `#!/bin/sh
echo start >> '${starts}'
read line && printf 'v1\\tok\\tready\\n'
read line && printf 'v1\\tok\\t%s\\n' "$(printf id | base64)"
read line
exit 3
`);
	chmodSync(executable, 0o755);
	const previous = process.env.OPENCODE_COMPACT_SIDECAR;
	process.env.OPENCODE_COMPACT_SIDECAR = executable;
	try {
		const sidecar = await startCompactSidecar();
		for (let call = 0; call < 3; call += 1) expect(await sidecar.compactID("ses", 0, call)).toBe("id");
		expect(readFileSync(starts, "utf8").trim().split("\n")).toHaveLength(3);
		await sidecar.close().catch(() => undefined);
	} finally {
		if (previous === undefined) delete process.env.OPENCODE_COMPACT_SIDECAR;
		else process.env.OPENCODE_COMPACT_SIDECAR = previous;
		rmSync(root, { recursive: true, force: true });
	}
});

test("closing does not wait for a sidecar that ignores the end of its input", async () => {
	const root = mkdtempSync(join(tmpdir(), "opencode-compact-sidecar-"));
	const executable = join(root, "sidecar");
	const pid = join(root, "pid");
	writeFileSync(executable, `#!/bin/sh
echo $$ > '${pid}'
trap '' TERM
read line && printf 'v1\\tok\\tready\\n'
while :; do sleep 0.1; done
`, { mode: 0o755 });
	const previous = process.env.OPENCODE_COMPACT_SIDECAR;
	process.env.OPENCODE_COMPACT_SIDECAR = executable;
	try {
		const sidecar = await startCompactSidecar();
		await sidecar.close().catch(() => undefined);
		expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow();
	} finally {
		if (previous === undefined) delete process.env.OPENCODE_COMPACT_SIDECAR;
		else process.env.OPENCODE_COMPACT_SIDECAR = previous;
		rmSync(root, { recursive: true, force: true });
	}
});
