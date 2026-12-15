import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkpoints } from "../../src/migration/checkpoints.js";
import {
  AgentUnavailable,
  runBatches,
} from "../../src/migration/orchestrator.js";
import { migrationPlan } from "../../src/migration/plan.js";

const graph = {
  files: ["a.js", "b.js", "c.js", "d.js"].map((path) => ({ path, lines: 2 })),
  edges: [
    { importer: "b.js", dependency: "a.js" },
    { importer: "c.js", dependency: "b.js" },
    { importer: "b.js", dependency: "c.js" },
    { importer: "d.js", dependency: "b.js" },
  ],
};
const { batches } = migrationPlan(graph, 2);

it("rechecks the saved candidate after an interrupted review without regenerating it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "resume-review-"));
  const run = () => mkdtempSync(join(dir, "run-"));
  const plan = batches.slice(0, 1);
  try {
    const first = run();
    const initial = checkpoints(first, plan, {});
    let checks = 0;
    const gates = {
      async check() {
        checks++;
      },
      event() {},
    };
    await expect(
      runBatches(
        plan,
        {
          ...gates,
          save: initial.save,
          async migrate() {
            return new Map([["a.js", "candidate"]]);
          },
          async review() {
            throw new AgentUnavailable("offline");
          },
        },
        1,
        1,
      ),
    ).rejects.toThrow("offline");
    const restored = checkpoints(run(), plan, {}, first);
    const accepted = await runBatches(
      plan,
      {
        ...gates,
        save: restored.save,
        async migrate() {
          throw new Error("unexpected worker");
        },
        async review() {
          return { decision: "approve", findings: [] };
        },
      },
      1,
      1,
      restored,
    );
    expect(checks).toBe(2);
    expect(accepted.get("a.js")).toBe("candidate");
    const redo = checkpoints(run(), plan, {}, first, "batch-1");
    expect(redo.drafts.get("batch-1")?.pendingReview).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("retains the real dependencies when a cycle spans several batches", () => {
  expect(batches.map((b) => [b.files, b.dependsOn])).toEqual([
    [["a.js"], []],
    [["b.js"], ["batch-1", "batch-3"]],
    [["c.js"], ["batch-2"]],
    [["d.js"], ["batch-2"]],
  ]);
});

it("recovers the proposal and findings from disk and invalidates consumers on redo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "checkpoints-"));
  const run = () => mkdtempSync(join(dir, "run-"));
  const key = { commit: "one" };
  try {
    const first = run();
    const initial = checkpoints(first, batches, key);
    const gates = {
      async check() {},
      event() {},
      save: initial.save,
    };
    await expect(
      runBatches(
        batches,
        {
          ...gates,
          async migrate({ batch }) {
            return new Map([[batch.files[0], "draft"]]);
          },
          async review({ batch }) {
            if (batch.id === "batch-2")
              return {
                decision: "request_changes",
                findings: [
                  {
                    file: "b.ts",
                    line: 1,
                    example: "error",
                    acceptance: "fix",
                  },
                ],
              };
            return { decision: "approve", findings: [] };
          },
        },
        2,
        1,
      ),
    ).rejects.toThrow("fix");
    expect(readFileSync(join(first, "accepted", "a.ts"), "utf8")).toBe("draft");
    expect(() => checkpoints(run(), batches, { commit: "two" }, first)).toThrow(
      /план/,
    );
    const second = run();
    const restored = checkpoints(second, batches, key, first);
    const started: string[] = [];
    await runBatches(
      batches,
      {
        ...gates,
        save: restored.save,
        async migrate({ batch, previous, feedback }) {
          started.push(batch.id);
          if (batch.id === "batch-2") {
            expect(previous.get("b.js")).toBe("draft");
            expect(feedback).toContain("fix");
          }
          return new Map([[batch.files[0], "approved"]]);
        },
        async review() {
          return { decision: "approve", findings: [] };
        },
      },
      2,
      1,
      restored,
    );
    expect(started).toEqual(["batch-2"]);
    const third = run();
    const guidance = "The caller in c.js also passes null";
    const redo = checkpoints(third, batches, key, second, "batch-3", guidance);
    expect([...redo.accepted.keys()]).toEqual(["a.js"]);
    expect([...redo.drafts.keys()]).toEqual(["batch-2", "batch-3", "batch-4"]);
    const resumed = checkpoints(run(), batches, key, third);
    expect(resumed.drafts.get("batch-3")?.guidance).toBe(guidance);
    expect(resumed.drafts.get("batch-2")?.guidance).toBeUndefined();
    const empty = run();
    checkpoints(empty, batches, key);
    expect(() => checkpoints(run(), batches, key, empty, "batch-4")).toThrow(
      /контрольной точки/,
    );
    const file = join(second, "state", "batch-1.json");
    writeFileSync(file, readFileSync(file, "utf8").replace("draft", "changed"));
    expect(() => checkpoints(run(), batches, key, second)).toThrow(
      /Повреждена/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
