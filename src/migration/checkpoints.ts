import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { MigrationBatch } from "../planner/index.js";
import type { Draft } from "./orchestrator.js";
import { affectedBatches } from "./plan.js";
import { tsPath } from "./validation/types.js";
import { writeSources } from "./workspace.js";

const snapshot = z.strictObject({
  accepted: z.boolean(),
  pendingReview: z.boolean().optional(),
  files: z.array(z.tuple([z.string(), z.string()])),
  reviewed: z.array(z.tuple([z.string(), z.string()])).optional(),
  guidance: z.string().optional(),
  feedback: z.string(),
  reviewFeedback: z.string(),
});

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function readCheckpoint(file: string, name = file): unknown {
  const { hash, data } = JSON.parse(readFileSync(file, "utf8"));
  if (digest(data) !== hash)
    throw new Error("Повреждена контрольная точка " + name);
  return JSON.parse(data);
}

export function writeCheckpoint(path: string, value: object) {
  const data = JSON.stringify(value);
  writeFileSync(path + ".tmp", JSON.stringify({ hash: digest(data), data }));
  renameSync(path + ".tmp", path);
}

export function readSnapshot(file: string) {
  return snapshot.parse(readCheckpoint(file));
}

function readBatch(file: string, batch: MigrationBatch) {
  const item = readSnapshot(file);
  const previous = new Map(item.files);
  const reviewed = item.reviewed && new Map(item.reviewed);
  if (
    reviewed &&
    (batch.files.length !== reviewed.size ||
      !batch.files.every((path) => reviewed.has(path)))
  )
    throw new Error("Неполное ревью " + batch.id);
  if (
    (item.accepted || item.pendingReview || previous.size) &&
    (batch.files.length !== previous.size ||
      !batch.files.every((path) => previous.has(path)))
  )
    throw new Error("Неполная партия " + batch.id);

  return { item, previous, reviewed };
}

export function checkpoints(
  run: string,
  batches: MigrationBatch[],
  key: object,
  resume?: string,
  redo?: string,
  guidance?: string,
) {
  const signature = digest(JSON.stringify([1, key, batches]));
  const directory = join(run, "state");
  mkdirSync(directory);
  writeFileSync(join(directory, "signature"), signature);

  const accepted = new Map<string, string>();
  const drafts = new Map<string, Draft>();
  function save(batch: MigrationBatch, draft: Draft, approved: boolean) {
    const path = join(directory, batch.id + ".json");
    const data = {
      accepted: approved,
      pendingReview: !approved && draft.pendingReview ? true : undefined,
      files: [...draft.previous],
      reviewed: !approved && draft.reviewed ? [...draft.reviewed] : undefined,
      guidance: approved ? undefined : draft.guidance,
      feedback: draft.feedback,
      reviewFeedback: draft.reviewFeedback,
    };
    if (approved) writeSources(join(run, "accepted"), draft.previous);
    writeCheckpoint(path, data);
    if (approved) {
      drafts.delete(batch.id);
      for (const [path, text] of draft.previous) accepted.set(path, text);
    } else {
      drafts.set(batch.id, draft);
      for (const file of batch.files)
        if (accepted.delete(file))
          rmSync(join(run, "accepted", tsPath(file)), { force: true });
    }
  }

  if (resume) {
    const state = join(resume, "state");
    if (readFileSync(join(state, "signature"), "utf8") !== signature)
      throw new Error(
        "Изменились кейс, коммит или план миграции. Нужен новый прогон.",
      );
    const affected = affectedBatches(batches, redo);
    for (const batch of batches) {
      const file = join(state, batch.id + ".json");
      if (!existsSync(file)) continue;
      const { item, previous, reviewed } = readBatch(file, batch);
      const restored = item.accepted && !affected.has(batch.id);
      const draft = {
        previous,
        pendingReview: item.pendingReview && !affected.has(batch.id),
        reviewed,
        guidance: redo === batch.id && guidance ? guidance : item.guidance,
        feedback: item.feedback,
        reviewFeedback: item.reviewFeedback,
      };
      if (!restored && item.accepted) {
        draft.feedback =
          "Повторная проверка после изменения партии или её зависимости. Проверь совместимость с текущими типами.";
        const diagnostic = join(resume, "final-error.txt");
        if (redo === batch.id && existsSync(diagnostic)) {
          draft.feedback +=
            "\nОшибка финальной проверки:\n" + readFileSync(diagnostic, "utf8");
        }
        draft.reviewFeedback = "";
      }
      save(batch, draft, restored);
    }
    if (redo && !drafts.has(redo))
      throw new Error(
        "У партии " + redo + " ещё нет контрольной точки для --redo.",
      );
  }
  return { save, accepted, drafts };
}
