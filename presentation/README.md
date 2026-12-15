# Миграция с JavaScript на TypeScript с помощью AI-агентов

[Исходники слайдов](slides.md) · [PDF](build/deck.pdf)

29 слайдов. На слайдах 4–10 сравниваем стратегии миграции. На слайдах 11–18 распределяем роли, группируем файлы и объясняем, [как ограничиваем размер батча](slides/batch-size.md) и [почему это важно](slides/context-rot.md). На слайдах 19–22 согласуем контракты модулей с требованиями потребителей. На слайдах 23–27 переносим реализации параллельно, проверяем изменения и оцениваем готовность проекта. На слайде 28 разбираем примеры Bun, Uber и Ladybird.

## Запуск

Node.js 24.11+ в ветке 24 LTS или Node.js 26. Команды запускаются из корня репозитория.

```sh
npm --prefix presentation ci
npm --prefix presentation exec -- playwright install chromium
npm --prefix presentation run dev
```

Экспорт в `build/deck.pdf`.

```sh
npm --prefix presentation run pdf
```
