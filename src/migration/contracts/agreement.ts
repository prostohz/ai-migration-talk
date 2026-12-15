import type { ImportEdge, MigrationBatch } from "../../planner/index.js";
import {
  AgentUnavailable,
  type Review,
  type Sources,
} from "../orchestrator.js";
import { affectedBatches, type MigrationPlan } from "../plan.js";
import { DesignAttempts, designKey } from "./attempts.js";
import { declarationPath, tsPath } from "../validation/types.js";
import { conflicts, typeProbes } from "./compiler.js";
import { designInOrder } from "./schedule.js";
import {
  loadDesigns,
  removeBatchContracts,
  saveDesigns,
  writeBatchContracts,
  writeRequirements,
  type ReviewedContract,
} from "./state.js";
import {
  designSchema,
  edgeKey,
  preserveRequirements,
  validateDesign,
  type Agreement,
  type Design,
  type Requirement,
} from "./validation.js";

export interface DesignRequest {
  batch: MigrationBatch;
  context: ReadonlyMap<string, string>;
  edges: ImportEdge[];
  incoming: Requirement[];
  previous?: Design;
  repairRequirements: string[];
  extendRequirements?: string[];
  repairFiles?: string[];
  feedback: string;
  number: number;
}
export type Designer = (request: DesignRequest) => Promise<Design>;
export interface ContractReviewRequest {
  batch: MigrationBatch;
  context: ReadonlyMap<string, string>;
  number: number;
  design: Design;
  previous?: ReviewedContract;
  incoming: Requirement[];
  pendingExamples?: string[];
  guidance?: string;
}
export type ContractReviewer = (
  request: ContractReviewRequest,
) => Promise<Review>;

interface Options {
  root: string;
  run: string;
  plan: MigrationPlan;
  jobs: number;
  maxAttempts: number;
  chains?: Requirement[];
  priorSources?: Sources;
  redesign?: Map<string, string>;
  automatic?: boolean;
  onRevision?(changed: Set<string>): void;
  numbers?: Map<string, number>;
  designer?: {
    context(
      batch: MigrationBatch,
      contracts: Pick<Agreement, "declarations">,
    ): ReadonlyMap<string, string>;
    design: Designer;
    reviewContract: ContractReviewer;
  };
  record(event: {
    status: string;
    batch?: string;
    attempt?: number;
    requirementAttempt?: number;
    detail?: string;
    files?: number;
    requirements?: number;
  }): void;
}

function combine(
  batches: MigrationBatch[],
  designs: Map<string, Design>,
): Agreement {
  const all = batches.map((batch) => designs.get(batch.id)!);
  return {
    declarations: new Map(
      all.flatMap((d) =>
        d.declarations.map(({ file, text }) => [file, text] as const),
      ),
    ),
    requirements: all.flatMap((d) => d.requirements),
  };
}

export async function agreeContracts(options: Options) {
  const { root, run, plan, jobs, maxAttempts, designer, record } = options;
  const { batches, owners, imports } = plan;
  const chains = options.chains ?? [];
  const saved = loadDesigns(run, plan);
  const { locked: restored, designs, reviews } = saved;
  const round = saved.round + (options.automatic ? 1 : 0);
  let revision = saved.revision;
  const numbers = options.numbers ?? new Map<string, number>();
  function next(key: string) {
    const number = (numbers.get(key) ?? 0) + 1;
    numbers.set(key, number);
    return number;
  }
  const { redesign } = options;
  const locked = restored && !redesign;
  const attempts = new Map(batches.map(({ id }) => [id, new DesignAttempts()]));
  const resubmitted = new Set<string>();
  const approved = new Map<string, string>();
  const feedback = new Map<string, string>();
  const repair = new Map<string, string[]>();
  const failedExamples = new WeakSet<Requirement>();

  if (redesign) {
    if (!restored || [...redesign.keys()].some((id) => !designs.has(id)))
      throw new Error("Для пересмотра нужен зафиксированный контракт партии.");
    revision = {
      original: [...combine(batches, designs).declarations],
      requests: [...redesign],
    };
    for (const [id, design] of designs)
      reviews.set(id, { design, findings: [] });
    saveDesigns(run, designs, reviews, false, round, revision);
  }
  const requests = new Map(revision?.requests);
  for (const [id, detail] of requests) {
    feedback.set(id, detail);
    resubmitted.add(id);
    record({ status: "contract_reopened", batch: id, detail });
  }

  function isApproved(batch: MigrationBatch) {
    return batch.files.every((file) => approved.has(file));
  }

  function reviewedTypes() {
    const types = new Map(revision?.original);
    for (const { design, findings } of reviews.values()) {
      if (findings.length) continue;
      for (const { file, text } of design.declarations) types.set(file, text);
    }
    return types;
  }

  function contextFor(
    batch: MigrationBatch,
    declarations: ReadonlyMap<string, string>,
    incoming: Requirement[],
  ) {
    const context = new Map(designer!.context(batch, { declarations }));
    // Справочный снимок своей партии не участвует в разрешении импортов.
    const prior = options.priorSources;
    if (revision && prior?.size) {
      const files = batch.files.filter((file) => prior.has(file));
      if (files.length)
        context.set(
          "accepted.json",
          JSON.stringify(
            Object.fromEntries(
              files.map((file) => [tsPath(file), prior.get(file)]),
            ),
          ),
        );
    }
    const reviewed = reviewedTypes();
    const consumers = new Map<string, string>();
    for (const example of incoming) {
      const { importer } = example;
      const text = approved.get(importer) ?? reviewed.get(importer);
      if (text && typeProbes([importer], [example]).length)
        consumers.set(declarationPath(importer), text);
    }
    if (consumers.size)
      context.set(
        "consumer-types.json",
        JSON.stringify(Object.fromEntries(consumers), null, 2),
      );
    const files = batch.files.filter((file) =>
      context.has(declarationPath(file)),
    );
    if (!files.length) return context;
    const checks = typeProbes(
      files,
      batches
        .filter(isApproved)
        .flatMap(({ id }) => designs.get(id)!.requirements),
    );
    if (!checks.length) return context;
    for (const [file, text] of approved)
      context.set(declarationPath(file), text);
    for (const { path, text } of checks) context.set(path, text);
    context.set(
      "type-checks.txt",
      checks
        .map(({ path, example }) => path + " — " + edgeKey(example))
        .join("\n"),
    );
    return context;
  }

  function saveApproved(members: MigrationBatch[]) {
    for (const batch of members) {
      if (isApproved(batch)) continue;
      const design = designs.get(batch.id)!;
      writeBatchContracts(run, batch.id, design);
      for (const { file, text } of design.declarations)
        approved.set(file, text);
    }
  }

  function reviewedExample(item: Requirement) {
    return reviews
      .get(owners.get(item.importer)!)
      ?.design.requirements.find((r) => edgeKey(r) === edgeKey(item));
  }

  // Первый конфликт направляем зависимости. Если исправление не помогло
  // или противоречит ревью, автор сверяет свой черновик с реальным вызовом.
  function dispute(example: Requirement, deferred: boolean) {
    const { dependency } = example;
    if (
      locked ||
      chains.includes(example) ||
      reviewedExample(example)?.code === example.code
    )
      return;
    const review = reviews.get(owners.get(dependency)!);
    if (!review) return;
    const findings = review.findings.filter((item) => item.file === dependency);
    if (findings.length)
      return `Замечания к контракту зависимости: ${JSON.stringify(findings)}\n`;
    // Пока недоступны другие импорты, ошибку самого примера нельзя
    // подтвердить. Вернуть его автору можно только по замечанию ревью.
    if (deferred) return;
    if (failedExamples.has(example))
      return "Зависимость уже пересмотрела типы. Сверь пример с исходным вызовом и проверь необходимые сужения.\n";
    failedExamples.add(example);
  }

  function requirements(drafts: Map<string, Design>) {
    const active: Requirement[] = [];
    const pending: Requirement[] = [];
    for (const [id, design] of drafts)
      for (const item of design.requirements) {
        if (repair.get(id)?.includes(edgeKey(item))) {
          pending.push(item);
          const base = reviewedExample(item);
          if (base && item.code.startsWith(base.code + "\n")) active.push(base);
        } else active.push(item);
      }
    return { active, pending };
  }

  function check(agreement: Agreement, inputs?: ReadonlyMap<string, string>) {
    // Проверки потока данных принадлежат оркестратору. Агент не может
    // исключить их при исправлении собственных примеров.
    agreement.requirements.push(
      ...chains.filter(
        ({ importer, dependency }) =>
          agreement.declarations.has(importer) &&
          (agreement.declarations.has(dependency) || inputs?.has(dependency)),
      ),
    );
    const reviewed = reviewedTypes();
    const issues = conflicts(
      root,
      agreement,
      owners,
      inputs && reviewed.size ? new Map([...reviewed, ...inputs]) : inputs,
      dispute,
      reviewed,
    );
    for (const [batch, detail] of issues.feedback) {
      record({ status: "contract_conflict", batch, detail });
      feedback.set(batch, (feedback.get(batch) ?? "") + detail);
    }
    for (const [batch, keys] of issues.repair)
      repair.set(batch, [...new Set([...(repair.get(batch) ?? []), ...keys])]);
    return issues.feedback.size === 0;
  }

  async function designBatch(
    batch: MigrationBatch,
    incoming: Requirement[],
    declarations: ReadonlyMap<string, string>,
  ) {
    const { id } = batch;
    const findings = reviews.get(id)?.findings ?? [];
    const current = designs.get(id);
    const repairKeys = new Set(repair.get(id));
    const additions: Requirement[] = [];
    // В дополненном примере можно пересмотреть только непроверенную часть.
    const previous = current && {
      ...current,
      requirements: current.requirements.map((item) => {
        if (!repairKeys.has(edgeKey(item))) return item;
        const base = reviewedExample(item);
        if (!base || !item.code.startsWith(base.code + "\n")) return item;
        repairKeys.delete(edgeKey(item));
        additions.push({
          ...item,
          code: item.code.slice(base.code.length + 1),
        });
        return base;
      }),
    };
    // Диагностика компилятора не отменяет ещё открытые замечания ревью.
    const guidance = [
      feedback.get(id),
      additions.length &&
        "Перепроверь спорные дополнения по реальным вызовам. Базовые проверки сохранены. Верни только необходимые дополнения:\n" +
          JSON.stringify(additions),
      findings.length &&
        "Замечания ревьюера контракта:\n" + JSON.stringify(findings, null, 2),
    ]
      .filter(Boolean)
      .join("\n");
    let message = guidance;
    if (!designer || locked)
      throw new Error(`${id}: контракт не согласован.\n${message}`);
    const edges = imports.get(id)!;
    const repairRequirements = [...repairKeys];
    const extendRequirements = edges
      .filter(
        (edge) =>
          (requests.has(id) ||
            findings.some((item) => item.file === edge.importer)) &&
          !repairRequirements.includes(edgeKey(edge)),
      )
      .map(edgeKey);
    let draft = current;
    for (;;) {
      const counters = attempts.get(id)!.next(incoming, draft, message);
      if (!counters) {
        const detail = `Повторились черновик и диагностика.\n${message}`;
        record({ status: "stalled", batch: id, detail });
        throw new Error(`${id}: контракт не согласован. ${detail}`);
      }
      if (counters.requirementAttempt > maxAttempts)
        throw new Error(
          `${id}: контракт не согласован. Исчерпаны попытки для текущего набора требований (${maxAttempts}).\n${message}`,
        );
      counters.attempt = next("design-" + id);
      // При повторном отказе работаем с конкретными модулями. Если
      // появилась ещё и ошибка сборки, может потребоваться вся партия.
      const repairFiles =
        previous &&
        findings.length &&
        !feedback.get(id) &&
        (counters.requirementAttempt >= 3 || counters.attempt === 1)
          ? [...new Set(findings.map((finding) => finding.file))]
          : undefined;
      record({
        status: "design",
        batch: id,
        ...counters,
        requirements: incoming.length,
      });
      draft = undefined;
      try {
        draft = designSchema.parse(
          await designer.design({
            batch,
            context: contextFor(batch, declarations, incoming),
            edges,
            previous,
            incoming,
            number: counters.attempt,
            repairRequirements,
            extendRequirements,
            repairFiles,
            feedback: message,
          }),
        );
        if (previous && repairFiles) {
          const changed = draft.declarations.filter((entry) =>
            repairFiles.includes(entry.file),
          );
          if (changed.length !== draft.declarations.length)
            throw new Error(
              "Для точечного исправления верни только декларации: " +
                repairFiles.join(", "),
            );
          draft.declarations = [
            ...previous.declarations.filter(
              (entry) => !repairFiles.includes(entry.file),
            ),
            ...changed,
          ];
        }
        if (previous)
          draft = preserveRequirements(
            previous,
            draft,
            repairRequirements,
            extendRequirements,
          );
        draft = validateDesign(batch, edges, draft);
      } catch (error) {
        if (error instanceof AgentUnavailable) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        message = [guidance, reason].filter(Boolean).join("\n");
        record({
          status: "design_rejected",
          batch: id,
          ...counters,
          detail: message,
        });
        continue;
      }
      designs.set(id, draft);
      if (reviews.get(id)?.findings.length) resubmitted.add(id);
      feedback.delete(id);
      repair.delete(id);
      saveDesigns(run, designs, reviews, false, round, revision);
      return;
    }
  }

  async function reviewBatch(batch: MigrationBatch, members: MigrationBatch[]) {
    const { id } = batch;
    if (isApproved(batch)) return;
    const design = designs.get(id)!;
    const previous = reviews.get(id);
    let findings = previous?.findings;
    // При повторной подаче автор мог сохранить обоснованный контракт.
    // Решение по замечанию всё равно принимает независимый ревьюер.
    if (
      resubmitted.delete(id) ||
      !previous ||
      designKey(previous.design) !== designKey(design)
    ) {
      if (!designer) throw new Error(`${id}: требуется ревью контракта.`);
      const number = next("review-" + id);
      const declarations = new Map([
        ...approved,
        ...combine(members, designs).declarations,
      ]);
      const { active, pending } = requirements(designs);
      const forBatch = (r: Requirement) => owners.get(r.dependency) === id;
      const incoming = active.filter(forBatch);
      record({ status: "contract_review", batch: id, attempt: number });
      const result = await designer.reviewContract({
        batch,
        number,
        design,
        previous,
        incoming,
        pendingExamples: pending.filter(forBatch).map(edgeKey),
        guidance: requests.get(id),
        context: contextFor(batch, declarations, incoming),
      });
      findings = result.findings;
      reviews.set(id, { design, findings });
      if (revision)
        revision.requests = revision.requests.filter(([key]) => key !== id);
      saveDesigns(run, designs, reviews, false, round, revision);
      record({
        status: findings.length
          ? "contract_changes_required"
          : "contract_approved",
        batch: id,
        attempt: number,
        detail: findings.length ? JSON.stringify(findings) : undefined,
      });
    }
    if (findings?.length && !feedback.has(id)) feedback.set(id, "");
  }

  async function designRound() {
    // После изменения зависимости заново проверяем и её потребителей.
    // Сохранённые примеры остаются прежними, пока компилятор не укажет на ошибку в них.
    for (const id of feedback.keys()) {
      const affected = affectedBatches(batches, id);
      for (const batch of batches) {
        if (!affected.has(batch.id) || !isApproved(batch)) continue;
        removeBatchContracts(run, batch);
        for (const file of batch.files) approved.delete(file);
      }
    }
    const drafts = new Map(designs);
    // Спорный пример проверим с новой версией автора, затем ещё раз
    // в общей проверке всех контрактов перед переносом.
    const { active: requests } = requirements(drafts);
    await designInOrder(batches, jobs, {
      async design(batch, members) {
        if (designs.has(batch.id) && !feedback.has(batch.id)) return;
        const incoming = requests.filter(
          (r) => owners.get(r.dependency) === batch.id,
        );
        const inputs = new Map(approved);
        // Только участники одного цикла видят черновики друг друга.
        for (const { id } of members) {
          if (id === batch.id) continue;
          for (const { file, text } of drafts.get(id)?.declarations ?? [])
            inputs.set(file, text);
        }
        await designBatch(batch, incoming, inputs);
      },
      check(members) {
        if (members.every(isApproved)) return true;
        const candidate = combine(members, designs);
        // Последний контракт может изменить разрешение типов в уже
        // проверенных модулях. Не отдаём такую версию на ревью до общей сверки.
        if (approved.size + candidate.declarations.size === owners.size)
          return check(combine(batches, designs));
        // До ревью новой версии сверяем и уже известные вызовы извне цикла.
        candidate.requirements.push(
          ...requests.filter(
            (r) =>
              candidate.declarations.has(r.dependency) &&
              !candidate.declarations.has(r.importer),
          ),
        );
        return check(candidate, approved);
      },
      review: reviewBatch,
      publish(members) {
        if (members.some(({ id }) => feedback.has(id))) return false;
        saveApproved(members);
        return true;
      },
    });
  }

  for (;;) {
    if (!locked) {
      await designRound();
      if (feedback.size) continue;
    }
    const agreement = combine(batches, designs);
    if (!check(agreement)) {
      if (locked) {
        if (designer && round < 2 && chains.length) {
          const prior = combine(batches, designs);
          if (!conflicts(root, prior, owners).feedback.size)
            return agreeContracts({
              ...options,
              redesign: feedback,
              automatic: true,
            });
        }
        throw new Error([...feedback.values()].join("\n"));
      }
      continue;
    }
    // При восстановлении полного снимка первый проход не запускался.
    saveApproved(batches);
    writeRequirements(run, agreement);
    if (revision) {
      const changed = new Set(
        revision.original
          .filter(([file, text]) => agreement.declarations.get(file) !== text)
          .map(([file]) => file),
      );
      options.onRevision?.(changed);
    }
    saveDesigns(run, designs, reviews, true, round);
    record({
      status: locked ? "contracts_restored" : "contracts_agreed",
      files: agreement.declarations.size,
      requirements: agreement.requirements.length,
    });
    return { ...agreement, round, revised: !!revision };
  }
}
