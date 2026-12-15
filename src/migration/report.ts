import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readPlan } from "./plan.js";
import { readSnapshot } from "./checkpoints.js";
import { typeMetrics } from "./validation/types.js";
import { readSources } from "./workspace.js";

const eventSchema = z.object({
  time: z.string(),
  batch: z.string().optional(),
  status: z.string(),
});

function lines(file: string) {
  return existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];
}

function readRun(root: string, id: string) {
  if (!/^run-[a-zA-Z0-9]+$/.test(id))
    throw new Error("Нужно имя прогона run-…");
  const dir = join(root, id);
  const file = join(dir, "plan.json");
  const plan = readPlan(file);
  const events = lines(join(dir, "events.jsonl")).map((row) =>
    eventSchema.parse(JSON.parse(row)),
  );
  // Старые планы не записывали момент начала. Время создания файла даёт оценку.
  const start = plan.startedAt
    ? Date.parse(plan.startedAt)
    : statSync(file).birthtimeMs;
  const last = events.at(-1);
  const seconds = last ? Math.max(0, Date.parse(last.time) - start) / 1000 : 0;
  return { id, dir, ...plan, events, seconds };
}

export function migrationReport(root: string, id: string) {
  const latest = readRun(root, id);
  const chain = [latest];
  const seen = new Set([id]);
  for (let parent = latest.resume; parent;) {
    if (seen.has(parent)) throw new Error("Цикл в истории прогонов.");
    const prev = readRun(root, parent);
    if (
      prev.config.commit !== latest.config.commit ||
      JSON.stringify(prev.plan) !== JSON.stringify(latest.plan)
    )
      throw new Error("В истории сменились коммит или план.");
    chain.unshift(prev);
    seen.add(parent);
    parent = prev.resume;
  }
  const counts = new Map<string, number>();
  const rows: string[] = [];
  let attempts = 0,
    reviews = 0,
    seconds = 0;
  for (const run of chain) {
    let workers = 0,
      checks = 0,
      accepted = 0;
    for (const event of run.events) {
      if (event.batch && event.status === "migrate") {
        workers++;
        counts.set(event.batch, (counts.get(event.batch) ?? 0) + 1);
      }
      if (event.status === "review") checks++;
      if (event.status === "accepted") accepted++;
    }
    attempts += workers;
    reviews += checks;
    seconds += run.seconds;
    const last = run.events.at(-1);
    rows.push(
      `| ${run.id} | ${run.redo ?? "—"} | ${workers} | ${checks} | ${accepted} | ${Math.round(run.seconds)} | ${last?.status ?? "—"} |`,
    );
  }
  const batches = latest.plan.batches;
  const verifiedTarget =
    latest.verify &&
    !latest.resume &&
    latest.events.at(-1)?.status === "completed";
  // Учитываем только последнее состояние. Повторная приёмка после --redo не удваивает объём.
  const files = new Map<string, string>();
  let done = 0,
    loc = 0,
    firstTry = 0;
  for (const b of batches) {
    if (verifiedTarget) {
      for (const [path, code] of readSources(
        join(latest.dir, "runtime"),
        b.files,
      ))
        files.set(path, code);
    } else {
      const file = join(latest.dir, "state", b.id + ".json");
      if (!existsSync(file)) continue;
      const snapshot = readSnapshot(file);
      if (!snapshot.accepted) continue;
      for (const [path, code] of snapshot.files) files.set(path, code);
    }
    if (counts.get(b.id) === 1) firstTry++;
    done++;
    loc += b.lines;
  }
  const events = chain.flatMap((run) => run.events);
  const designs = events.filter((e) => e.status === "design").length;
  const contractReviews = events.filter(
    (e) => e.status === "contract_review",
  ).length;
  const changes = events.filter(
    (e) => e.status === "contract_changes_required",
  ).length;
  const conflicts = events.filter(
    (e) => e.status === "contract_conflict",
  ).length;
  const output = [
    `# ${latest.config.name} · ${latest.config.commit.slice(0, 8)}`,
    "",
  ];
  if (designs)
    output.push(
      `Попыток проектирования контрактов — ${designs}, возвратов на согласование — ${conflicts}.`,
      "",
    );
  if (contractReviews)
    output.push(
      `Ревью контрактов — ${contractReviews}, возвратов на исправление — ${changes}.`,
      "",
    );
  const diagnoses = events.filter((e) => e.status === "diagnose").length;
  const reopened = events.filter(
    (e) => e.status === "contract_reopened",
  ).length;
  const rechecks = events.filter((e) => e.status === "recheck_required").length;
  if (diagnoses || reopened)
    output.push(
      `Разборов отклонённых реализаций — ${diagnoses}, пересмотров контрактов партий — ${reopened}, повторных проверок зависимых партий — ${rechecks}.`,
      "",
    );
  if (counts.size || files.size) {
    const metrics = typeMetrics(files);
    const slow = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3);
    output.push(
      `${verifiedTarget ? "Проверено" : "Принято"} партий ${done}/${batches.length}, файлов ${files.size}/${batches.flatMap((b) => b.files).length}, строк JS ${loc}/${batches.reduce((s, b) => s + b.lines, 0)}. Лимит партии — ${latest.maxLines} строк.`,
      `В TS явных any — ${metrics.explicitAny}, утверждений типа — ${metrics.assertions}, операторов ! — ${metrics.nonNull}. Двойных приведений через unknown — ${metrics.throughUnknown}.`,
      "",
    );
    if (slow.length)
      output.push(
        `Из принятых партий с одной попыткой переноса — ${firstTry}. Больше всего попыток потребовали ${slow.map(([name, n]) => name + " (" + n + ")").join(", ")}.`,
        "",
      );
  }
  output.push(
    `Запусков — ${chain.length}, попыток переноса — ${attempts}, ревью — ${reviews}. Суммарно около ${Math.round(seconds)} с до последних событий, включая ожидание сервиса.`,
    "",
    "| Прогон | Повтор | Попытки | Ревью | Принято за запуск | Секунды | Последнее событие |",
    "|---|---|---:|---:|---:|---:|---|",
    ...rows,
  );
  for (const label of [
    "baseline",
    "final",
    "baseline-repeat",
    "final-repeat",
  ]) {
    const results = lines(join(latest.dir, label + ".tests.jsonl"));
    if (!results.length) continue;
    const states = results.map((s) => JSON.parse(s).status);
    output.push(
      "",
      `Vitest ${label} — всего ${states.length}, прошло ${states.filter((v) => v === "passed").length}, упало ${states.filter((v) => v === "failed").length}, пропущено ${states.filter((v) => v === "skipped").length}.`,
    );
  }
  return output.join("\n");
}
