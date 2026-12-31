# opencode-compact

OpenCode plugin on `@opencode/plugin`: a line about context window usage in every model request, and the tools `context_usage` and `compact`. The behavior for the user is described in `README.md`.

## Structure

- `src/index.ts` - entry point: the `context` and `compaction` hooks, the tools, window updates on `model.updated`, cleanup.
- `src/context-usage.ts` - the `context_usage` answer format, the 80% reminder threshold, time and duration.
- `src/sidecar.ts` - thin line-oriented stdio RPC adapter to the packaged Rust sidecar.
- `rust/compact-core/` - the Rust policy and generation of stable IDs; `src/auto-controller.ts` calls them through the sidecar.
- `src/usage-source.ts` - reads tokens from the stored session messages and the window from the model registry. The types describe only the API fields that are read.
- `src/supplied-summaries.ts` - the agreement with a provider that compacts the conversation itself (Cursor): the only object shared between plugins, `Symbol.for("opencode.host.supplied-summaries")`. Change it only together with the provider.
- `tests/` - `bun test`. `plugin.test.ts` starts the plugin with a fake `ctx` and checks the tools and cleanup.
- `scripts/probe-compact-inbox.ts` - a manual check of the server contract on a live OpenCode (`npm run probe:live`). It is not part of `check` and creates synthetic sessions.
- `.deploy/` and `.forgejo/workflows/ci.yml` - the shared CI template of the plugins. Change them only together with the template, with no local differences.

The primary repository is Forgejo `e.remezov/opencode-compact` (`origin`). GitHub `drode1/opencode-compact` is a mirror; do not push to it directly.

## Code rules

- Use only the public API of `@opencode/plugin`. The plugin does not delete or rewrite session history: `compact` queues the standard compaction with `delivery: "steer"`, and the `compaction` hook returns the agent's text as the summary. The hook answers only the plugin's own request. The `cursor` provider writes the summary itself: if it has not announced that it accepts a ready one, the agent's text stays in the session instructions.
- A number that was not measured stays `unknown`. An estimate never replaces it.
- Plugin state lives inside `setup`, with no module-level globals.
- The threshold policy and ID generation run in the Rust sidecar. TypeScript keeps only host callbacks, Storage, serialization, and tool registration.
- For a local check, first build the sidecar with `npm run bundle:sidecar`. There is no JavaScript fallback for the policy.
- Bun and `@types/bun` are pinned to an exact version in `devDependencies`. Update them together and with `package-lock.json`.

## Checks and release

- `npm run check` - typecheck, tests, and version comparison. The `validate` job runs the same command.
- Do not change the version by hand. On a push to `main`, the `release` job from `.forgejo/workflows/ci.yml` bumps the patch version in `package.json`, `package-lock.json` and `.version-bump.json`, creates the tag `vX.Y.Z`, and creates the Forgejo release. On GitHub, `github-release.yml` publishes the release from the mirrored tag.
- OpenCode installs the plugin by tag: `git+ssh://git@github.com/drode1/opencode-compact.git#vX.Y.Z`.

## Version policy

Versions follow Semantic Versioning (`MAJOR.MINOR.PATCH`):

- PATCH - bug fixes and backward-compatible corrections.
- MINOR - backward-compatible features and additions.
- MAJOR - breaking changes, incompatible migrations, a full redesign, and large features that the operator designated as such. This also applies to `0.x` versions.
- Documentation-only changes and internal test-only changes do not change the version unless repository policy says otherwise. End the subject of the last commit of such a push to `main` with `[skip ci]`; otherwise the `release` job releases a patch version.

Before every release:

1. Determine the bump (PATCH, MINOR or MAJOR) from all changes since the previous tag, and record the choice and the reason in the task.
2. Check that the authoritative version in `.version-bump.json`, the versions in `package.json` and `package-lock.json`, and the release metadata match the selected bump, and that the tag, the package version, and the GitHub Release version match.
3. State the selected bump and the reason in the release notes. A GitHub Release gets automatic notes, so add them to its description on GitHub after it is created.

How this works with the `release` job:

- PATCH: do not change the version by hand, the job bumps it.
- MINOR and MAJOR are the only exception to "do not change the version by hand": before the push to `main`, set the new version with `npm run version:bump -- X.Y.Z` (`X.(Y+1).0` for MINOR, `(X+1).0.0` for MAJOR), run `npm run check`, and commit the changed manifests without `[skip ci]`. If the tag `vX.Y.Z` does not exist yet, the job releases exactly this version with no extra patch increment.

## Sidecar in the tag

OpenCode installs a Git plugin without building it, so the tag must hold `dist/sidecar/darwin-arm64` and `dist/sidecar/linux-x64`. After any change in `rust/`, run `node .deploy/tag-sidecars.mjs build` on a Mac and commit the staged files. The release stops at `node .deploy/tag-sidecars.mjs check` when a sidecar is missing or older than the Rust sources.

Do not add `build`, `prepare`, `prepack`, `install`, `preinstall` or `postinstall` to the `package.json` scripts: on an install from Git, npm then runs a nested `npm install`, and OpenCode does not run it and does not load the plugin.
