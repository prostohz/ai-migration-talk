import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Sources } from "./orchestrator.js";
import type { Run } from "./run.js";
import { writeSources } from "./workspace.js";

export function checkTarget(target: string) {
  if (!existsSync(target)) return;
  if (
    !lstatSync(target).isDirectory() ||
    readdirSync(target).some((name) => name !== ".gitkeep")
  ) {
    throw new Error(
      `Каталог результата уже занят: ${target}. Для проверки используйте --verify, для отдельного прогона — --no-publish.`,
    );
  }
}

function archiveRuntime(runtime: string, run: string, accepted: Sources) {
  writeSources(runtime, accepted);
  const output = join(run, "runtime");
  try {
    renameSync(runtime, output);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cpSync(runtime, output, { recursive: true, verbatimSymlinks: true });
  }

  return output;
}

export function saveResult(
  { run, runtime, target, verify, noPublish }: Run,
  accepted: Sources,
) {
  const output = archiveRuntime(runtime, run, accepted);
  if (verify) return;
  const approved = join(run, "accepted");
  const publish = join(run, "publish");
  if (!noPublish) writeSources(publish, accepted);
  for (const name of readdirSync(output)) {
    if (
      /^(licen[cs]e|notice|copying)(\.|$)/i.test(name) &&
      lstatSync(join(output, name)).isFile()
    ) {
      copyFileSync(join(output, name), join(approved, name));
      if (!noPublish) copyFileSync(join(output, name), join(publish, name));
    }
  }

  if (noPublish) return;
  checkTarget(target);
  mkdirSync(dirname(target), { recursive: true });
  const placeholder = join(target, ".gitkeep");
  if (existsSync(placeholder)) {
    copyFileSync(placeholder, join(approved, ".gitkeep"));
    copyFileSync(placeholder, join(publish, ".gitkeep"));
    unlinkSync(placeholder);
  }
  renameSync(publish, target);
}
