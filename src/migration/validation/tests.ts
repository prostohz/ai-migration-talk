import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { command, CommandError } from "../process.js";

export class OutcomeMismatch extends Error {}

function loadResults(run: string, label: string): string[] {
  return readFileSync(join(run, label + ".tests.jsonl"), "utf8")
    .trimEnd()
    .split("\n");
}

// Можно повторить только переход passed ↔ failed для того же сценария.
// Смена набора, пропусков или причин ошибки всегда блокирует публикацию.
function changedOutcomes(original: string[], results: string[]) {
  if (original.length !== results.length) return false;
  return results.every((row, i) => {
    if (row === original[i]) return true;
    const a = JSON.parse(original[i]);
    const b = JSON.parse(row);
    return (
      a.name === b.name &&
      a.status !== b.status &&
      a.status !== "skipped" &&
      b.status !== "skipped"
    );
  });
}

const reportSchema = z
  .array(
    z.object({
      name: z.string().min(1),
      status: z.enum(["passed", "failed", "skipped"]),
      errors: z.array(z.string()),
    }),
  )
  .nonempty();

export function testResults(report: unknown, exitCode: number) {
  const cases = reportSchema.parse(report);
  const failures = cases.filter((t) => t.status === "failed");
  if (
    !cases.some((t) => t.status === "passed") ||
    failures.some((t) => !t.errors.length) ||
    exitCode !== Number(failures.length > 0)
  )
    throw new Error("Неполный отчёт Vitest или ошибка процесса.");
  return {
    failures: failures.length,
    // Vitest сохраняет ошибки промежуточных попыток даже при итоговом passed.
    recovered: cases.filter((t) => t.status === "passed" && t.errors.length),
    results: cases
      .map(({ name, status, errors }) =>
        JSON.stringify({
          name,
          status,
          errors: status === "failed" ? errors : [],
        }),
      )
      .sort(),
  };
}

export async function compareVitest(
  runtime: string,
  argv: string[],
  run: string,
  label: string,
  log: string,
) {
  const report = join(runtime, ".migration-tests.json");
  rmSync(report, { force: true });
  const reporter = fileURLToPath(
    new URL("./vitest-reporter.js", import.meta.url),
  );
  let exitCode = 0;
  try {
    await command(
      [...argv, "--reporter=default", "--reporter=" + reporter],
      runtime,
      log,
    );
  } catch (error) {
    if (!(error instanceof CommandError) || error.code !== 1) throw error;
    exitCode = error.code;
  }
  if (!existsSync(report))
    throw new Error(`Vitest не сформировал полный отчёт. Журнал: ${log}`);
  const { failures, results, recovered } = testResults(
    JSON.parse(readFileSync(report, "utf8")),
    exitCode,
  );
  writeFileSync(join(run, label + ".tests.jsonl"), results.join("\n") + "\n");
  if (recovered.length)
    writeFileSync(
      join(run, label + ".retries.json"),
      JSON.stringify(recovered, null, 2),
    );
  console.log(
    `${label} · Vitest: ${results.length}, из них упало ${failures}. Журнал: ${log}`,
  );
  if (label === "baseline") return;
  const original = loadResults(run, "baseline");
  if (label === "baseline-repeat") {
    if (!changedOutcomes(original, results))
      throw new Error(
        "Повтор исходного JS изменил набор тестов, пропуски или причину ошибки.",
      );
    // Исходник должен воспроизвести каждое падение первой TS-сборки.
    // Сохраняем кратность тестов даже при совпадающих полных именах.
    for (const [i, row] of loadResults(run, "final").entries()) {
      if (
        JSON.parse(row).status === "failed" &&
        row !== original[i] &&
        row !== results[i]
      )
        throw new Error("Падение TS не воспроизвелось на исходном JS: " + row);
    }
    return;
  }
  const reference =
    label === "final-repeat" ? loadResults(run, "baseline-repeat") : original;
  const index = results.findIndex((item, i) => item !== reference[i]);
  if (index !== -1 || results.length !== reference.length) {
    const i = index < 0 ? results.length : index;
    const Mismatch =
      label === "final" && changedOutcomes(reference, results)
        ? OutcomeMismatch
        : Error;
    throw new Mismatch(
      `Сценарии Vitest расходятся с исходным JS. Журнал: ${log}\nJS: ${reference[i]}\nTS: ${results[i]}`,
    );
  }
}
