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

test("the release manifest stages the generated sidecar artifact", () => {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const bump = JSON.parse(readFileSync(new URL("../.version-bump.json", import.meta.url), "utf8"));
	const releaseScript = readFileSync(new URL("../.deploy/ci-bump-and-tag.sh", import.meta.url), "utf8");
	const buildScript = readFileSync(new URL("../.deploy/build-sidecar.mjs", import.meta.url), "utf8");
	expect(pkg.files).toContain("dist");
	expect(pkg.scripts["bundle:sidecar"]).toBe("node .deploy/build-sidecar.mjs --release");
	expect(pkg.scripts["bundle:release"]).toBe("node .deploy/build-sidecar.mjs --release --target x86_64-unknown-linux-gnu");
	expect(pkg.scripts.prepack).toBe("npm run bundle:sidecar");
	expect(bump.artifacts).toContain("dist");
	expect(releaseScript).toContain("npm run bundle:release");
	expect(releaseScript).not.toContain("npm run bundle:sidecar");
	expect(releaseScript).not.toContain("npm run bundle --if-present");
	expect(releaseScript).toContain('archive_name=$(npm pack --ignore-scripts --pack-destination "$pack_dir")');
	expect(releaseScript).toContain('archive="$pack_dir/$archive_name"');
	expect(buildScript).toContain('const targetIndex = process.argv.indexOf("--target")');
	expect(buildScript).toContain("const targetEntry = target ? matrix.find");
	expect(buildScript).toContain('...(target ? ["--target", target] : [])');
});
