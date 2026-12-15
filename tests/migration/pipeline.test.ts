import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import type { Attempt, Review } from "../../src/migration/orchestrator.js";
import { caseSchema } from "../../src/cases.js";
import { runMigration } from "../../src/migration/pipeline.js";

it("returns compiler, test and independent review feedback before publishing the tested TS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "migration-test-"));
  const source = join(dir, "source");
  const target = join(dir, "target");
  const file = "lib/add.js";
  const reviewContract = async (): Promise<Review> => ({
    decision: "approve",
    findings: [],
  });
  const design = async () => ({
    declarations: [
      { file, text: "declare function add(n:number): number; export = add;" },
    ],
    requirements: [],
  });
  const original = "module.exports = n => n + 1;\n";
  const good = "const add = (n: number): number => n + 1; export = add;\n";
  try {
    mkdirSync(join(source, "lib"), { recursive: true });
    mkdirSync(target);
    writeFileSync(join(target, ".gitkeep"), "");
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({ name: "test-case", version: "1.0.0", type: "commonjs" }),
    );
    writeFileSync(join(source, file), original);
    writeFileSync(join(source, "LICENSE"), "fixture license");
    writeFileSync(
      join(source, "test.cjs"),
      "require('node:assert/strict').equal(require('./lib/add')(2), 3);\n",
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
    const config = caseSchema.parse({
      id: "fixture",
      name: "Fixture",
      repository: source,
      commit: git("rev-parse", "HEAD"),
      sourceDir: "source",
      targetDir: "target",
      include: ["lib/**/*.js"],
      declarations: true,
      maxLines: 10,
      setup: [],
      test: [process.execPath, "test.cjs"],
    });
    const options = {
      config,
      caseDir: dir,
      runsDir: join(dir, "runs"),
      jobs: 2,
      maxAttempts: 5,
    };
    const feedback: string[] = [];
    const reviewed: number[] = [];
    await expect(
      runMigration(
        {
          ...options,
          config: {
            ...config,
            test: [process.execPath, "-e", "throw Error('baseline failed')"],
          },
        },
        () => {
          throw new Error("unexpected agent");
        },
      ),
    ).rejects.toThrow("baseline failed");
    const { run } = await runMigration(options, () => ({
      design,
      reviewContract,
      async migrate(a: Attempt) {
        expect(existsSync(join(target, "lib/add.ts"))).toBe(false);
        feedback.push(a.feedback);
        const versions = [
          "// @ts-nocheck\n" + good,
          good.replace("n: number", "n"),
          good.replace("+ 1", "+ 2"),
          good,
          good,
        ];
        return new Map([[file, versions[a.number - 1]]]);
      },
      async review(a): Promise<Review> {
        reviewed.push(a.number);
        return a.number === 4
          ? {
              decision: "request_changes",
              findings: [
                {
                  file: "lib/add.ts",
                  line: 1,
                  example: "review example",
                  acceptance: "review criterion",
                },
              ],
            }
          : { decision: "approve", findings: [] };
      },
    }));
    expect(feedback[1]).toContain("подавление диагностики");
    expect(feedback[2]).toContain("TS7006");
    expect(feedback[3]).toContain("AssertionError");
    expect(feedback[4]).toContain("review criterion");
    expect(reviewed).toEqual([4, 5]);
    expect(readFileSync(join(target, "lib/add.ts"), "utf8")).toBe(good);
    expect(readFileSync(join(target, "LICENSE"), "utf8")).toBe(
      "fixture license",
    );
    expect(readFileSync(join(source, file), "utf8")).toBe(original);
    expect(readFileSync(join(run, "runtime", file), "utf8")).not.toBe(original);
    expect(readFileSync(join(run, "compiled/lib/add.d.ts"), "utf8")).toContain(
      "n: number",
    );
    await expect(runMigration(options)).rejects.toThrow("уже занят");
    await runMigration({ ...options, verify: true }, () => {
      throw new Error("unexpected agent");
    });
    writeFileSync(join(target, "lib/add.ts"), good.replace("+ 1", "+ 9"));
    await expect(runMigration({ ...options, verify: true })).rejects.toThrow(
      "AssertionError",
    );
    const fast = {
      ...options,
      config: {
        ...config,
        targetDir: "after-fix",
        batchTest: [process.execPath, "-e", "require('./lib/add')"],
      },
    };
    let failedRun = "";
    await expect(
      runMigration(fast, (_config, run) => {
        failedRun = basename(run);
        return {
          design,
          reviewContract,
          async migrate() {
            return new Map([[file, good.replace("+ 1", "+ 9")]]);
          },
          async review() {
            return { decision: "approve", findings: [] };
          },
        };
      }),
    ).rejects.toThrow("AssertionError");
    expect(existsSync(join(dir, "after-fix"))).toBe(false);
    await runMigration(
      { ...fast, resume: failedRun, redo: "batch-1", feedback: "Check add(2)" },
      () => ({
        design,
        reviewContract,
        async migrate({ feedback, previous, guidance }) {
          expect(guidance).toBe("Check add(2)");
          expect(feedback).toContain("AssertionError");
          expect(previous.get(file)).toContain("+ 9");
          return new Map([[file, good]]);
        },
        async review() {
          return { decision: "approve", findings: [] };
        },
      }),
    );
    expect(readFileSync(join(dir, "after-fix/lib/add.ts"), "utf8")).toBe(good);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
