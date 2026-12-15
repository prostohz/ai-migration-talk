import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { command } from "../process.js";
import { compilerOptions, tsc, typeMetrics } from "./types.js";

// Код проверки принадлежит кейсу. Собираем его один раз с исходным
// публичным API и запускаем тот же JS в каждой изолированной сборке.
async function compileScenario(runtime: string, run: string, source: string) {
  typeMetrics(new Map([["compatibility.mjs", source]]));
  const input = ".migration-compatibility.mts";
  const output = ".migration-compatibility.mjs";
  if (existsSync(join(runtime, output)))
    throw new Error("Занято имя " + output);
  writeFileSync(join(runtime, input), source, { flag: "wx" });
  await command(
    [
      process.execPath,
      tsc,
      "--strict",
      "--module",
      "NodeNext",
      "--target",
      "ES2022",
      "--types",
      "node",
      "--typeRoots",
      compilerOptions().typeRoots.join(","),
      "--skipLibCheck",
      "--noEmitOnError",
      input,
    ],
    runtime,
    join(run, "compatibility.log"),
  );
  return readFileSync(join(runtime, output), "utf8");
}

function runScenario(runtime: string, program: string) {
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-"], {
    cwd: runtime,
    encoding: "utf8",
    input: program,
    timeout: 30000,
  });
  const result = z.record(z.string(), z.json()).parse(JSON.parse(stdout));
  if (!Object.keys(result).length)
    throw new Error("Нет результатов проверки совместимости.");
  return result;
}

export async function compatibilityChecks(
  caseDir: string,
  runtime: string,
  run: string,
) {
  const suites: { file: string; source: string; program: string }[] = [];
  for (const file of ["compatibility.mts", "compatibility.mjs"]) {
    const path = join(caseDir, file);
    if (!existsSync(path)) continue;
    const source = readFileSync(path, "utf8");
    const program = file.endsWith(".mts")
      ? await compileScenario(runtime, run, source)
      : source;
    writeFileSync(join(run, file), source);
    suites.push({ file, program, source });
  }
  if (!suites.length) return;
  let baseline: Record<string, unknown> | undefined;
  return {
    compare(label: string) {
      const result = Object.fromEntries(
        suites.map(({ file, program }) => [
          file,
          runScenario(runtime, program),
        ]),
      );
      writeFileSync(
        join(run, label + ".compatibility.json"),
        JSON.stringify(result, null, 2),
      );
      if (label === "baseline") baseline = result;
      if (!baseline || !isDeepStrictEqual(baseline, result))
        throw new Error(
          "Изменилось поведение пакета. JS: " +
            JSON.stringify(baseline) +
            "\nТекущая сборка: " +
            JSON.stringify(result),
        );
    },
    evidence() {
      return [
        "Сценарии выполнены на исходном JS. Только .mts дополнительно проверены с публичными типами в strict.",
        ...suites.map(({ file, source }) => file + "\n" + source),
        "Результат JS на Node.js " +
          process.version +
          "\n" +
          JSON.stringify(baseline, null, 2),
      ].join("\n");
    },
  };
}
