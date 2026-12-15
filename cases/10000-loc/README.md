# Перенос Axios 1.21.0 на TypeScript

[Исходный JavaScript](https://github.com/axios/axios/tree/aa54a5e1e0e50cd1a2561b854ae5490ff589d065) · [Код на TypeScript](target/) · [Результаты миграции](results.md)

Агенты перенесли 73 файла в 16 батчах без ручных правок реализации и типов. Результаты 3 124 тестов и 12 дополнительных сценариев совпали у JS и TS, включая падения на исходном JavaScript.

Выполняйте команды из корня репозитория. Понадобятся Git, Node.js и npm. Для проверки использовали Node.js 24.22.2.

```sh
npm ci
```

## Карта зависимостей

```sh
npm run viewer
```

Откройте [localhost:4173](http://localhost:4173). На карте можно посмотреть импорты файлов и каталогов, на вкладке «Партии» — зависимости между батчами. Чтобы увидеть прямые связи, выберите узел на карте или найдите его через поиск.

Команды `npm run viewer`, `npm test` и `npm run migrate` при первом запуске загружают закреплённую версию Axios в `cases/10000-loc/source/`. Для отдельной загрузки выполните `npm run cases:init`.

## Проверка без AI-агентов

```sh
npm test
VITEST_MAX_WORKERS=4 npm run migrate -- axios --verify
```

Первая команда запускает [тесты инструмента](../../tests/). Вторая собирает исходную версию Axios и версию из `target/`, запускает тесты и сравнивает результаты. Для отчёта подставьте имя каталога из строки «Журнал миграции» вместо `run-XXXXXX`.

```sh
npm run --silent migrate -- axios --report run-XXXXXX
```

## Повторная миграция с AI-агентами

Для нового переноса нужен авторизованный Codex CLI. Запуск расходует токены. Флаг `--no-publish` сохраняет результат в отдельном каталоге прогона и оставляет `target/` без изменений.

```sh
VITEST_MAX_WORKERS=4 MIGRATION_MODEL=gpt-6.3-astra MIGRATION_EFFORT=medium npm run migrate -- axios --jobs 4 --attempts 8 --no-publish
```

[Устройство пайплайна, параметры запуска и продолжение миграции](../../src/migration/)

[Лицензия Axios (MIT)](target/LICENSE) · © Matt Zabriskie & Collaborators
