# opencode-compact

Плагин OpenCode на `@opencode/plugin`: строка о заполнении окна в каждом запросе модели, инструменты `context_usage` и `compact`. Поведение для пользователя описано в `README.md`. Под OMP плагин не грузится, для OMP есть отдельный проект `omp-compact`.

## Структура

- `src/index.ts` - точка входа: хуки `context` и `compaction`, инструменты, обновление окон по `model.updated`, cleanup.
- `src/context-usage.ts` - формат ответа `context_usage`, порог напоминания 80%, время и длительность.
- `src/sidecar.ts` - тонкий line-oriented stdio RPC-адаптер к упакованному Rust sidecar.
- `rust/compact-core/` - Rust policy и генерация стабильных ID; `src/auto-controller.ts` вызывает их через sidecar.
- `src/usage-source.ts` - чтение токенов из сохранённых сообщений сессии и окна из реестра моделей. Типы описывают только читаемые поля API.
- `src/supplied-summaries.ts` - договорённость с провайдером, который сжимает разговор сам (Cursor): единственный общий для плагинов объект, `Symbol.for("opencode.host.supplied-summaries")`. Меняй его только вместе с провайдером.
- `tests/` - `bun test`. `plugin.test.ts` запускает плагин с поддельным `ctx` и проверяет инструменты и cleanup.
- `scripts/probe-compact-inbox.ts` - ручная проверка контракта сервера на живом OpenCode (`npm run probe:live`). В `check` не входит и создаёт синтетические сессии.
- `.deploy/` и `.forgejo/workflows/ci.yml` - общий эталон CI плагинов. Меняй их только вместе с эталоном, без локальных отличий.

Основной репозиторий - Forgejo `e.remezov/opencode-compact` (`origin`). GitHub `drode1/opencode-compact` - зеркало, напрямую в него не отправляй.

## Правила кода

- Только публичный API `@opencode/plugin`. Плагин не удаляет и не переписывает историю сессии: `compact` ставит штатное сжатие с `delivery: "steer"`, а хук `compaction` отдаёт текст агента как сводку. Хук отвечает только на собственный запрос плагина. Провайдер `cursor` пишет сводку сам: если он не объявил, что принимает готовую, текст агента лежит в инструкциях сессии.
- Неизмеренное число остаётся `unknown`, его не заменяет оценка.
- Состояние плагина живёт внутри `setup`, без модульных глобальных переменных.
- Пороговая политика и генерация ID выполняются в Rust sidecar. TypeScript оставляет только host callbacks, Storage, сериализацию и регистрацию инструментов.
- Для локальной проверки сначала собери sidecar командой `npm run bundle:sidecar`; JavaScript fallback на policy не используется.
- Bun и `@types/bun` закреплены точной версией в `devDependencies`. Обновляй их вместе и с `package-lock.json`.

## Проверка и выпуск

- `npm run check` - typecheck, тесты и сверка версий. Его же запускает job `validate`.
- Версию вручную не меняй. Job `release` из `.forgejo/workflows/ci.yml` на push в `main` поднимает patch-версию в `package.json`, `package-lock.json` и `.version-bump.json`, ставит тег `vX.Y.Z` и создаёт релиз Forgejo. На GitHub релиз по тегу из зеркала публикует `github-release.yml`.
- OpenCode подключает плагин по тегу: `git+ssh://git@github.com/drode1/opencode-compact.git#vX.Y.Z`.

## Политика версий

Версии следуют Semantic Versioning (`MAJOR.MINOR.PATCH`):

- PATCH - исправления ошибок и обратно совместимые корректировки.
- MINOR - обратно совместимые функции и дополнения.
- MAJOR - ломающие изменения, несовместимые миграции, полная переделка и крупные функции, которые таковыми назначил оператор. Это действует и для версий `0.x`.
- Изменения только документации или внутренних тестов не меняют версию, если политика репозитория не говорит иного. Заголовок последнего коммита такого push в `main` заканчивай `[skip ci]`, иначе job `release` выпустит patch-версию.

Перед каждым выпуском:

1. Определи уровень (PATCH, MINOR или MAJOR) по всем изменениям с прошлого тега и запиши выбор с причиной в задаче.
2. Проверь, что авторитетная версия в `.version-bump.json`, версии в `package.json` и `package-lock.json` и метаданные выпуска соответствуют выбранному уровню, а тег, версия пакета и версия GitHub Release совпадают.
3. Укажи выбранный уровень и причину в заметках выпуска. GitHub Release получает автоматические заметки, поэтому после его создания допиши их в описание на GitHub.

Как это сочетается с job `release`:

- PATCH: версию вручную не меняй, job поднимет её сам.
- MINOR и MAJOR - единственное исключение из правила «Версию вручную не меняй»: до push в `main` задай новую версию командой `npm run version:bump -- X.Y.Z` (для MINOR `X.(Y+1).0`, для MAJOR `(X+1).0.0`), проверь `npm run check` и закоммить изменённые манифесты без `[skip ci]`. Если тега `vX.Y.Z` ещё нет, job выпускает именно эту версию без дополнительного patch-инкремента.

## Sidecar в теге

OpenCode ставит плагин из Git без сборки, поэтому тег должен содержать `dist/sidecar/darwin-arm64` и `dist/sidecar/linux-x64`. После любой правки в `rust/` запустите на Mac `node .deploy/tag-sidecars.mjs build` и закоммитьте подготовленные файлы. Выпуск останавливается на `node .deploy/tag-sidecars.mjs check`, если файла нет или он старше исходников Rust.

Не добавляй в `package.json` скрипты `build`, `prepare`, `prepack`, `install`, `preinstall`, `postinstall`: при установке из Git npm тогда запускает вложенный `npm install`, а OpenCode его не выполняет и не загружает плагин.
