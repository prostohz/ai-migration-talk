import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { MigrationBatch } from "../../planner/index.js";
import { reviewSchema } from "../agents/review.js";
import { readCheckpoint, writeCheckpoint } from "../checkpoints.js";
import { writeContext } from "../context/context.js";
import type { Progress } from "../orchestrator.js";
import type { MigrationPlan } from "../plan.js";
import { declarationPath } from "../validation/types.js";
import {
  designSchema,
  validateDesign,
  type Agreement,
  type Design,
} from "./validation.js";

const snapshot = "state/contracts.json";
const reviewedContract = z.strictObject({
  design: designSchema,
  findings: reviewSchema.shape.findings,
});
export type ReviewedContract = z.infer<typeof reviewedContract>;
const pairs = z.array(z.tuple([z.string(), z.string()]));
const revision = z.strictObject({
  original: pairs,
  requests: pairs,
});
const stored = z.strictObject({
  locked: z.boolean(),
  round: z.int().nonnegative().default(0),
  revision: revision.optional(),
  designs: z.array(z.tuple([z.string(), designSchema])),
  reviews: z.array(z.tuple([z.string(), reviewedContract])).optional(),
});

export function restoreContracts(
  run: string,
  previousRun: string,
  progress: Progress,
) {
  const file = join(previousRun, snapshot);
  if (existsSync(file)) copyFileSync(file, join(run, snapshot));
  else if (progress.accepted.size || progress.drafts.size)
    throw new Error("У сохранённых реализаций нет снимка контрактов.");
}

export function loadDesigns(run: string, plan: MigrationPlan) {
  const path = join(run, snapshot);
  if (!existsSync(path))
    return {
      locked: false,
      round: 0,
      revision: undefined,
      designs: new Map<string, Design>(),
      reviews: new Map<string, ReviewedContract>(),
    };
  const {
    locked,
    round,
    revision,
    designs: entries,
    reviews,
  } = stored.parse(readCheckpoint(path, "контрактов."));
  const designs = new Map(entries);
  for (const id of designs.keys())
    if (!plan.imports.has(id))
      throw new Error("В снимке контрактов есть неизвестные партии.");
  for (const batch of plan.batches) {
    const prior = designs.get(batch.id);
    if (prior)
      designs.set(
        batch.id,
        validateDesign(batch, plan.imports.get(batch.id)!, prior),
      );
    else if (locked) throw new Error("Неполный снимок контрактов.");
  }
  return { locked, designs, reviews: new Map(reviews), round, revision };
}

export function saveDesigns(
  run: string,
  designs: Map<string, Design>,
  reviews: Map<string, ReviewedContract>,
  locked: boolean,
  round: number,
  pending?: z.infer<typeof revision>,
) {
  // После фиксации контрактов продолжение запускает только второй проход.
  writeCheckpoint(join(run, snapshot), {
    locked,
    round,
    revision: pending,
    designs: [...designs],
    reviews: locked ? undefined : [...reviews],
  });
}

export function writeBatchContracts(run: string, id: string, design: Design) {
  const files = new Map(
    design.declarations.map(({ file, text }) => [declarationPath(file), text]),
  );
  // Индекс записываем последним, когда все перечисленные файлы уже на диске.
  const index = {
    declarations: [...files.keys()],
    requirements: design.requirements,
  };
  files.set(id + ".json", JSON.stringify(index, null, 2));
  writeContext(join(run, "contracts"), files);
}

export function removeBatchContracts(run: string, batch: MigrationBatch) {
  const dir = join(run, "contracts");
  rmSync(join(dir, batch.id + ".json"), { force: true });
  for (const file of batch.files)
    rmSync(join(dir, declarationPath(file)), { force: true });
}

export function writeRequirements(run: string, agreement: Agreement) {
  writeFileSync(
    join(run, "contracts/requirements.json"),
    JSON.stringify(agreement.requirements, null, 2),
  );
}
