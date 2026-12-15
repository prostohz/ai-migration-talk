---
theme: default
colorSchema: light
aspectRatio: 16/9
canvasWidth: 980
title: "AI-driven Migration: переносим тысячи строк с JavaScript на TypeScript"
layout: cover
---

# AI-driven Migration:

переносим тысячи строк с JavaScript на TypeScript

<DeckGraph name="migration" />

---

<div class="split">
  <div>
    <h2>Святослав Подмогаев</h2>
    <p class="about-me-role">Developer</p>
    <p class="about-me-experience">15 лет в разработке и управлении</p>
  </div>
  <img class="about-me-photo" src="/speaker-photo.png" alt="Святослав с собакой в парке" />
</div>

---
class: agenda
---

## План доклада

- Зачем мигрировать?
- Какой подход выбрать?
- Как масштабировать миграцию?
- Что за пределами TypeScript?

---
class: migration-goal
---

## Цель миграции

Сделать код проще для понимания и безопаснее для изменений

В [эксперименте с Aider](https://arxiv.org/html/2606.01522v2#S4.F3) агент исправлял ошибку типов по выводу тестов<br>
в **33,5%** попыток, а с проверкой типов — в **52,8%**

---

## Как мигрировали до AI-агентов?

<div class="comparison">
  <div><strong>Вручную</strong>Подбирали типы по вызовам функций</div>
  <div><strong>Кодмодами</strong>Для массовых правок использовали <a href="https://github.com/meta/jscodeshift">jscodeshift</a> и <a href="https://github.com/airbnb/ts-migrate">ts-migrate</a></div>
</div>

---

## Что умеют AI-агенты сегодня?

[Vals Code Migration v1.1](https://www.vals.ai/benchmarks/code-migration-v1-1#difficulty-by-target-language) · 30 консольных утилит · 120 задач

<div class="cli-scores">
  <div><span>Модели</span><span>Средняя доля пройденных тестов</span></div>
  <div><span>GPT-6.3 Astra</span><i style="--score: 89.4%"></i><b>89,4%</b></div>
  <div><span>Claude Sonnet 5.5</span><i style="--score: 82.8%"></i><b>82,8%</b></div>
  <div><span>Claude Fable 5.2</span><i style="--score: 81%"></i><b>81,0%</b></div>
</div>

---

## Две стратегии миграции

<div class="strategies">
  <div>
    <div><strong>One-shot</strong>Весь проект сразу</div>
    <div class="modules" aria-hidden="true"><span>TS</span><span>TS</span><span>TS</span></div>
    <div>Проверка и выпуск целиком</div>
  </div>
  <div>
    <div><strong>Итеративная</strong>По группе модулей</div>
    <div class="modules" aria-hidden="true"><span>TS</span><span class="js">JS</span><span class="js">JS</span></div>
    <div>Проверка и выпуск по частям</div>
  </div>
</div>

---

## One-shot миграция

«Переведи всю библиотеку на TypeScript и сохрани публичный API»

<div class="one-shot-flow">
  <div class="modules"><span class="js">JS</span><span class="js">JS</span><span class="js">JS</span></div>
  <div>
    <strong>Одна задача для AI-агента</strong>
    <svg viewBox="0 0 300 20" aria-hidden="true">
      <path d="M0 10H298M288 1L298 10L288 19" fill="none" stroke="currentColor" stroke-width="3" />
    </svg>
  </div>
  <div class="modules"><span>TS</span><span>TS</span><span>TS</span></div>
  <div>Запускаем тесты<br>на исходном коде</div>
  <div>Проверяем типы<br>и повторяем тесты</div>
</div>

Можно обойтись без смешанной сборки JS и TS

---
class: outline-table
---

## Что усложняет one-shot?

| Фактор | Что оценить |
|---|---|
| **Размер проекта** | Сколько в проекте файлов и строк кода? |
| **Связанность** | Сколько зависимостей между модулями? |
| **Циклы** | Какие модули придётся типизировать вместе? |

В [RepoTransBench](https://nzjohng.github.io/publications/papers/tse2026.pdf#page=12) у успешно перенесённых проектов обычно меньше кода и связей между файлами

---

## Насколько надёжен one-shot?

[Vals Code Migration v1.1](https://www.vals.ai/benchmarks/code-migration-v1-1#behavioral-test-pass-rate-distribution) · GPT-6.3 Astra<br>
120 из 130 задач — перенос утилит (оценочно **5 000 строк кода на задачу**)

<div class="benchmark">
  <div>
    <strong>91,83%</strong>
    Средняя доля пройденных тестов по 40 репозиториям
  </div>
  <div class="thresholds">
    <div><span>Пройдено тестов</span><span>Задач из 130</span></div>
    <div><span>≥ 90%</span><i style="--count: 88"></i><b>88</b></div>
    <div><span>≥ 95%</span><i style="--count: 76"></i><b>76</b></div>
    <div><span>≥ 99%</span><i style="--count: 35"></i><b>35</b></div>
    <div><span>100%</span><i style="--count: 20"></i><b>20</b></div>
  </div>
</div>

---
class: pipeline
---

## Итеративная миграция: Contract-first

**Батч** — файлы, которые переносим и проверяем вместе

<DeckGraph name="pipeline" />

---

## Кто за что отвечает?

<div class="comparison roles">
  <div>
    <strong>Автоматизация</strong>
    <p><b>Планировщик</b> строит граф батчей</p>
    <p><b>Оркестратор</b> распределяет задачи</p>
  </div>
  <div>
    <strong>AI-агенты</strong>
    <p><b>Проектировщик</b> задаёт контракты</p>
    <p><b>Исполнитель</b> переносит код</p>
    <p><b>Ревьюер</b> проверяет контракты и код</p>
  </div>
</div>

**Разработчик** задаёт критерии приёмки и разбирает спорные случаи

---
class: type-contracts
---

## Подготовка к миграции

С первого батча проверяем код в режиме `strict`

<div class="comparison">
  <div><strong>Общая сборка</strong>Проверяем, что JS и TS работают вместе</div>
  <div><strong>Тесты</strong>Фиксируем поведение исходного JS, включая граничные случаи</div>
</div>

Отдельно запрещаем явный `any` и подавление ошибок компилятора

---

## Строим граф зависимостей файлов

<div class="graph-pair">
  <div>
    <p>Каждый узел — файл</p>
    <p><strong>C → A</strong> означает, что <strong>C</strong> импортирует <strong>A</strong></p>
  </div>
  <DeckGraph name="dependency" />
</div>

---

## От файлов к батчам

Кладём цикл **C ↔ D** в один батч — меньше согласований контрактов

<div class="batch-mapping">
  <div><strong>Граф файлов</strong><DeckGraph name="dependency" /></div>
  <div><strong>Граф батчей</strong><DeckGraph name="batches" /></div>
</div>

---
class: outline-table
---

## Как объединяем файлы в батч?

| Правило | Как применяем |
|---|---|
| **Алгоритм Косарайю** | Находим циклы и стараемся их не разрывать |
| **Структура проекта** | По возможности переносим каталоги целиком |
| **Жадная упаковка** | Кладём модуль в первый подходящий батч |

---
src: ./slides/batch-size.md
---

---
src: ./slides/context-rot.md
---

---
class: type-contracts
---

## Первый проход. Проектируем контракты

<div class="contract-map">
  <DeckGraph name="batches" />
  <div><strong>Экспорты батча 3</strong>Описываем API по исходникам, примерам вызовов и тестам</div>
  <div><strong>Импорты батча 3</strong>По декларациям батчей 1 и 2 пишем проверки на TypeScript</div>
</div>

---
class: type-contracts contract-example
---

## Как агент выводит контракт

Батч 3 вызывает функцию `getUser` из батча 1

<div class="comparison">
  <div>
    <strong>Код и тесты батча 1</strong>
    Для <code>42</code> и <code>"42"</code> функция возвращает одного и того же пользователя
  </div>
  <div>
    <strong>Вызовы в батче 3</strong>
    <code>getUser(42)</code>
    <code>getUser("42")</code>
  </div>
</div>

<div class="contract-result">
  <svg viewBox="0 0 868 44" aria-hidden="true">
    <path d="M205 0V14H663V0M434 14V41M426 33L434 41L442 33" fill="none" stroke="currentColor" stroke-width="2.5" />
  </svg>
  <strong>Контракт батча 1</strong>
  <code>getUser(id: <b>number | string</b>)</code>
</div>

---

## Как оркестратор согласует контракты?

**TypeScript** проверяет декларации и примеры вызовов<br>
**Независимый AI-ревьюер** сверяет контракт с исходным JS и тестами

<DeckGraph name="agreement" />

После исправлений **оркестратор** снова запускает проверку типов и ревью

---

## В каком порядке проектируем контракты?

Батч 3 ждёт одобрения контрактов батчей 1 и 2

<DeckGraph name="batchOrder" />

Батчи одного цикла проектируем вместе.<br>
Внешние потребители ждут одобрения всей группы

---

## Второй проход. Переносим реализацию

<div class="comparison">
  <div><strong>Исполнитель</strong>Переносит код батча на TypeScript по согласованным контрактам</div>
  <div><strong>Оркестратор</strong>Проверяет типы экспортов и вызовов, запускает тесты</div>
</div>

---

## Переносим реализацию параллельно

После согласования контрактов батчи можно переносить параллельно

<DeckGraph name="parallelBatches" />

---
class: type-contracts
---

## AI-ревью

Запускаем ревью в новом контексте, без истории сессии исполнителя

<div class="comparison">
  <div><strong>Поведение</strong>Совпадают ли результаты, ошибки и побочные эффекты в JS и TS?</div>
  <div><strong>Типы</strong>Совместим ли контракт с вызовами? Какие ошибки скрывает <code>any</code>?</div>
</div>

---

## Как принимаем реализацию?

<DeckGraph name="acceptance" />

Если попытки исчерпаны, разработчик уточняет критерии приёмки

---
class: migration-finish type-contracts
---

## Когда миграция завершена?

- Все модули из плана переведены на TypeScript
- Чистая сборка проходит `strict` без временных исключений
- Все тесты дают те же результаты, что и на JS
- Прежние вызовы публичного API проходят проверку типов без правок

<DeckGraph name="migration" />

---
class: outline-table
---

## AI-миграции за пределами TypeScript

| Проект и языки | Как применяли AI |
|---|---|
| **[Bun](https://bun.com/blog/bun-in-rust)**<br>Zig → Rust | Код каждого исполнителя проверяли как минимум два независимых AI-ревьюера |
| **[Uber](https://blog.jetbrains.com/kotlin/2025/11/scaling-kotlin-adoption-across-your-organization/)**<br>Java → Kotlin | LLM предлагала правила переноса, а конвертер применял их к коду Android-приложений |
| **[Ladybird](https://ladybird.org/posts/adopting-rust/)**<br>C++ → Rust | Агенты помогли перенести часть JS-движка. На реальных сайтах сверяли байткод обеих версий |

---

<script setup>
import { QrcodeSvg } from 'qrcode.vue'

const telegramUrl = 'https://t.me/partderiv/23'
</script>

<div class="split">
  <div>
    <h2>Материалы в Telegram</h2>
    <a :href="telegramUrl">t.me/partderiv/23</a>
  </div>
  <a :href="telegramUrl" class="qr" aria-label="Открыть материалы доклада в Telegram">
    <QrcodeSvg :value="telegramUrl" :size="350" :margin="4" level="M" foreground="var(--heading)" background="var(--paper)" />
  </a>
</div>
