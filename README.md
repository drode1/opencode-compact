# opencode-compact

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.

A tool that lets the agent compact its context at the boundary between work stages, in OpenCode and Rune.

## Source

Reference: [pi-compact](https://github.com/alexshpunt/pi-compact) at revision `3f35defb87c47445c7a0186a215e59f3770cc714`, MIT license, copyright (c) 2026 pi-compact contributors. Session surgery and history deletion are not carried over.

## How it works

On every model request the plugin adds a system line with the local time and UTC offset, the session length, the remaining window and the usage percentage. The numbers come from the last model response, not from the exact size of the request that is about to be sent. Without a measurement it shows `unknown`.

Like OpenCode, it uses the smaller of the non-zero `limit.input` and `limit.context`; if only one is known, that one. Usage counts input tokens, cache reads and writes, output tokens and reasoning. The server also estimates new messages, so auto-compaction may start before the reminder.

- `context_usage()` returns the last snapshot of the session and the number of model requests since the plugin started or since the last `compact`.
- From 80% of the window the line suggests finishing the stage and calling `compact({summary})`. The reminder itself does not compact anything.
- `compact` saves the given checkpoint in the session instructions and requests the regular OpenCode compaction. The tool answer confirms that the request was queued, not that compaction finished. The plugin never deletes history on disk.

## Install

Add a released tag to the `plugins` array in `opencode.json`:

```json
"git+https://github.com/drode1/opencode-compact.git#vX.Y.Z"
```

## Development

```sh
npm ci
npm run check   # typecheck, bun tests, version check
```

## License

MIT, see [LICENSE](LICENSE).

## Screenshots

![context_usage with the 80% reminder and acknowledgement of a compact request](docs/screenshots/context-usage-compact.png)
