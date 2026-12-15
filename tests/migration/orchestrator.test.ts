import { expect, it } from "vitest";
import type { MigrationBatch } from "../../src/planner/index.js";
import {
  AgentUnavailable,
  runBatches,
} from "../../src/migration/orchestrator.js";

const batch = (id: string, dependsOn: string[] = []): MigrationBatch => ({
  id,
  dependsOn,
  files: [id + ".js"],
  lines: 1,
});

it("stops identical rejected proposals without another reviewer call", async () => {
  let reviews = 0;
  const events: string[] = [];
  await expect(
    runBatches(
      [batch("a"), batch("b")],
      {
        async migrate({ batch }) {
          return new Map([[batch.files[0], "same"]]);
        },
        async check() {},
        async review({ batch }) {
          if (batch.id === "b") return { decision: "approve", findings: [] };
          reviews++;
          return {
            decision: "request_changes",
            findings: [
              { file: "a.ts", line: 1, example: "same", acceptance: "fix" },
            ],
          };
        },
        event(id, status) {
          events.push(id + " " + status);
        },
      },
      1,
      8,
    ),
  ).rejects.toThrow("повторная отправка");
  expect(reviews).toBe(2);
  expect(events).toContain("a stalled");
  expect(events).toContain("b accepted");
});

it("starts both sides of a cycle and checks their union before acceptance", async () => {
  const started: string[] = [];
  const checked: string[][] = [];
  const result = await runBatches(
    [batch("a", ["b"]), batch("b", ["a"])],
    {
      context(b) {
        return new Map([[b.id, "contract"]]);
      },
      async migrate({ batch: b, context }) {
        started.push(b.id);
        expect(context.get(b.id)).toBe("contract");
        await Promise.resolve();
        expect(started).toHaveLength(2);
        return new Map([[b.files[0], "content"]]);
      },
      async check(files) {
        checked.push([...files.keys()].sort());
      },
      async review() {
        return { decision: "approve", findings: [] };
      },
      event() {},
    },
    2,
    1,
  );
  expect(checked).toEqual([["a.js"], ["b.js"], ["a.js", "b.js"]]);
  expect(result.size).toBe(2);
});

it("retries an integration failure without accepting the incompatible version", async () => {
  const accepted: string[] = [];
  const result = await runBatches(
    [batch("a"), batch("b")],
    {
      async migrate({ batch, number, feedback }) {
        if (number === 2) expect(feedback).toBe("conflict");
        return new Map([[batch.files[0], batch.id + number]]);
      },
      async check(files, label) {
        if (label.endsWith("-integration")) {
          expect([...files.values()]).toEqual(["a1", "b1"]);
          throw new Error("conflict");
        }
      },
      async review() {
        return { decision: "approve", findings: [] };
      },
      save(batch, draft, approved) {
        if (approved) accepted.push(draft.previous.get(batch.files[0])!);
      },
      event() {},
    },
    2,
    2,
  );
  expect(accepted).toEqual(["a1", "b2"]);
  expect([...result.values()]).toEqual(accepted);
});

it("finishes other batches even if an imported module fails review", async () => {
  const seen: string[] = [];
  const accepted: string[] = [];
  await expect(
    runBatches(
      [batch("a"), batch("b", ["a"]), batch("c", ["b"])],
      {
        async migrate({ batch }) {
          seen.push(batch.id);
          return new Map([[batch.files[0], "ts"]]);
        },
        async check() {},
        async review({ batch }) {
          if (batch.id !== "a") return { decision: "approve", findings: [] };
          return {
            decision: "request_changes",
            findings: [
              {
                file: "a.ts",
                line: 1,
                example: "example",
                acceptance: "criterion",
              },
            ],
          };
        },
        event(id, status) {
          if (status === "accepted") accepted.push(id);
        },
      },
      1,
      2,
    ),
  ).rejects.toThrow(/Принято партий: 2\/3[\s\S]*исчерпаны попытки/);
  expect(seen).toEqual(["a", "a", "b", "c"]);
  expect(accepted).toEqual(["b", "c"]);
});

it("retains the last review when a correction causes a compiler error", async () => {
  const feedback: string[] = [];
  await runBatches(
    [batch("a")],
    {
      async migrate(attempt) {
        feedback.push(attempt.reviewFeedback);
        return new Map([["a.js", String(attempt.number)]]);
      },
      async check(files) {
        if (files.get("a.js") === "2") throw new Error("TS7006");
      },
      async review({ number }) {
        if (number === 1)
          return {
            decision: "request_changes",
            findings: [
              {
                file: "a.ts",
                line: 1,
                example: "bad result",
                acceptance: "fix",
              },
            ],
          };
        return { decision: "approve", findings: [] };
      },
      event() {},
    },
    1,
    3,
  );
  expect(feedback[1]).toContain("bad result");
  expect(feedback[2]).toBe(feedback[1]);
});

it("applies the limit only to new work and respects the worker count", async () => {
  let active = 0;
  let peak = 0;
  const result = await runBatches(
    [
      batch("a"),
      batch("b", ["a"]),
      batch("c", ["b"]),
      batch("d", ["b"]),
      batch("e", ["b"]),
    ],
    {
      async migrate({ batch: b }) {
        peak = Math.max(++active, peak);
        await Promise.resolve();
        active--;
        return new Map([[b.files[0], "ts"]]);
      },
      async check() {},
      async review() {
        return { decision: "approve", findings: [] };
      },
      event() {},
    },
    2,
    1,
    { accepted: new Map([["a.js", "old"]]), drafts: new Map() },
    3,
  );
  expect([...result.keys()]).toEqual(["a.js", "b.js", "c.js", "d.js"]);
  expect(peak).toBe(2);
});

it("stops scheduling when the agent process is unavailable but saves active work", async () => {
  const started: string[] = [];
  const accepted: string[] = [];
  await expect(
    runBatches(
      [batch("a"), batch("b"), batch("c")],
      {
        async migrate({ batch }) {
          started.push(batch.id);
          if (batch.id === "a") throw new AgentUnavailable("Codex offline");
          return new Map([[batch.files[0], "ts"]]);
        },
        async check() {},
        async review() {
          return { decision: "approve", findings: [] };
        },
        event(id, status) {
          if (status === "accepted") accepted.push(id);
        },
      },
      2,
      3,
    ),
  ).rejects.toThrow("Codex offline");
  expect(started).toEqual(["a", "b"]);
  expect(accepted).toEqual(["b"]);
});
