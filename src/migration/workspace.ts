import { execFileSync } from "node:child_process";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tsPath } from "./validation/types.js";
import { command } from "./process.js";
import type { Sources } from "./orchestrator.js";
import type { CaseConfig } from "../cases.js";

export function writeSources(root: string, files: Sources) {
  for (const [file, content] of files) {
    const path = join(root, tsPath(file));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

export function readSources(root: string, files: string[]): Sources {
  const sources = new Map<string, string>();
  for (const file of files) {
    const path = join(root, tsPath(file));
    if (
      !lstatSync(path).isFile() ||
      realpathSync(path) !== join(realpathSync(root), tsPath(file))
    ) {
      throw new Error(`Ожидается обычный файл: ${path}`);
    }
    sources.set(file, readFileSync(path, "utf8"));
  }
  return sources;
}

export async function checkout(
  source: string,
  commit: string,
  cwd: string,
  log: string,
) {
  await command(
    [
      "git",
      "clone",
      "--quiet",
      "--no-hardlinks",
      "--no-checkout",
      "--",
      source,
      cwd,
    ],
    dirname(cwd),
    log,
  );
  await command(["git", "checkout", "--quiet", "--detach", commit], cwd, log);
}

export async function prepareRuntime(
  runtime: string,
  config: CaseConfig,
  run: string,
) {
  const log = join(run, "setup.log");
  for (const step of config.setup) await command(step, runtime, log);
  if (config.typePackages?.length) {
    // npm не должен пересчитать дерево зависимостей исходного пакета.
    const extra = join(run, "type-packages");
    mkdirSync(extra);
    await command(
      [
        "npm",
        "install",
        "--prefix",
        extra,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-save",
        ...config.typePackages,
      ],
      extra,
      log,
    );
    for (const spec of config.typePackages) {
      const name = spec.slice(0, spec.lastIndexOf("@"));
      cpSync(
        join(extra, "node_modules", name),
        join(runtime, "node_modules", name),
        { recursive: true, force: false, errorOnExist: true },
      );
    }
  }
  // Запоминаем в служебном клоне и сгенерированные setup-файлы, включая игнорируемые.
  // Дерево Git позволяет восстанавливать их между проверками без повторной установки.
  await command(
    [
      "git",
      "add",
      "--force",
      "--all",
      "--",
      ".",
      ":(exclude,glob)**/node_modules/**",
    ],
    runtime,
    log,
  );
  return execFileSync("git", ["write-tree"], {
    cwd: runtime,
    encoding: "utf8",
  }).trim();
}

export async function resetRuntime(
  runtime: string,
  preparedTree: string,
  log: string,
) {
  // Только служебный клон этого прогона. npm-зависимости остаются на месте.
  await command(
    [
      "git",
      "restore",
      "--source",
      preparedTree,
      "--staged",
      "--worktree",
      "--",
      ".",
    ],
    runtime,
    log,
  );
  await command(
    ["git", "clean", "-ffdqx", "-e", "node_modules/"],
    runtime,
    log,
  );
}
