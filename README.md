# AI-driven Migration: переносим тысячи строк с JavaScript на TypeScript

## Доклад

**[Слайды (PDF)](presentation/build/deck.pdf)** · [Исходники слайдов](presentation/slides.md) · [Запуск презентации](presentation/README.md#запуск)

Как разделить проект на части, распределить работу между AI-агентами и проверить, что после миграции код ведёт себя по-прежнему?

## Пример с Axios

[Исходники Axios 1.21.0](https://github.com/axios/axios/tree/aa54a5e1e0e50cd1a2561b854ae5490ff589d065) · [Код на TypeScript](cases/10000-loc/target/) · [Результаты проверки](cases/10000-loc/results.md) · [Как повторить миграцию](cases/10000-loc/)

Запустите карту зависимостей из корня репозитория. Понадобятся Git, Node.js и npm.

```sh
npm ci
npm run viewer
```

Откройте адрес из терминала. На вкладке «Партии» видно, как [планировщик](src/planner/) разделил 73 файла на 16 батчей.

Для проверки без AI-агентов запустите `npm run migrate -- axios --verify` в отдельном терминале. [Пайплайн](src/migration/) сравнит результаты тестов JS и TS.

<details>
<summary>Объём примера — 9 591 строка JavaScript</summary>

В файлах `index.js` и `lib/**/*.js` из [case.json](cases/10000-loc/case.json) считали все физические строки, включая пустые строки, комментарии и последнюю строку без перевода строки.

</details>
