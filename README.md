# opencode-compact

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.

A tool that lets the agent compact its context at the boundary between work stages, in OpenCode and OpenCode.

## Source

Reference: [pi-compact](https://github.com/alexshpunt/pi-compact) at revision `3f35defb87c47445c7a0186a215e59f3770cc714`, MIT license, copyright (c) 2026 pi-compact contributors. Session surgery and history deletion are not carried over.

## How it works

The plugin does not add time or token usage to the system prompt, so the cached prompt prefix is not affected. `context_usage` reports the local time, session length, remaining window and usage percentage on request. The numbers come from the last model response; without a measurement it shows `unknown`.

Like OpenCode, it uses the smaller of the non-zero `limit.input` and `limit.context`; if only one is known, that one. Usage counts input tokens, cache reads and writes, output tokens and reasoning. Automatic compaction is off by default; enable it explicitly with `"options": { "auto": true }`.

### Runtime architecture

The package includes a pinned Rust sidecar and starts it over line-oriented stdio RPC. Rust owns the compaction threshold policy and stable compaction IDs used by the installed plugin runtime. TypeScript remains the thin OpenCode adapter for hooks, session storage, model/message reads, tool registration and response serialization. `npm run bundle:sidecar` builds the host-platform binary into `dist/sidecar/<platform>-<arch>/`. `npm run bundle:release` is reserved for the release workflow and requires a `linux-x64` runner; the release checks `dist/sidecar/linux-x64/compact-sidecar` and the same path in `npm pack --ignore-scripts`. Published release tags contain Linux x64 only. Build the package locally on macOS or Windows when that platform is required. There is no JavaScript policy fallback.

- `context_usage()` returns the last snapshot of the session and the number of model requests since the plugin started or since the last `compact`.
- From 80% of the window the `context_usage` answer suggests finishing the stage and calling `compact({summary})`. The reminder itself does not compact anything.
- When a model turn becomes idle, automatic compaction queues with `delivery: "queue"` at 55% measured usage and at least 30% growth since the post-compaction baseline, or from zero before the first compaction. It waits only for a running `shell` or `codemode` owned by that same session; descendant work and `subagent` entries are not treated as the parent's work. Unknown usage is never estimated for this decision.
- Manual, idle, stage and native compactions share a per-session guard. A native compaction that overlaps an already queued automatic request makes automatic compaction unavailable for that session; a manual `compact` replaces the text of the existing request and does not enqueue a duplicate.
- `compact_stage({summary})` is an explicit stage signal, not mid-turn compaction. Even if called while the model is working, it stores the checkpoint and waits for the idle hook; it does not interrupt the current model/tool turn. It can compact below the 55% idle threshold only when measured usage is at least `ceil(30% × window)` and growth since the first measurement of this session or after the last completed compaction is at least `ceil(15% × window)`. Compaction is queued with `delivery: "queue"`, and the stage checkpoint becomes its summary, without a separate model request. This growth is a measurable potential-reclaim gate, not a guarantee of the provider's actual token savings.
- The `compact` tool description asks the agent to call it after every completed milestone, when stale tool output piles up and before switching tasks, without waiting for the context to fill up. The `compact_stage` description, present with `auto: true`, presents it as the deferred variant for when the current turn must finish first. The plugin adds nothing to the system prompt, so OpenCode's compaction request reads the conversation from the cache like an ordinary turn. With `auto: true` the plugin sends one synthetic reminder per cycle at 55% usage; it suggests `compact`. Both compaction tools are direct tools. Automatic compaction waits for idle, so native compaction can run first in a long turn.
- If a start event is missing, the controller checks the completed compaction in session history. It only recovers when the reason and time match and no local request is pending.
- `compact({summary})` compacts mid-turn: the request uses `delivery: "steer"` and runs before the model's next response, after the tools of the current step. The `compaction` hook hands OpenCode the agent's text as the finished summary, so there is no separate model request for one. OpenCode keeps recent messages beside the summary according to its own `compaction.keep` setting; in a short session with a single user message it keeps none. The tool answer confirms that the request was queued, not that compaction finished. The plugin never deletes history on disk.
- The hook answers only the plugin's own `compact` and `compact_stage` requests: it checks the ID against the running compaction's record in history. Native and idle compactions still get OpenCode's summary.
- A newer `compact` call replaces the text that is still waiting and does not queue a second request. If the user removed the request from the queue, it is queued again. Text passed while an automatic compaction is waiting becomes its summary.
- `compact({summary, fresh: true})` continues from the summary alone, without the recent messages. Messages sent after the call are still delivered. It changes nothing for `cursor` models whose provider writes the summary itself.
- When a compaction with the agent's text fails or is cancelled, the agent gets a short synthetic message: the summary was not applied and the older context is still there. After a failure the task continues with that message; after three attempts without a completed compaction it waits for the user. A turn the user cancelled stays stopped, and the message arrives with the next prompt.
- The plugin declines OpenCode's background summaries. OpenCode normally writes one from 60,000 tokens before its automatic threshold and later uses it in place of the agent's text, without calling the hook. Declining happens before the model request and costs no tokens; the server log gets a `background compaction failed` warning, at most two per cycle. The price is that native automatic compaction, right at the threshold, waits for its summary to be written.
- Models of the `cursor` provider keep the conversation on their side and normally compact it with their own summary. When the provider announces that it accepts a supplied summary, the agent's text becomes the summary there too, and the next turn starts a new Cursor conversation from it and the recent messages; the order of the two plugins in `opencode.json` does not matter. With an older provider `compact` still runs mid-turn, but Cursor writes the summary and the agent's text, a stage checkpoint included, stays in the session instructions until the next completed compaction.
- `checkpoint` and `compact-auto-stage` entries left in the instructions by earlier versions are removed by the next `compact` or after any completed compaction.
- After a successful stage compaction, the plugin sends one stable-ID synthetic continuation with `delivery: "steer"`. On isolated OpenCode Dev `v0.0.0-dev-1564`, the probe observed the next model request without another CLI or user prompt. The synthetic input is a control continuation, not a new user task, and may not appear as an ordinary stored context message; the probe checks the following model request instead. Its text and description stay generic; the full checkpoint is in the compaction summary, or in the `compact-auto-stage` session instructions entry for `cursor` models. This server behavior is version-dependent and has not been verified on `v0.0.0-dev-1554` in this environment.
- After any compaction, the first measured response establishes a new baseline. A failed automatic request waits for 5% more measured usage before retrying. After three failed attempts, automatic compaction disables itself, while manual `compact` remains available.

Automatic compaction stays off when `auto` is omitted or set to `false`; set `"options": { "auto": true }` to opt in.

## Install

Add a released tag to the `plugins` array in `opencode.json` using the Forgejo SSH remote:

```json
"git+ssh://git@git.eremezov.ru/e.remezov/opencode-compact.git#vX.Y.Z"
```

For example, the plugin object can include options:

```json
{
  "plugins": [
    {
      "package": "git+ssh://git@git.eremezov.ru/e.remezov/opencode-compact.git#vX.Y.Z",
      "options": { "auto": true }
    }
  ]
}
```

OpenCode installs the plugin directly from the pinned git tag. No separate repository checkout is needed.

## Rollback

To roll back, replace the tag in the plugin `package` entry with a previously released tag, for example `v1.0.2`, keeping the same Forgejo SSH URL, then reload OpenCode:

```json
"git+ssh://git@git.eremezov.ru/e.remezov/opencode-compact.git#v1.0.2"
```

OpenCode installs the pinned version on reload. Rollback needs only this versioned reference change and no deletion of plugin files.

## Development

```sh
npm ci
npm run check   # typecheck, bun tests, version check
```

The opt-in local CLI probe defaults to OpenCode Dev `v0.0.0-dev-1554` and a loopback-only synthetic model. It creates sessions in an isolated temporary data directory, checks the exact 30,000-token growth boundary for a 200,000-token window, observes a simulated decrease from 95,030 to 20,030 tokens, and verifies one checkpoint-bearing continuation without a second CLI prompt or duplicate compaction. It also checks queued-message order during compaction. The in-memory Fleet receiver simulator checks payload shape and that a synthetic control payload is not classified as a task assignment. It does not test actual Fleet events, delivery, authentication or end-to-end integration; no Fleet endpoint is configured or contacted. These token counts are synthetic probe measurements, not a promise of real-provider savings. The installed local CLI was `v0.0.0-dev-1564`; `v0.0.0-dev-1554` was not available, so the successful run used the explicit `OPENCODE_EXPECTED_VERSION=v0.0.0-dev-1564` override. The probe is not part of `npm run check`:

The probe also covers `compact` itself: a call mid-turn, a second call while one is pending, a failed and a cancelled compaction, `fresh`, and a session where OpenCode has already started a background summary. These scenarios passed on OpenCode 2.6.7.

The probe also observes runtime `experimental.step`: registration was accepted and nine callbacks exposed `sessionID`, `first` and `messages` on the tested `v0.0.0-dev-1564`. This hook is experimental and absent from the public `@opencode/plugin` 2.5.1 hook types, so its payload and availability are not a stable contract and production code does not rely on it.

```sh
node scripts/probe-compact-auto-local.mjs
```

Use `OPENCODE_CLI` to point to the CLI binary, `OPENCODE_EXPECTED_VERSION` to explicitly allow its reported version instead of the default `v0.0.0-dev-1554`, or `OPENCODE_AUTO_TEST_DIR` to choose the temporary parent directory.

## License

MIT, see [LICENSE](LICENSE).

## Screenshots

![context_usage with the 80% reminder and acknowledgement of a compact request](docs/screenshots/context-usage-compact.png)
