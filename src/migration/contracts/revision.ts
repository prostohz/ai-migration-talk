import { z } from "zod";
import type { CodeGraph } from "../../planner/index.js";
import type { checkpoints } from "../checkpoints.js";
import type { Attempt } from "../orchestrator.js";
import type { MigrationPlan } from "../plan.js";
import { parallel } from "../process.js";
import type { Run } from "../run.js";
import { declarationPath } from "../validation/types.js";
import type { Agreement } from "./validation.js";

export const diagnosisSchema = z.strictObject({
  requests: z.array(
    z.strictObject({
      file: z.string(),
      line: z.int().positive(),
      contract: z.string(),
      example: z.string().trim().min(1),
      acceptance: z.string().trim().min(1),
    }),
  ),
});

export type Diagnose = (
  attempt: Attempt,
  contracts: string[],
) => Promise<z.infer<typeof diagnosisSchema>>;

type Progress = ReturnType<typeof checkpoints>;
type Context = (
  batch: Attempt["batch"],
  agreement: Agreement,
) => Attempt["context"];

// Агент указывает модуль, но выбрать чужую партию по номеру не может.
export async function diagnoseDrafts(
  plan: MigrationPlan,
  drafts: Progress["drafts"],
  agreement: Agreement,
  context: Context,
  diagnose: Diagnose,
  number: number,
  { jobs, record }: Pick<Run, "jobs" | "record">,
) {
  const messages = new Map<string, string[]>();
  await parallel(plan.batches, jobs, async (batch) => {
    const draft = drafts.get(batch.id);
    if (!draft?.previous.size || draft.pendingReview || !draft.feedback) return;
    const files = context(batch, agreement);
    const visible = [...plan.owners.keys()].filter(
      (file) => batch.files.includes(file) || files.has(declarationPath(file)),
    );
    record({ status: "diagnose", batch: batch.id, attempt: number });
    const { requests } = diagnosisSchema.parse(
      await diagnose({ ...draft, batch, number, context: files }, visible),
    );
    for (const { file, line, contract, example, acceptance } of requests) {
      const source =
        batch.files.includes(file) &&
        files.get(file)?.split(/\r?\n/)[line - 1]?.trim();
      if (!source || !visible.includes(contract)) {
        record({
          status: "diagnosis_rejected",
          batch: batch.id,
          detail: JSON.stringify({ file, line, contract }),
        });
        continue;
      }
      const id = plan.owners.get(contract)!;
      const detail = `Контракт ${contract}. Вызов ${file}:${line} — ${source}\n${example}\nКритерий: ${acceptance}`;
      const list = messages.get(id) ?? [];
      list.push(detail);
      messages.set(id, list);
    }
  });
  return new Map(
    [...messages].map(([id, list]) => [id, list.sort().join("\n\n")]),
  );
}

// Идём по импортам файлов. Соседство в одной партии не означает зависимость.
export function recheckAffected(
  changed: Set<string>,
  graph: CodeGraph,
  plan: MigrationPlan,
  progress: Progress,
  record: Run["record"],
) {
  const consumers = new Map<string, string[]>();
  for (const { importer, dependency } of graph.edges) {
    const list = consumers.get(dependency) ?? [];
    list.push(importer);
    consumers.set(dependency, list);
  }
  const affected = new Set(changed);
  for (const file of affected)
    for (const importer of consumers.get(file) ?? []) affected.add(importer);
  for (const batch of plan.batches) {
    if (!batch.files.some((file) => affected.has(file))) continue;
    const draft = progress.drafts.get(batch.id);
    if (draft) {
      if (draft.pendingReview)
        progress.save(batch, { ...draft, pendingReview: false }, false);
      continue;
    }
    if (!batch.files.every((file) => progress.accepted.has(file))) continue;
    const previous = new Map(
      batch.files.map((file) => [file, progress.accepted.get(file)!]),
    );
    // Сначала проверяем прежнюю реализацию с обновлёнными типами.
    progress.save(
      batch,
      {
        previous,
        pendingReview: true,
        feedback: "",
        reviewFeedback: "",
      },
      false,
    );
    record({ status: "recheck_required", batch: batch.id });
  }
}
