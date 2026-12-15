import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { initCase, loadCases } from "../cases.js";
import { runMigration } from "./pipeline.js";
import { migrationReport } from "./report.js";

const usage =
  "npm run migrate -- <кейс> [--resume run-…] [--verify | --redo batch-N [--redesign] [--feedback текст]] [--no-publish] [--limit N] [--jobs 2] [--attempts 3] [--max-lines N]\nnpm run migrate -- <кейс> --report run-…";

function positive(value: string) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1)
    throw new Error(`Ожидается положительное целое: ${value}`);
  return n;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      jobs: { type: "string", default: "2" },
      attempts: { type: "string", default: "3" },
      "max-lines": { type: "string" },
      verify: { type: "boolean" },
      "no-publish": { type: "boolean" },
      report: { type: "string" },
      resume: { type: "string" },
      redo: { type: "string" },
      redesign: { type: "boolean" },
      feedback: { type: "string" },
      limit: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const root = process.cwd();
  const cases = loadCases(root);
  const help = usage + "\nКейсы: " + cases.map((item) => item.id).join(", ");
  if (values.help) return console.log(help);
  const [name] = positionals;
  const config = cases.find(
    (item) => name === item.id || name === item.directory,
  );
  if (!config || positionals.length !== 1) throw new Error(help);
  const runsDir = join(root, ".work", "migrations", config.id);
  if (values.report !== undefined) {
    if (
      values.verify ||
      values["no-publish"] ||
      values.resume ||
      values.redo ||
      values.redesign ||
      values.feedback ||
      values.limit ||
      values["max-lines"]
    )
      throw new Error("--report используется отдельно от миграции.");
    return console.log(migrationReport(runsDir, values.report));
  }
  const jobs = positive(values.jobs);
  const maxAttempts = positive(values.attempts);
  const maxLines =
    values["max-lines"] === undefined
      ? undefined
      : positive(values["max-lines"]);
  try {
    const caseDir = join(root, "cases", config.directory);
    initCase(caseDir, config);
    const result = await runMigration({
      config,
      caseDir,
      runsDir,
      jobs,
      maxAttempts,
      maxLines,
      verify: values.verify,
      noPublish: values["no-publish"],
      resume: values.resume,
      redo: values.redo,
      redesign: values.redesign,
      feedback: values.feedback,
      limit: values.limit === undefined ? undefined : positive(values.limit),
    });
    if (result.paused) {
      console.log(
        `Пауза. Принято партий: ${result.batches}. Для продолжения: npm run migrate -- ${config.id} --resume ${basename(result.run)}`,
      );
      return;
    }
    if (result.partial)
      console.log("Проверена смешанная сборка без публикации.");
    else if (result.noPublish && !values.verify)
      console.log(`Результат без публикации: ${join(result.run, "accepted")}`);
    console.log(
      `${config.name} — проверено файлов: ${result.files}. Партий: ${result.batches}.`,
    );
  } catch (error) {
    console.error(
      `${config.name}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
