import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { caseSchema } from "../../src/cases.js";
import { verifyFinal } from "../../src/migration/validation/runtime.js";
import {
  compareVitest,
  OutcomeMismatch,
} from "../../src/migration/validation/tests.js";
import { command, withTestLock } from "../../src/migration/process.js";
import {
  tsc,
  typeMetrics,
  writeConfig,
} from "../../src/migration/validation/types.js";

it("serializes full checks across runs and releases the case after errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "case-checks-"));
  let active = 0,
    peak = 0;
  try {
    const check = (fail: boolean) =>
      withTestLock(dir, async () => {
        peak = Math.max(++active, peak);
        await new Promise((resolve) => setTimeout(resolve, 50));
        active--;
        if (fail) throw new Error("failed suite");
      });
    const runs = await Promise.allSettled([check(true), check(false)]);
    expect(runs.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    expect(peak).toBe(1);
    await check(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("accepts only pinned declaration packages in the type overlay", () => {
  const typePackages = caseSchema.shape.typePackages;
  expect(typePackages.parse(["@types/proxy-from-env@1.0.4"])).toHaveLength(1);
  for (const invalid of [
    "--package-lock",
    "axios@1.2.3",
    "@types/../x@1.2.3",
    "@types/node@latest",
  ])
    expect(typePackages.safeParse([invalid]).success).toBe(false);
});

it("rejects public signatures that compile to JS but cannot emit declarations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "migration-declarations-"));
  try {
    writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
    writeFileSync(
      join(dir, "parse.ts"),
      "interface Options { x: number } export = (o: Options) => o.x;",
    );
    const entry = join(dir, "index.ts");
    const compile = () =>
      command(
        [process.execPath, tsc, "-p", "tsconfig.migration.json"],
        dir,
        join(dir, "tsc.log"),
      );
    const prefix = "import parse = require('./parse'); ";
    writeFileSync(entry, prefix + "export = {parse};");
    writeConfig(dir, ["index.js"]);
    await compile();
    writeConfig(dir, ["index.js"], undefined, true);
    await expect(compile()).rejects.toThrow("TS4082");
    writeFileSync(
      entry,
      prefix + "const api: {parse: typeof parse} = {parse}; export = api;",
    );
    await compile();
    expect(
      readFileSync(join(dir, ".migration-types/index.d.ts"), "utf8"),
    ).toContain("typeof parse");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

it("compares the names, outcomes and causes of failures even if Vitest exits with 1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vitest-report-"));
  const good = { name: "node | valid", status: "passed", errors: [] };
  const bad = {
    name: "webkit | date",
    status: "failed",
    errors: ["Expected a different date"],
  };
  const skipped = { name: "node | later", status: "skipped", errors: [] };
  const check = (tests: object[], label = "final", code = 1) =>
    compareVitest(
      dir,
      [
        process.execPath,
        "-e",
        `require('node:fs').writeFileSync('.migration-tests.json',JSON.stringify(${JSON.stringify(tests)}));process.exitCode=${code}`,
        "--",
      ],
      dir,
      label,
      join(dir, "test.log"),
    );
  try {
    await check([good, bad, skipped], "baseline");
    await check([skipped, bad, good]);
    await check([
      skipped,
      bad,
      { ...good, errors: ["Error: Premature close"] },
    ]);
    await expect(check([good, bad])).rejects.toThrow("расходятся");
    await expect(
      check([good, skipped, { ...bad, name: "firefox | date" }]),
    ).rejects.toThrow("расходятся");
    await expect(
      check([good, skipped, { ...bad, errors: ["another error"] }]),
    ).rejects.toThrow("расходятся");
    await expect(
      check([good, bad, { ...skipped, status: "passed" }]),
    ).rejects.toThrow("расходятся");
    await expect(check([good])).rejects.toThrow("ошибка процесса");
    await expect(check([good, bad, skipped], "final", 2)).rejects.toThrow(
      "Журнал",
    );
    const fixed = { ...bad, status: "passed", errors: [] };
    await expect(
      check([good, fixed, skipped], "final", 0),
    ).rejects.toBeInstanceOf(OutcomeMismatch);
    await check([good, fixed, skipped], "baseline-repeat", 0);
    await check([good, fixed, skipped], "final-repeat", 0);
    await expect(check([good, bad, skipped], "final-repeat")).rejects.toThrow(
      "расходятся",
    );
    const extra = { ...good, status: "failed", errors: ["transient failure"] };
    await expect(check([extra, fixed, skipped])).rejects.toBeInstanceOf(
      OutcomeMismatch,
    );
    await expect(
      check([good, bad, skipped], "baseline-repeat"),
    ).rejects.toThrow("не воспроизвелось");
    await expect(check([good, bad], "baseline-repeat")).rejects.toThrow(
      "набор тестов",
    );
    await check([extra, fixed, skipped], "baseline-repeat");
    await check([extra, fixed, skipped], "final-repeat");
    await check([bad, fixed, good], "baseline");
    await expect(check([bad, bad, good])).rejects.toBeInstanceOf(
      OutcomeMismatch,
    );
    await expect(check([bad, fixed, good], "baseline-repeat")).rejects.toThrow(
      "не воспроизвелось",
    );
    await expect(
      compareVitest(
        dir,
        [process.execPath, "-e", "process.exit(1)"],
        dir,
        "final",
        join(dir, "test.log"),
      ),
    ).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rechecks JS and TS once after a change in Vitest outcomes", async () => {
  const accepted = new Map([["entry.js", "export {};"]]);
  const calls: string[] = [];
  const events: string[] = [];
  await verifyFinal(
    async (files, label) => {
      calls.push(label);
      if (label === "baseline-repeat") expect(files.size).toBe(0);
      else expect(files).toBe(accepted);
      if (label === "final") throw new OutcomeMismatch("transient");
    },
    accepted,
    ({ status }) => events.push(status),
  );
  expect(calls).toEqual(["final", "baseline-repeat", "final-repeat"]);
  expect(events).toEqual(["comparison_repeat", "matched_after_repeat"]);
});

it("propagates a failed second comparison without a third attempt", async () => {
  const calls: string[] = [];
  const events: string[] = [];
  await expect(
    verifyFinal(
      async (_, label) => {
        calls.push(label);
        if (label.startsWith("final")) throw new OutcomeMismatch(label);
      },
      new Map([["entry.js", "export {};"]]),
      ({ status }) => events.push(status),
    ),
  ).rejects.toThrow("final-repeat");
  expect(calls).toEqual(["final", "baseline-repeat", "final-repeat"]);
  expect(events).toEqual(["comparison_repeat"]);
});

it("checks real types and comments independently from review", () => {
  const measure = (text: string) => typeMetrics(new Map([["file.js", text]]));
  expect(
    measure('const s = "any // @ts-ignore"; const n = (s as string)!;'),
  ).toEqual({ explicitAny: 0, assertions: 1, throughUnknown: 0, nonNull: 1 });
  expect(measure("const value = (x as unknown) as string;")).toMatchObject({
    assertions: 2,
    throughUnknown: 1,
  });
  expect(() => measure("const v: Array<any> = [];")).toThrow("file.ts:1");
  expect(() =>
    measure("const s = `foo${42}`;\n// @ts-ignore\nconst v: string = 1;"),
  ).toThrow("подавление");
  expect(() => measure("const s = `foo${42}\n// @ts-ignore`;")).not.toThrow();
  expect(() => measure('// @ts-expect-error\nconst n: number = "x";')).toThrow(
    "подавление",
  );
});
