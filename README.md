# opencode-compact

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.
>
> **Дисклеймер.** Это независимый плагин. Он не связан с проектом OpenCode и компанией Anomaly, не одобрен и не поддерживается ими.

[English](#english) · [Русский](#русский)

## English

A tool that lets the agent compact its context at the boundary between work stages, in OpenCode and Rune.

### Source

Reference: [pi-compact](https://github.com/alexshpunt/pi-compact) at revision `3f35defb87c47445c7a0186a215e59f3770cc714`, MIT license, copyright (c) 2026 pi-compact contributors. Session surgery and history deletion are not carried over.

### How it works

On every model request the plugin adds a system line with the local time and UTC offset, the session length, the remaining window and the usage percentage. The numbers come from the last model response, not from the exact size of the request that is about to be sent. Without a measurement it shows `unknown`.

Like OpenCode, it uses the smaller of the non-zero `limit.input` and `limit.context`; if only one is known, that one. Usage counts input tokens, cache reads and writes, output tokens and reasoning. The server also estimates new messages, so auto-compaction may start before the reminder.

- `context_usage()` returns the last snapshot of the session and the number of model requests since the plugin started or since the last `compact`.
- From 80% of the window the line suggests finishing the stage and calling `compact({summary})`. The reminder itself does not compact anything.
- `compact` saves the given checkpoint in the session instructions and requests the regular OpenCode compaction. The tool answer confirms that the request was queued, not that compaction finished. The plugin never deletes history on disk.

### Install

Add a released tag to the `plugins` array in `opencode.json`:

```json
"git+https://github.com/drode1/opencode-compact.git#vX.Y.Z"
```

### Development

```sh
npm ci
npm run check   # typecheck, bun tests, version check
```

### License

MIT, see [LICENSE](LICENSE).

## Русский

Инструмент для сжатия контекста по решению агента на границе этапов работы в OpenCode и Rune.

### Источник

Референс: [pi-compact](https://github.com/alexshpunt/pi-compact) на ревизии `3f35defb87c47445c7a0186a215e59f3770cc714`, лицензия MIT, copyright (c) 2026 pi-compact contributors. В этот проект не переносится функциональность session-surgery или удаление истории.

### Работа в OpenCode

При каждом запросе модели плагин добавляет системную строку: локальное время со смещением UTC, длительность сессии, остаток окна и процент использования. Расчёт опирается на последний ответ модели, а не на точный размер ещё не отправленного запроса. Если измерения нет, выводится `unknown`.

Как и OpenCode, плагин использует меньший из ненулевых лимитов `limit.input` и `limit.context`. Если известен только один лимит, берётся он. В расход входят входные токены, чтение и запись кеша, выходные токены и рассуждение. Сервер дополнительно оценивает новые сообщения, поэтому автосжатие может начаться до напоминания.

- `context_usage()` возвращает последний снимок этой сессии и число запросов модели с запуска плагина или с последнего `compact`.
- При заполнении окна от 80% строка предлагает завершить этап и вызвать `compact({summary})`. Само напоминание не запускает сжатие.
- `compact` сохраняет переданный checkpoint в инструкциях сессии и запрашивает штатное сжатие OpenCode. Ответ инструмента подтверждает постановку запроса, а не окончание сжатия. Историю на диске плагин не удаляет.

### Установка

В массиве `plugins` файла `opencode.json` укажите выпущенный тег:

```json
"git+https://github.com/drode1/opencode-compact.git#vX.Y.Z"
```

### Разработка

```sh
npm ci
npm run check   # typecheck, тесты bun, сверка версий
```

### Лицензия

MIT, см. [LICENSE](LICENSE).

## Screenshots / Скриншоты

![Вывод context_usage с напоминанием при 80% и подтверждение приёма запроса compact](docs/screenshots/context-usage-compact.png)
