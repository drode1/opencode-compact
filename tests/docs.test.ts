import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const docs = ["README.md", "README_RU.md"];

test("install and rollback docs use public git+ssh versioned refs", () => {
	for (const file of docs) {
		const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
		expect(text).toContain("git+ssh://git@github.com/drode1/opencode-compact.git#vX.Y.Z");
		expect(text).toContain("git+ssh://git@github.com/drode1/opencode-compact.git#v1.0.2");
		expect(text).toMatch(/^## (Rollback|Откат)$/m);
		expect(text).not.toMatch(/git\+https:\/\/github\.com\/drode1\/opencode-compact\.git/);
		expect(text).not.toMatch(/git clone|opencode-desktop|--plugin-dir|rm -rf/);
	}
});
