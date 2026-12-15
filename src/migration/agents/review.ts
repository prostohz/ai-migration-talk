import { z } from "zod";
import type { Review } from "../orchestrator.js";

const finding = z.strictObject({
  file: z.string(),
  line: z.int().positive(),
  example: z.string().trim().min(1),
  acceptance: z.string().trim().min(1),
});
const common = {
  decision: z.enum(["approve", "request_changes"]),
  notes: z.array(z.string()),
};
export const reviewSchema = z.strictObject({
  ...common,
  findings: z.array(finding),
});
export const recheckSchema = z.strictObject({
  ...common,
  resolutions: z.array(
    z.strictObject({
      index: z.int().positive(),
      status: z.enum(["resolved", "open"]),
      evidence: z.string().trim().min(1),
    }),
  ),
  regressions: z.array(finding),
});

function recheck(result: unknown, previous: string) {
  const { decision, notes, resolutions, regressions } =
    recheckSchema.parse(result);
  const prior = z.array(finding).nonempty().parse(JSON.parse(previous));
  resolutions.sort((a, b) => a.index - b.index);
  if (
    prior.length !== resolutions.length ||
    resolutions.some((item, i) => item.index !== i + 1)
  )
    throw new Error("Нужно решение по каждому замечанию прошлого ревью.");
  const open = resolutions.flatMap(({ status, evidence }, i) =>
    status === "resolved"
      ? []
      : [{ ...prior[i], example: prior[i].example + "\n" + evidence }],
  );
  return { decision, notes, findings: [...open, ...regressions] };
}

export function parseReview(
  result: unknown,
  files: string[],
  previous?: string,
): Review {
  const review = previous
    ? recheck(result, previous)
    : reviewSchema.parse(result);
  if (
    (review.decision === "approve") !== (review.findings.length === 0) ||
    review.findings.some((item) => !files.includes(item.file))
  )
    throw new Error(
      "Решение ревьюера противоречит замечаниям или затрагивает чужие файлы.",
    );
  return review;
}
