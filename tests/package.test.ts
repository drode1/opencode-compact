import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);

// OpenCode installs a git plugin's runtime dependencies under its install lock on start and after every
// tag change; @opencode/plugin brings ~220 packages, and the plugin needs only its types.
test("the plugin runs without any installed package", () => {
	const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
	expect(pkg.dependencies ?? {}).toEqual({});
	const transpiler = new Bun.Transpiler({ loader: "ts" });
	for (const file of readdirSync(new URL("src/", root))) {
		const imports = transpiler.scanImports(readFileSync(new URL(`src/${file}`, root), "utf8"));
		expect(imports.map(({ path }) => path).filter((path) => !/^(node:|\.\/)/.test(path))).toEqual([]);
	}
});

test("the package carries the sources and a runnable sidecar for both platforms", () => {
	const listing = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: fileURLToPath(root), encoding: "utf8" });
	const files = new Map<string, number>(JSON.parse(listing)[0].files.map((file: { path: string; mode: number }) => [file.path, file.mode]));
	expect(files.has("src/index.ts")).toBe(true);
	for (const platform of ["linux-x64", "darwin-arm64"]) {
		expect((files.get(`dist/sidecar/${platform}/compact-sidecar`) ?? 0) & 0o111).toBe(0o111);
	}
});

// With any of these npm prepares a Git dependency by running itself inside it, and OpenCode cannot do that.
test("OpenCode can install the package from a Git tag", () => {
	const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
	for (const name of ["build", "prepare", "prepack", "preinstall", "install", "postinstall"]) {
		expect(Object.keys(pkg.scripts)).not.toContain(name);
	}
});
