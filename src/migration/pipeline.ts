import { existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CaseConfig } from "../cases.js";
import { buildCodeGraph } from "../planner/index.js";
import { codexAgents } from "./agents/codex.js";
import { checkpoints } from "./checkpoints.js";
import { agentContext } from "./context/context.js";
import { contractCheck } from "./context/declarations.js";
import {
  agreeContracts,
  type ContractReviewer,
  type Designer,
} from "./contracts/agreement.js";
import {
  diagnoseDrafts,
  recheckAffected,
  type Diagnose,
} from "./contracts/revision.js";
import { restoreContracts } from "./contracts/state.js";
import {
  BatchesRejected,
  runBatches,
  type Gates,
  type Sources,
} from "./orchestrator.js";
import { migrationPlan } from "./plan.js";
import { saveResult } from "./publication.js";
import {
  reportFailure,
  startRun,
  writePlan,
  type MigrationOptions,
  type Run,
} from "./run.js";
import { runtimeChecks, verifyFinal } from "./validation/runtime.js";
import { compatibilityChecks } from "./validation/compatibility.js";
import { tsPath } from "./validation/types.js";
import { checkout, prepareRuntime, readSources } from "./workspace.js";

type AgentFactory = (
  config: CaseConfig,
  run: string,
  dependencies: string,
) => Pick<Gates, "migrate" | "review"> & {
  diagnose?: Diagnose;
  design: Designer;
  reviewContract: ContractReviewer;
};

async function prepare(options: Run) {
  const { config, runtime, run, source, target, maxLines, previousRun } =
    options;
  const { commit, include, exclude } = config;
  await checkout(source, commit, runtime, join(run, "checkout.log"));
  const graph = buildCodeGraph({ rootDir: runtime, include, exclude });
  const plan = migrationPlan(graph, maxLines);
  writePlan(options, graph, plan.batches);

  if (!graph.files.length)
    throw new Error(`По маскам ${include.join(", ")} нет исходников.`);
  const files = graph.files.map(({ path }) => path);
  for (const file of files) {
    if (file.split("/").includes(".."))
      throw new Error(`Файл за пределами кейса: ${file}`);
    if (existsSync(join(runtime, tsPath(file))))
      throw new Error(`TS-файл уже есть в исходниках: ${tsPath(file)}`);
  }
  const progress = checkpoints(
    run,
    plan.batches,
    // При смене настроек типов заново компилируем все восстановленные партии.
    {
      protocol: "contracts-v1",
      config: { ...config, declarations: undefined, typePackages: undefined },
      maxLines,
    },
    previousRun,
    options.redo,
    options.feedback,
  );
  if (previousRun) restoreContracts(run, previousRun, progress);
  const existing = options.verify
    ? previousRun
      ? progress.accepted
      : readSources(target, files)
    : undefined;
  if (existing?.size === 0)
    throw new Error("В прогоне ещё нет принятых партий.");

  const preparedTree = await prepareRuntime(runtime, config, run);
  const compatibility = await compatibilityChecks(
    options.caseDir,
    runtime,
    run,
  );
  const check = runtimeChecks({
    runtime,
    preparedTree,
    config,
    run,
    compare: compatibility?.compare,
    checkContracts: contractCheck(plan.exported),
  });
  await check(new Map(), "baseline");
  options.record({ status: "baseline_passed" });
  return {
    graph,
    plan,
    progress,
    existing,
    check,
    evidence: compatibility?.evidence(),
  };
}

type Prepared = Awaited<ReturnType<typeof prepare>>;

async function execute(
  options: Run,
  state: Prepared,
  makeAgents: AgentFactory,
) {
  const { config, run, jobs, maxAttempts, record, limit } = options;
  const { graph, plan, progress, existing } = state;
  // Для проверки готового target нет сохранённых контрактов.
  if (existing && !options.previousRun)
    return { accepted: existing, check: state.check };

  const root = join(options.isolated, "original");
  const dependencies = join(options.runtime, "node_modules");
  await checkout(
    options.source,
    config.commit,
    root,
    join(run, "checkout.log"),
  );
  if (existsSync(dependencies))
    symlinkSync(dependencies, join(root, "node_modules"), "dir");
  const context = agentContext(root, graph, state.evidence);
  const contractOptions = {
    root,
    run,
    plan,
    jobs,
    maxAttempts,
    record,
    chains: context.chains,
    priorSources: options.previousRun ? new Map(progress.accepted) : undefined,
    numbers: new Map<string, number>(),
  };
  if (existing) {
    const agreement = await agreeContracts(contractOptions);
    return {
      accepted: existing,
      check: (files: Sources, label: string) =>
        state.check(files, label, agreement),
    };
  }
  const agents = makeAgents(config, run, dependencies);
  const designer = {
    context,
    design: agents.design,
    reviewContract: agents.reviewContract,
  };
  const numbers = new Map<string, number>();
  const selected = new Set(
    plan.batches
      .filter((b) => !progress.accepted.has(b.files[0]))
      .slice(0, limit),
  );
  const batches = plan.batches.filter(
    (b) => selected.has(b) || progress.accepted.has(b.files[0]),
  );
  let changed = false;
  const agree = (redesign?: Map<string, string>, automatic = false) =>
    agreeContracts({
      ...contractOptions,
      designer,
      redesign,
      automatic,
      onRevision(files) {
        changed = files.size > 0;
        recheckAffected(files, graph, plan, progress, record);
      },
    });
  let agreement = await agree(
    options.redesign
      ? new Map([
          [
            options.redo!,
            "Замечание разработчика к контракту: " + options.feedback!,
          ],
        ])
      : undefined,
  );
  const check = (files: Sources, label: string) =>
    state.check(files, label, agreement);
  if (progress.accepted.size) {
    await check(progress.accepted, "restored");
    record({ status: "restored", files: progress.accepted.size });
  }

  // Сохранённые отказы можно разобрать до новой попытки переноса.
  let diagnose = !!options.previousRun && !options.redo && !agreement.revised;
  let diagnosisNumber = 0;
  let failure: BatchesRejected | undefined;
  for (;;) {
    if (diagnose && agents.diagnose && agreement.round < 2) {
      const drafts = new Map(
        [...progress.drafts].filter(([id]) => batches.some((b) => b.id === id)),
      );
      const requests = await diagnoseDrafts(
        plan,
        drafts,
        agreement,
        context,
        agents.diagnose,
        ++diagnosisNumber,
        options,
      );
      if (requests.size) {
        agreement = await agree(requests, true);
        if (changed) {
          if (progress.accepted.size)
            await check(progress.accepted, "revised-" + agreement.round);
          failure = undefined;
        }
      }
    }
    if (failure) throw failure;
    try {
      const accepted = await runBatches(
        batches,
        {
          ...agents,
          context: (batch) => context(batch, agreement),
          check,
          save: progress.save,
          event(batch, status, attempt, detail) {
            record({ batch, status, attempt, detail });
            console.log(`${batch} · ${attempt} · ${status}`);
          },
        },
        jobs,
        maxAttempts,
        progress,
        Infinity,
        numbers,
      );
      return { accepted, check };
    } catch (error) {
      if (!(error instanceof BatchesRejected)) throw error;
      failure = error;
      diagnose = true;
    }
  }
}

async function finish(options: Run, accepted: Sources, check: Gates["check"]) {
  const { run, verify, record } = options;
  try {
    await verifyFinal(check, accepted, record);
  } catch (error) {
    writeFileSync(join(run, "final-error.txt"), String(error));
    if (!verify)
      console.error(
        "Для исправления добавьте к команде продолжения --redo с номером партии из plan.json, например --redo batch-1.",
      );
    throw error;
  }
  saveResult(options, accepted);
}

export async function runMigration(
  options: MigrationOptions,
  makeAgents: AgentFactory = codexAgents,
) {
  const session = startRun(options);
  const { run, verify, noPublish, record } = session;
  try {
    const state = await prepare(session);
    const { accepted, check } = await execute(session, state, makeAgents);
    const partial = accepted.size !== state.graph.files.length;
    const batches = state.plan.batches.filter((b) =>
      b.files.every((file) => accepted.has(file)),
    ).length;
    const files = accepted.size;
    if (!verify && partial) {
      record({ status: "paused", files, batches });
      return { run, files, batches, paused: true, partial };
    }
    await finish(session, accepted, check);
    record({
      status: partial ? "partial_verified" : "completed",
      published: !verify && !noPublish,
      files,
      batches,
    });
    return { run, files, batches, paused: false, noPublish, partial };
  } catch (error) {
    reportFailure(session, error);
    throw error;
  } finally {
    rmSync(session.isolated, { recursive: true, force: true });
  }
}
