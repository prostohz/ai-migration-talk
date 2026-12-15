import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

const relativePath = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !/^[A-Za-z]:/.test(value) &&
      !value.includes("\\") &&
      value
        .split("/")
        .every((part) => part && ![".", "..", ".git"].includes(part)),
    "Ожидается путь внутри каталога",
  );
const command = z
  .array(z.string())
  .nonempty()
  .refine((args) => Boolean(args[0].trim()), "Нет команды");
export const caseSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    name: z.string().min(1),
    repository: z.string().min(1),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    sourceDir: relativePath,
    targetDir: relativePath,
    include: z.array(relativePath).nonempty(),
    exclude: z.array(relativePath).default([]),
    maxLines: z.int().positive(),
    declarations: z.boolean().optional(),
    typePackages: z
      .array(z.string().regex(/^@types\/[a-z0-9][a-z0-9_.-]*@\d+\.\d+\.\d+$/))
      .optional(),
    setup: z.array(command),
    build: command.optional(),
    test: command,
    batchTest: command.optional(),
    compareTests: z.literal("vitest").optional(),
  })
  .refine(
    ({ sourceDir, targetDir }) =>
      !(
        (sourceDir + "/").startsWith(targetDir + "/") ||
        (targetDir + "/").startsWith(sourceDir + "/")
      ),
    "Каталоги исходников и результата пересекаются",
  );

export type CaseConfig = z.infer<typeof caseSchema>;

export function loadCases(root: string) {
  const casesDir = join(root, "cases");
  const directories = readdirSync(casesDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(join(casesDir, entry.name, "case.json")),
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const aliases = new Set<string>();
  return directories.map((directory) => {
    const file = join(casesDir, directory, "case.json");
    try {
      const config = caseSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      for (const alias of new Set([config.id, directory])) {
        if (aliases.has(alias))
          throw new Error(`Идентификатор занят: ${alias}`);
        aliases.add(alias);
      }
      return { directory, ...config };
    } catch (error) {
      throw new Error(
        `${file}: ${error instanceof Error ? error.message : error}`,
        { cause: error },
      );
    }
  });
}

function hasCommit(source: string, commit: string) {
  return (
    existsSync(join(source, ".git")) &&
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: source,
      encoding: "utf8",
    }).trim() === commit
  );
}

export function initCase(
  directory: string,
  { name, repository, commit, sourceDir }: CaseConfig,
) {
  const source = join(directory, sourceDir);
  mkdirSync(dirname(source), { recursive: true });
  const entries = existsSync(source) ? readdirSync(source) : [];
  const marker = join(source, ".gitkeep");
  if (entries.length) {
    if (hasCommit(source, commit)) return;
    const stat = lstatSync(marker, { throwIfNoEntry: false });
    if (entries.length !== 1 || !stat?.isFile() || stat.size !== 0) {
      throw new Error(
        `В ${source} уже есть файлы. Переместите каталог перед загрузкой ${commit}.`,
      );
    }
  }

  const temp = mkdtempSync(join(directory, ".source-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: temp, stdio: "inherit" });
  try {
    console.log(`Загрузка ${name} из ${repository} (${commit})`);
    git("init", "--quiet");
    git("fetch", "--quiet", "--depth=1", "--no-tags", repository, commit);
    git("checkout", "--quiet", "--detach", commit);
    const keep = entries.includes(".gitkeep");
    if (keep) {
      appendFileSync(join(temp, ".gitkeep"), "");
      rmSync(marker, { force: true });
    }
    try {
      renameSync(temp, source);
    } catch (error) {
      if (keep) appendFileSync(marker, "");
      // Другой запуск мог успеть опубликовать тот же коммит.
      if (!hasCommit(source, commit)) throw error;
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
