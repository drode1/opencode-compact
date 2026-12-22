import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";

// OpenCode installs a git plugin's runtime dependencies under its install lock on start and after every
// tag change; @opencode/plugin brings ~220 packages, and the plugin needs only its types.
test("@opencode/plugin stays a type-only development dependency", () => {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	expect(Object.keys(pkg.dependencies ?? {})).not.toContain("@opencode/plugin");
	const dir = new URL("../src/", import.meta.url);
	for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts"))) {
		const text = readFileSync(new URL(file, dir), "utf8");
		expect(text).not.toMatch(/^import\s+(?!type\b)[^;]*from\s+["']@opencode\/plugin/m);
	}
});
