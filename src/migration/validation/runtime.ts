import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { CaseConfig } from "../../cases.js";
import { checkImplementation } from "../contracts/compiler.js";
import type { Agreement } from "../contracts/validation.js";
import type { Sources } from "../orchestrator.js";
import { command, serialized, withTestLock } from "../process.js";
import { resetRuntime, writeSources } from "../workspace.js";
import { compareVitest, OutcomeMismatch } from "./tests.js";
import {
  declarationPath,
  tsc,
  tsPath,
  typeMetrics,
  writeConfig,
} from "./types.js";

function stageTypes(runtime: string, files: Sources, agreement?: Agreement) {
  writeSources(runtime, files);
  const modes = new Map<string, number>();
  for (const file of files.keys()) {
    const original = join(runtime, file);
    modes.set(file, statSync(original).mode);
    rmSync(original);
  }
  // До переноса зависимости tsc читает её согласованный контракт.
  // Тесты по-прежнему выполняют исходный JS этой зависимости.
  const temporary = new Map<string, Buffer | undefined>();
  for (const [file, text] of agreement?.declarations ?? []) {
    if (files.has(file)) continue;
    const path = join(runtime, declarationPath(file));
    temporary.set(path, existsSync(path) ? readFileSync(path) : undefined);
    writeFileSync(path, text);
  }

  return (outDir: string) => {
    for (const [path, original] of temporary) {
      if (original) writeFileSync(path, original);
      else rmSync(path);
    }
    for (const [file, mode] of modes) {
      copyFileSync(join(outDir, file), join(runtime, file));
      chmodSync(join(runtime, file), mode);
      rmSync(join(runtime, tsPath(file)));
    }
  };
}

interface Runtime {
  runtime: string;
  preparedTree: string;
  config: CaseConfig;
  run: string;
  compare?(label: string): void;
  checkContracts: (runtime: string, files: Sources) => void;
}

function compiler({ runtime, run, config, checkContracts }: Runtime) {
  const outDir = join(run, "compiled");
  const inspected = new Map<string, string>();
  return async (
    files: Sources,
    log: string,
    final: boolean,
    agreement?: Agreement,
  ) => {
    if (final) {
      // Финальную сборку всегда выполняем с нуля, независимо от кэша tsc.
      rmSync(outDir, { recursive: true, force: true });
      writeFileSync(
        join(run, "types.json"),
        JSON.stringify(typeMetrics(files), null, 2),
      );
    } else {
      const changes = new Map(
        [...files].filter(([file, text]) => inspected.get(file) !== text),
      );
      typeMetrics(changes);
      for (const [file, text] of changes) inspected.set(file, text);
    }

    const installCompiled = stageTypes(runtime, files, agreement);
    writeConfig(runtime, files.keys(), outDir, config.declarations);
    await command(
      [
        process.execPath,
        tsc,
        "-p",
        "tsconfig.migration.json",
        ...(final
          ? []
          : [
              "--incremental",
              "--tsBuildInfoFile",
              join(outDir, "migration.tsbuildinfo"),
            ]),
        "--pretty",
        "false",
      ],
      runtime,
      log,
    );
    if (!config.declarations) checkContracts(runtime, files);
    if (agreement) checkImplementation(runtime, files, agreement);

    installCompiled(outDir);
  };
}

export function runtimeChecks(options: Runtime) {
  const { runtime, preparedTree, config, run } = options;
  const enqueue = serialized();
  const compile = compiler(options);
  return (files: Sources, label: string, agreement?: Agreement) =>
    enqueue(async () => {
      const log = join(run, label + ".log");
      const final = label === "final" || label === "final-repeat";
      await resetRuntime(runtime, preparedTree, log);
      if (files.size) await compile(files, log, final, agreement);
      options.compare?.(label);
      if (config.batchTest) {
        await command(config.batchTest, runtime, log);
        if (!final && label !== "baseline" && label !== "baseline-repeat")
          return;
      }
      await withTestLock(dirname(run), async () => {
        if (config.build) await command(config.build, runtime, log);
        if (config.compareTests)
          await compareVitest(runtime, config.test, run, label, log);
        else await command(config.test, runtime, log);
      });
    });
}

export async function verifyFinal(
  check: (files: Sources, label: string) => Promise<void>,
  accepted: Sources,
  record: (event: { status: string; detail?: string }) => void,
) {
  try {
    await check(accepted, "final");
  } catch (error) {
    if (!(error instanceof OutcomeMismatch)) throw error;
    record({ status: "comparison_repeat", detail: error.message });
    console.log(
      "Результаты Vitest различаются. Однократно перепроверяю JS и TS на чистых сборках.",
    );
    await check(new Map(), "baseline-repeat");
    await check(accepted, "final-repeat");
    record({ status: "matched_after_repeat" });
  }
}
