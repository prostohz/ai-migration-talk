import { expect, it } from "vitest";
import { parseReview } from "../../src/migration/agents/review.js";

const finding = {
  file: "a.ts",
  line: 2,
  example: "test input",
  acceptance: "same output",
};
const previous = JSON.stringify([finding]);
const approved = {
  decision: "approve",
  notes: ["optional simplification"],
  resolutions: [{ index: 1, status: "resolved", evidence: "equal output" }],
  regressions: [],
};

it("requires one explicit resolution for each prior finding", () => {
  const check = (result: unknown) => parseReview(result, ["a.ts"], previous);
  expect(check(approved)).toEqual({
    decision: "approve",
    notes: approved.notes,
    findings: [],
  });
  expect(() => check({ ...approved, resolutions: [] })).toThrow(/каждому/);
  expect(() =>
    check({
      ...approved,
      resolutions: [...approved.resolutions, ...approved.resolutions],
    }),
  ).toThrow(/каждому/);
  const resolutions = [{ index: 1, status: "open", evidence: "still fails" }];
  expect(() => check({ ...approved, resolutions })).toThrow(/противоречит/);
  const open = check({ ...approved, resolutions, decision: "request_changes" });
  expect(open.findings[0]).toMatchObject({
    acceptance: finding.acceptance,
    example: expect.stringContaining("still fails"),
  });
});

it("rejects new regressions even if all past blockers are resolved", () => {
  const result = { ...approved, regressions: [finding] };
  expect(() => parseReview(result, ["a.ts"], previous)).toThrow(/противоречит/);
  const request = { ...result, decision: "request_changes" };
  expect(parseReview(request, ["a.ts"], previous).findings).toEqual([finding]);
  expect(() => parseReview(request, ["b.ts"], previous)).toThrow(/чужие/);
});
