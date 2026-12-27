# opencode-compact

Плагин OpenCode Rune на `@opencode/plugin`: строка о заполнении окна в каждом запросе модели, инструменты `context_usage` и `compact`. Поведение для пользователя описано в `README.md`. Под OMP плагин не грузится, для OMP есть отдельный проект `omp-compact`.

## Структура

- `src/index.ts` - точка входа: хуки `context` и `compaction`, инструменты, обновление окон по `model.updated`, cleanup.
- `src/context-usage.ts` - формат ответа `context_usage`, порог напоминания 80%, время и длительность.
- `src/usage-source.ts` - чтение токенов из сохранённых сообщений сессии и окна из реестра моделей. Типы описывают только читаемые поля API.
- `src/supplied-summaries.ts` - договорённость с провайдером, который сжимает разговор сам (Cursor): единственный общий для плагинов объект, `Symbol.for("opencode.host.supplied-summaries")`. Меняй его только вместе с провайдером.
- `tests/` - `bun test`. `plugin.test.ts` запускает плагин с поддельным `ctx` и проверяет инструменты и cleanup.
- `scripts/probe-compact-inbox.ts` - ручная проверка контракта сервера на живом OpenCode (`npm run probe:live`). В `check` не входит и создаёт синтетические сессии.
- `.deploy/` и `.forgejo/workflows/ci.yml` - общий эталон CI плагинов. Меняй их только вместе с эталоном, без локальных отличий.

## Правила кода

- Только публичный API `@opencode/plugin`. Плагин не удаляет и не переписывает историю сессии: `compact` ставит штатное сжатие с `delivery: "steer"`, а хук `compaction` отдаёт текст агента как сводку. Хук отвечает только на собственный запрос плагина. Провайдер `cursor` пишет сводку сам: если он не объявил, что принимает готовую, текст агента лежит в инструкциях сессии.
- Неизмеренное число остаётся `unknown`, его не заменяет оценка.
- Состояние плагина живёт внутри `setup`, без модульных глобальных переменных.
- Bun и `@types/bun` закреплены точной версией в `devDependencies`. Обновляй их вместе и с `package-lock.json`.

## Проверка и выпуск

- `npm run check` - typecheck, тесты и сверка версий. Его же запускает job `validate`.
- Версию вручную не меняй. Job `release` на push в `main` поднимает patch-версию в `package.json`, `package-lock.json` и `.version-bump.json`, ставит тег `vX.Y.Z` и создаёт Forgejo Release.
- OpenCode подключает плагин по тегу: `git+https://github.com/drode1/opencode-compact.git#vX.Y.Z`.
