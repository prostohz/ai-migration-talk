import type { MigrationBatch } from "../planner/index.js";
import { parallel, serialized } from "./process.js";

export type Sources = ReadonlyMap<string, string>; // Путь исходного JS → текст TypeScript.
export class AgentUnavailable extends Error {}
export class BatchesRejected extends Error {}
class StalledReview extends Error {}
export interface Finding {
  file: string;
  line: number;
  example: string;
  acceptance: string;
}
export interface Review {
  decision: "approve" | "request_changes";
  findings: Finding[];
  notes?: string[];
}
export interface Draft {
  previous: Sources;
  pendingReview?: boolean;
  reviewed?: Sources;
  guidance?: string;
  feedback: string;
  reviewFeedback: string;
}
export interface Attempt extends Draft {
  batch: MigrationBatch;
  number: number;
  context: ReadonlyMap<string, string>;
}
export interface Gates {
  context?(batch: MigrationBatch): ReadonlyMap<string, string>;
  migrate(attempt: Attempt): Promise<Sources>;
  check(files: Sources, label: string): Promise<void>;
  review(attempt: Attempt, proposal: Sources): Promise<Review>;
  event(batch: string, status: string, attempt: number, detail?: string): void;
  save?(batch: MigrationBatch, draft: Draft, accepted: boolean): void;
}

export interface Progress {
  accepted: Sources;
  drafts: Map<string, Draft>;
}

export async function runBatches(
  batches: MigrationBatch[],
  gates: Gates,
  jobs: number,
  maxAttempts: number,
  progress: Progress = { accepted: new Map(), drafts: new Map() },
  limit = Infinity,
  numbers = new Map<string, number>(),
): Promise<Sources> {
  // Контракты уже согласованы. Даже участники цикла могут стартовать вместе.
  const integration = batchIntegration(new Map(progress.accepted), gates);
  const pending = batches.filter((b) =>
    b.files.some((file) => !progress.accepted.has(file)),
  );
  const failures: string[] = [];
  let done = batches.length - pending.length;
  await parallel(pending.slice(0, limit), jobs, async (batch) => {
    try {
      await runBatch(
        batch,
        gates,
        maxAttempts,
        progress.drafts.get(batch.id),
        integration,
        numbers,
      );
      done++;
    } catch (error) {
      if (error instanceof AgentUnavailable) throw error;
      failures.push(error instanceof Error ? error.message : String(error));
      if (!(error instanceof StalledReview))
        gates.event(batch.id, "failed", numbers.get(batch.id) ?? maxAttempts);
    }
  });
  if (failures.length)
    throw new BatchesRejected(
      `Принято партий: ${done}/${batches.length}. Ошибок: ${failures.length}.\n${failures[0]}`,
    );
  return integration.accepted;
}

// Параллельные попытки читают неизменяемый снимок. Принимаем их по одной.
function batchIntegration(accepted: Sources, gates: Gates) {
  const enqueue = serialized();
  return {
    get accepted() {
      return accepted;
    },
    accept(batch: MigrationBatch, base: Sources, draft: Draft, number: number) {
      return enqueue(async () => {
        const combined = new Map([...accepted, ...draft.previous]);
        if (accepted !== base) {
          gates.event(batch.id, "integration_check", number);
          await gates.check(combined, `${batch.id}-${number}-integration`);
        }
        gates.save?.(batch, draft, true);
        accepted = combined;
      });
    },
  };
}

async function runBatch(
  batch: MigrationBatch,
  gates: Gates,
  maxAttempts: number,
  initial: Draft | undefined,
  integration: ReturnType<typeof batchIntegration>,
  numbers: Map<string, number>,
) {
  let lastRejected: { proposal: Sources; baseSize: number } | undefined;
  let draft: Draft = initial ?? {
    previous: new Map(),
    feedback: "",
    reviewFeedback: "",
  };
  for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex++) {
    const number = (numbers.get(batch.id) ?? 0) + 1;
    numbers.set(batch.id, number);
    const base = integration.accepted;
    const label = `${batch.id}-${number}`;
    const retryReview = draft.pendingReview;
    gates.event(batch.id, retryReview ? "resume_review" : "migrate", number);
    try {
      const context = gates.context?.(batch) ?? new Map<string, string>();
      const attempt = { batch, context, ...draft, number };
      const proposal = retryReview
        ? draft.previous
        : await gates.migrate(attempt);
      if (
        proposal.size !== batch.files.length ||
        !batch.files.every((file) => proposal.has(file))
      ) {
        throw new Error(
          "Ожидается по одному TS-файлу на каждый JS-файл партии.",
        );
      }
      // Разрешаем одну перепроверку замечаний без изменения файлов. Если
      // повторное ревью уже отклонило тот же код, третья проверка бесполезна.
      const rejected = lastRejected;
      if (
        rejected?.baseSize === base.size &&
        batch.files.every(
          (file) => rejected.proposal.get(file) === proposal.get(file),
        )
      ) {
        gates.event(batch.id, "stalled", number, draft.reviewFeedback);
        throw new StalledReview(
          `${batch.id}: повторная отправка отклонённой версии. Уточните критерий через --redo ${batch.id} --feedback.\n${draft.reviewFeedback}`,
        );
      }
      draft = { ...draft, previous: proposal, pendingReview: true };
      gates.save?.(batch, draft, false);
      gates.event(batch.id, "check", number);
      await gates.check(new Map([...base, ...proposal]), label);
      gates.event(batch.id, "review", number);
      const review = await gates.review(attempt, proposal);
      if (review.notes?.length)
        gates.event(batch.id, "notes", number, review.notes.join("\n"));
      if (review.decision === "request_changes") {
        if (attempt.reviewed) lastRejected = { proposal, baseSize: base.size };
        draft.reviewed = proposal;
        draft.reviewFeedback = JSON.stringify(review.findings, null, 2);
        throw new Error(draft.reviewFeedback);
      }
      await integration.accept(batch, base, draft, number);
    } catch (error) {
      if (error instanceof StalledReview) throw error;
      if (error instanceof AgentUnavailable) {
        gates.event(batch.id, "agent_unavailable", number, error.message);
        throw error;
      }
      draft.pendingReview = false;
      draft.feedback = error instanceof Error ? error.message : String(error);
      gates.save?.(batch, draft, false);
      gates.event(batch.id, "changes_required", number, draft.feedback);
      continue;
    }
    gates.event(batch.id, "accepted", number);
    return;
  }
  throw new Error(
    `${batch.id}: исчерпаны попытки (${maxAttempts}).\n${draft.feedback}`,
  );
}
