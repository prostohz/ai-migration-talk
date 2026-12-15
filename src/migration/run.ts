import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { CaseConfig } from "../cases.js";
import type { CodeGraph, MigrationBatch } from "../planner/index.js";
import { migrationModel } from "./agents/codex.js";
import { readPlan } from "./plan.js";
import { checkTarget } from "./publication.js";

export interface MigrationOptions {
  caseDir: string;
  config: CaseConfig;
  runsDir: string;
  maxLines?: number;
  jobs: number;
  maxAttempts: number;
  verify?: boolean;
  noPublish?: boolean;
  resume?: string;
  redo?: string;
  redesign?: boolean;
  feedback?: string;
  limit?: number;
}

interface RunEvent {
  status: string;
  batch?: string;
  attempt?: number;
  requirementAttempt?: number;
  detail?: string;
  error?: string;
  files?: number;
  batches?: number;
  requirements?: number;
  published?: boolean;
}

export function startRun(options: MigrationOptions) {
  const { caseDir, config, runsDir, verify } = options;
  const source = join(caseDir, config.sourceDir);
  const target = join(caseDir, config.targetDir);
  if (verify && (options.redo || options.limit))
    throw new Error("--verify несовместим с --redo и --limit.");
  if (options.redo && !options.resume)
    throw new Error("--redo требует --resume.");
  if (options.redesign && (!options.redo || !options.feedback?.trim()))
    throw new Error(
      "--redesign требует --redo batch-N и --feedback с причиной пересмотра.",
    );
  if (
    options.feedback !== undefined &&
    (!options.redo || !options.feedback.trim())
  )
    throw new Error("Для --feedback укажите партию --redo и текст замечания.");
  if (options.resume && !/^run-[a-zA-Z0-9]+$/.test(options.resume))
    throw new Error("Для --resume укажите имя прогона run-…");
  const previousRun = options.resume
    ? join(runsDir, options.resume)
    : undefined;
  const prior = previousRun
    ? readPlan(join(previousRun, "plan.json"))
    : undefined;
  const maxLines = options.maxLines ?? prior?.maxLines ?? config.maxLines;
  // Отдельный эксперимент остаётся изолированным при любом числе продолжений.
  const noPublish = Boolean(options.noPublish || prior?.noPublish);
  if (!verify && !noPublish) checkTarget(target);
  mkdirSync(runsDir, { recursive: true });
  const run = mkdtempSync(join(runsDir, "run-"));
  const startedAt = new Date().toISOString();
  // Тесты пакета могут искать конфиги/зависимости в родительских каталогах.
  const isolated = mkdtempSync(join(tmpdir(), "js-migration-"));
  const runtime = join(isolated, "runtime");
  const record = (data: RunEvent) => {
    appendFileSync(
      join(run, "events.jsonl"),
      JSON.stringify({ time: new Date().toISOString(), ...data }) + "\n",
    );
    if (
      ["design", "diagnose", "diagnosis_rejected", "recheck_required"].includes(
        data.status,
      ) ||
      data.status.startsWith("contract_")
    )
      console.log(`${data.batch} · ${data.status}`);
    else if (
      data.status === "contracts_agreed" ||
      data.status === "contracts_restored"
    )
      console.log(`Контракты согласованы для ${data.files} файлов.`);
  };
  console.log(`Журнал миграции: ${run}`);

  return {
    ...options,
    run,
    runtime,
    isolated,
    source,
    target,
    startedAt,
    previousRun,
    maxLines,
    noPublish,
    record,
  };
}
export type Run = ReturnType<typeof startRun>;

export function writePlan(
  options: Run,
  graph: CodeGraph,
  batches: MigrationBatch[],
) {
  const {
    run,
    config,
    startedAt,
    verify,
    noPublish,
    maxLines,
    jobs,
    maxAttempts,
  } = options;
  writeFileSync(
    join(run, "plan.json"),
    JSON.stringify(
      {
        config,
        phases: ["contracts", "implementation"],
        startedAt,
        verify: Boolean(verify),
        noPublish,
        feedbackProvided: Boolean(options.feedback),
        model: verify ? undefined : migrationModel(),
        effort: verify ? undefined : (process.env.MIGRATION_EFFORT ?? "high"),
        maxLines,
        jobs,
        maxAttempts,
        resume: options.resume,
        redo: options.redo,
        redesign: options.redesign,
        limit: options.limit,
        plan: { batches },
        issues: graph.issues,
      },
      null,
      2,
    ),
  );
}

export function reportFailure(
  { run, config, verify, record }: Run,
  error: unknown,
) {
  record({ status: "failed", error: String(error) });
  if (
    !verify &&
    existsSync(join(run, "state")) &&
    readdirSync(join(run, "state")).length > 1
  )
    console.error(
      `Для продолжения: npm run migrate -- ${config.id} --resume ${basename(run)}`,
    );
}
