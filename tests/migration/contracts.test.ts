import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it, expect, afterEach } from "vitest";
import { runMigration } from "../../src/migration/pipeline.js";
import { AgentUnavailable } from "../../src/migration/orchestrator.js";
import {
  agreeContracts,
  type ContractReviewRequest,
  type DesignRequest,
} from "../../src/migration/contracts/agreement.js";
import { checkImplementation } from "../../src/migration/contracts/compiler.js";
import { DesignAttempts } from "../../src/migration/contracts/attempts.js";
import { designInOrder } from "../../src/migration/contracts/schedule.js";
import { agentContext } from "../../src/migration/context/context.js";
import { migrationPlan } from "../../src/migration/plan.js";
import { buildCodeGraph } from "../../src/planner/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const a = "lib/a.js",
  b = "lib/b.js",
  c = "lib/c.js";
const source: Record<string, string> = {
  [a]: "import {parse} from './b.js'; export function fallback(){return 0} export function read(){return parse(null)}",
  [b]: "import {fallback} from './a.js'; export function parse(x){return x===null ? fallback() : x.length}",
  [c]: "import {parse} from './b.js'; export function count(){return parse('abc')}",
};
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "two-pass-"));
  dirs.push(dir);
  const root = join(dir, "source");
  mkdirSync(join(root, "lib"), { recursive: true });
  for (const [file, text] of Object.entries(source))
    writeFileSync(join(root, file), text);
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(root, "test.js"),
    "import {read} from './lib/a.js'; import {count} from './lib/c.js'; if(read() !== 0 || count() !== 3) throw Error('incompatible');",
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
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
  return {
    config: {
      id: "sample",
      name: "Sample",
      commit: git("rev-parse", "HEAD"),
      repository: root,
      sourceDir: "source",
      targetDir: "target",
      include: ["lib/*.js"],
      exclude: [],
      maxLines: 1,
      setup: [],
      test: [process.execPath, "test.js"],
    },
    runsDir: join(dir, "runs"),
    caseDir: dir,
    jobs: 3,
    maxAttempts: 2,
  };
}
async function reviewContract() {
  return { decision: "approve" as const, findings: [] };
}

function design({ batch, edges }: DesignRequest, narrow = false) {
  const file = batch.files[0];
  const declarations: Record<string, string> = {
    [a]: "export declare function fallback(): number; export declare function read(): number;",
    [b]: `export declare function parse(x: ${narrow ? "string" : "string | null"}): number;`,
    [c]: "export declare function count(): number;",
  };
  return {
    declarations: [{ file, text: declarations[file] }],
    requirements: edges.map((edge) => ({
      ...edge,
      code:
        "const n:number = dependency." +
        (file === a
          ? "parse(null)"
          : file === b
            ? "fallback()"
            : "parse('abc')") +
        ";",
    })),
  };
}

it("starts ready branches without waiting for unrelated work and respects the job limit", async () => {
  const batch = (id: string, ...dependsOn: string[]) => ({
    id,
    dependsOn,
    files: [id + ".js"],
    lines: 1,
  });
  const batches = [
    batch("end", "branch", "slow"),
    batch("branch", "base"),
    batch("slow"),
    batch("base"),
    batch("independent"),
  ];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  const reviewing = new Set<string>();
  let peak = 0;
  const finished = new Set<string>();
  const run = designInOrder(batches, 2, {
    async design({ id, dependsOn }) {
      expect(dependsOn.every((dep) => finished.has(dep))).toBe(true);
      started.push(id);
    },
    check: () => true,
    async review({ id }) {
      reviewing.add(id);
      peak = Math.max(peak, reviewing.size);
      if (id === "slow") await gate;
      else await Promise.resolve();
      reviewing.delete(id);
    },
    publish(members) {
      for (const { id } of members) finished.add(id);
      return true;
    },
  });
  const initial = [...started];
  await new Promise<void>((resolve) => setImmediate(resolve));
  const beforeRelease = [...started];
  release();
  await run;
  expect(peak).toBe(2);
  expect(initial).toEqual(["slow", "base"]);
  expect(beforeRelease).toEqual(["slow", "base", "independent", "branch"]);
  expect(started.at(-1)).toBe("end");
});

it("agrees on all consumers before starting implementations, including circular imports", async () => {
  const options = fixture();
  const starts = new Set<string>();
  let ready!: () => void;
  const parallel = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let resolved = false;
  const attempts: string[] = [];
  const { run } = await runMigration(options, (_config, dir) => ({
    reviewContract,
    async design(request) {
      const file = request.batch.files[0];
      const contracts = join(dir, "contracts");
      expect(starts.size).toBe(0);
      expect(request.context.get(file)).toBe(source[file]);
      expect(request.context.has("contract.json")).toBe(false);
      if (file === c) {
        expect(resolved).toBe(true);
        expect(request.context.get("lib/b.d.ts")).toBe(
          "export declare function parse(x: string | null): number;",
        );
        expect(readFileSync(join(contracts, "lib/b.d.ts"), "utf8")).toBe(
          request.context.get("lib/b.d.ts"),
        );
        const index = join(contracts, request.batch.dependsOn[0] + ".json");
        expect(JSON.parse(readFileSync(index, "utf8"))).toMatchObject({
          declarations: ["lib/b.d.ts"],
          requirements: [{ importer: b, dependency: a }],
        });
        expect(existsSync(join(contracts, "requirements.json"))).toBe(false);
      }
      if (request.previous) {
        expect(file).toBe(b);
        expect(existsSync(join(contracts, "lib/a.d.ts"))).toBe(false);
        expect(existsSync(join(contracts, "lib/b.d.ts"))).toBe(false);
        expect(request.context.get("lib/a.d.ts")).toContain(
          "fallback(): number",
        );
        expect(request.feedback).toContain("TS2345");
        expect(request.incoming.map((r) => r.importer)).toEqual([a]);
        resolved = true;
      }
      return design(request, !request.previous);
    },
    async migrate({ batch, context, number, feedback }) {
      const file = batch.files[0];
      expect(resolved).toBe(true);
      expect([...context.keys()].filter((f) => f.endsWith(".js"))).toEqual([
        file,
      ]);
      starts.add(file);
      if (starts.size === 3) ready();
      await parallel;
      if (file !== b)
        expect(context.get("lib/b.d.ts")).toContain("string | null");
      if (file === b && number === 2) expect(feedback).toContain("контракт");
      attempts.push(file);
      return new Map([
        [
          file,
          source[file].replace(
            "parse(x)",
            number === 1 ? "parse(x: string)" : "parse(x: string | null)",
          ),
        ],
      ]);
    },
    async review() {
      return { decision: "approve", findings: [] };
    },
  }));
  expect(attempts.filter((f) => f === b)).toHaveLength(2);
  expect(readFileSync(join(run, "contracts/lib/b.d.ts"), "utf8")).toContain(
    "string | null",
  );
  expect(
    JSON.parse(readFileSync(join(run, "contracts/requirements.json"), "utf8")),
  ).toHaveLength(3);
  expect(existsSync(join(options.caseDir, "target/lib/b.d.ts"))).toBe(false);
}, 30000);

function contractFixture(files: Record<string, string>) {
  const run = mkdtempSync(join(tmpdir(), "batch-contracts-"));
  dirs.push(run);
  const root = join(run, "source");
  mkdirSync(join(root, "lib"), { recursive: true });
  for (const [file, text] of Object.entries(files))
    writeFileSync(join(root, file), text);
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  mkdirSync(join(run, "state"));
  const graph = buildCodeGraph({ rootDir: root, include: ["lib/*.js"] });
  return {
    run,
    root,
    plan: migrationPlan(graph, 1),
    context: agentContext(root, graph),
  };
}

it("checks a replacement declaration against earlier consumers before review", async () => {
  const { context, ...options } = contractFixture({
    [a]: "export const read = () => 'ok';",
    [b]: "import {read} from './a.js'; export const copy = read();",
    [c]: "export {copy} from './b.js';",
    "lib/c.d.ts": "export type Value = string; export const copy: Value;",
  });
  const reviews: string[] = [];
  await agreeContracts({
    ...options,
    jobs: 1,
    maxAttempts: 2,
    record() {},
    designer: {
      context,
      async design({ batch, edges, previous, feedback, context }) {
        const file = batch.files[0];
        if (file === c) {
          expect(context.get("type-checks.txt")).toContain("lib/b.usage-0.ts");
          expect(context.get("lib/b.usage-0.ts")).toContain(
            "dependency.read()",
          );
          expect(context.get("lib/a.d.ts")).toContain("function read");
        }
        if (previous) {
          expect(file).toBe(c);
          expect(feedback).toContain("lib/c.d.ts");
          expect(feedback).toContain("dependency.read()");
        }
        const types: Record<string, string> = {
          [a]: "export function read(): import('./c.js').Value;",
          [b]: "export const copy: string;",
          [c]: `export {copy} from './b.js'; export type Value = ${previous ? "string" : "number"};`,
        };
        return {
          declarations: [{ file, text: types[file] }],
          requirements: edges.map((edge) => ({
            ...edge,
            code:
              file === b
                ? "const value: string = dependency.read(); const copy: import('./c.js').Value = value;"
                : "const value: string = dependency.copy;",
          })),
        };
      },
      async reviewContract({ batch, design, context }) {
        reviews.push(batch.files[0]);
        if (batch.files[0] === c)
          expect(context.has("type-checks.txt")).toBe(true);
        expect(design.declarations[0].text).not.toContain("number");
        return reviewContract();
      },
    },
  });
  expect(reviews).toEqual([a, b, c]);
}, 15000);

it("holds an entire cycle for JS review and only reviews the changed contract again", async () => {
  const { context, ...options } = contractFixture(source);
  const reviews: string[] = [];
  const extra = "const additional: number = dependency.parse('abc');";
  const disputed = "const additional: string = dependency.parse('abc');";
  const finding = {
    file: a,
    line: 1,
    example: "read() returns 0, not a string",
    acceptance: "read(): number",
  };
  let approved = false;
  await agreeContracts({
    ...options,
    jobs: 2,
    maxAttempts: 3,
    record() {},
    designer: {
      context,
      async design(request) {
        const result = design(request);
        const file = request.batch.files[0];
        if (file === c) expect(approved).toBe(true);
        if (file === b && request.previous) {
          expect(request.incoming[0].code).toContain(disputed);
          return result;
        }
        if (file === a && !request.previous) {
          result.declarations[0].text = result.declarations[0].text.replace(
            "read(): number",
            "read(): string",
          );
        } else if (request.previous) {
          expect(file).toBe(a);
          expect(request.feedback).toContain(finding.acceptance);
          expect(request.repairRequirements).toEqual([]);
          expect(request.extendRequirements).toEqual([a + " → " + b]);
          if (request.number === 3) {
            expect(request.feedback).toContain(disputed);
            expect(request.previous.requirements).toEqual(result.requirements);
          }
          result.requirements[0].code = request.number === 2 ? disputed : extra;
          expect(existsSync(join(options.run, "contracts/lib/b.d.ts"))).toBe(
            false,
          );
        }
        return result;
      },
      async reviewContract(request) {
        const file = request.batch.files[0];
        reviews.push(file);
        expect(request.context.get(file)).toBe(source[file]);
        if (file !== a) return reviewContract();
        expect(request.context.get("lib/b.d.ts")).toContain("string | null");
        expect(request.incoming.map((r) => r.importer)).toEqual([b]);
        if (!request.previous)
          return { decision: "request_changes", findings: [finding] };
        expect(request.previous.findings).toEqual([finding]);
        expect(request.previous.design.declarations[0].text).toContain(
          "read(): string",
        );
        expect(request.design.declarations[0].text).toContain(
          finding.acceptance,
        );
        expect(request.design.requirements[0].code).toBe(
          request.previous.design.requirements[0].code + "\n" + extra,
        );
        approved = true;
        return reviewContract();
      },
    },
  });
  expect(reviews.slice(0, 2).sort()).toEqual([a, b]);
  expect(reviews.slice(2)).toEqual([a, c]);
}, 15000);

it("resumes a complete draft pending review and preserves a rejection across interruptions", async () => {
  const { context, ...fixture } = contractFixture({
    [a]: "export const x = 1;",
  });
  const options = { ...fixture, jobs: 1, maxAttempts: 2, record() {} };
  const finding = {
    file: a,
    line: 1,
    example: "x === 1",
    acceptance: "x: number",
  };
  const draft = (type: string) => ({
    declarations: [{ file: a, text: `export declare const x: ${type};` }],
    requirements: [],
  });
  await expect(
    agreeContracts({
      ...options,
      designer: {
        context,
        async design() {
          return draft("string");
        },
        async reviewContract() {
          throw new AgentUnavailable("review offline");
        },
      },
    }),
  ).rejects.toThrow("review offline");
  await expect(
    agreeContracts({
      ...options,
      designer: {
        context,
        async design(request) {
          expect(request.feedback).toContain(finding.acceptance);
          throw new AgentUnavailable("design offline");
        },
        async reviewContract({ design }) {
          expect(design).toEqual(draft("string"));
          return { decision: "request_changes", findings: [finding] };
        },
      },
    }),
  ).rejects.toThrow("design offline");
  expect(existsSync(join(fixture.run, "contracts/lib/a.d.ts"))).toBe(false);
  const result = await agreeContracts({
    ...options,
    designer: {
      context,
      async design(request) {
        expect(request.feedback).toContain(finding.acceptance);
        return draft("number");
      },
      async reviewContract({ previous, design }) {
        expect(previous?.findings).toEqual([finding]);
        expect(design).toEqual(draft("number"));
        return reviewContract();
      },
    },
  });
  expect(result.declarations.get(a)).toContain("x: number");
}, 15000);

it("keeps helper types private in saved and restored declarations", async () => {
  const { context, ...fixture } = contractFixture({
    [a]: "export const x = 1;",
  });
  const options = { ...fixture, jobs: 1, maxAttempts: 1, record() {} };
  const text = "type Local = number; export declare const x: Local;";
  const agreement = await agreeContracts({
    ...options,
    designer: {
      context,
      reviewContract,
      async design() {
        return { declarations: [{ file: a, text }], requirements: [] };
      },
    },
  });
  const saved = readFileSync(join(fixture.run, "contracts/lib/a.d.ts"), "utf8");
  expect(saved).toBe(text + "\nexport {};");
  expect(agreement.declarations.get(a)).toBe(saved);
  expect((await agreeContracts(options)).declarations.get(a)).toBe(saved);
});

it("keeps the budget when requirements are reordered or restored", () => {
  const attempts = new DesignAttempts();
  const first = { importer: a, dependency: b, code: "dependency.parse(null);" };
  const second = { importer: c, dependency: b, code: "dependency.parse('c');" };
  const changed = { ...first, code: "dependency.parse(1);" };
  const draft = {
    declarations: [{ file: b, text: "export {};" }],
    requirements: [],
  };
  expect(attempts.next([first, second], draft, "A")).toEqual({
    attempt: 1,
    requirementAttempt: 1,
  });
  expect(attempts.next([changed, second], draft, "A")).toEqual({
    attempt: 2,
    requirementAttempt: 1,
  });
  expect(attempts.next([second, first], draft, "B")).toEqual({
    attempt: 3,
    requirementAttempt: 2,
  });
  expect(attempts.next([second, first], draft, "A")).toBeUndefined();
});

it("allows distinct rejected designs with the same diagnostic within one budget", async () => {
  const { context, ...options } = contractFixture({
    [a]: "export const x = 1;",
  });
  const types = ["any", "any | number", "number"];
  const attempts: number[] = [];
  await agreeContracts({
    ...options,
    jobs: 1,
    maxAttempts: 3,
    record({ status, requirementAttempt }) {
      if (status === "design") attempts.push(requirementAttempt!);
    },
    designer: {
      context,
      reviewContract,
      async design({ number }) {
        return {
          declarations: [
            { file: a, text: `export declare const x: ${types[number - 1]};` },
          ],
          requirements: [],
        };
      },
    },
  });
  expect(attempts).toEqual([1, 2, 3]);
});

it("gives a provider a fresh budget as successive consumers add requirements", async () => {
  const api = "lib/api.js";
  const { context, ...options } = contractFixture({
    [api]: "export function check(x) { return Boolean(x) }",
    [a]: "import {check} from './api.js'; export const ok = check('a');",
    [b]: "import {check} from './api.js'; import {ok as prev} from './a.js'; export const ok = prev && check('b');",
    [c]: "import {check} from './api.js'; import {ok as prev} from './b.js'; export const ok = prev && check('c');",
  });
  const requests: string[][] = [];
  const events: number[][] = [];
  const consumers: string[] = [];
  await agreeContracts({
    ...options,
    jobs: 2,
    maxAttempts: 1,
    record({ status, batch, attempt, requirementAttempt, requirements }) {
      if (status === "design" && batch === options.plan.owners.get(api))
        events.push([attempt!, requirementAttempt!, requirements!]);
    },
    designer: {
      context,
      reviewContract,
      async design({ batch, edges, incoming, number }) {
        const file = batch.files[0];
        if (file === api) {
          requests.push(incoming.map((r) => r.importer));
          expect(number).toBe(requests.length);
          const type =
            incoming
              .map((r) => JSON.stringify(basename(r.importer, ".js")))
              .join(" | ") || "never";
          return {
            declarations: [
              {
                file,
                text: `export declare function check(x: ${type}): boolean;`,
              },
            ],
            requirements: [],
          };
        }
        consumers.push(file);
        return {
          declarations: [{ file, text: "export declare const ok: boolean;" }],
          requirements: edges.map((edge) => ({
            ...edge,
            code:
              edge.dependency === api
                ? `dependency.check('${basename(file, ".js")}');`
                : "const ok: boolean = dependency.ok;",
          })),
        };
      },
    },
  });
  expect(consumers).toEqual([a, b, c]);
  expect(requests).toEqual([[], [a], [a, b], [a, b, c]]);
  expect(events).toEqual([
    [1, 1, 0],
    [2, 1, 1],
    [3, 1, 2],
    [4, 1, 3],
  ]);
}, 15000);

it("holds back downstream batches on a type mismatch and rechecks sibling consumers after resume", async () => {
  const api = "lib/url.js";
  const { context, ...fixture } = contractFixture({
    [api]: "export function check(url) { return Boolean(url) }",
    [a]: "import {check} from './url.js'; export const a = check(null);",
    [b]: "import {check} from './url.js'; export const b = check(new URL('https://example.org'));",
    [c]: "import {a} from './a.js'; import {b} from './b.js'; export const c = a || b;",
  });
  const calls: string[] = [];
  const reviewed: ContractReviewRequest[] = [];
  const types = [
    "string | URL",
    "string | null | undefined",
    "string | URL | null | undefined",
  ];
  const designer = {
    context,
    async reviewContract(request: ContractReviewRequest) {
      reviewed.push(request);
      return reviewContract();
    },
    async design(request: DesignRequest) {
      const file = request.batch.files[0];
      calls.push(file);
      if (file === api) {
        if (request.previous) {
          expect(request.feedback).toContain("TS2345");
          expect(request.incoming.map((r) => r.importer).sort()).toEqual([
            a,
            b,
          ]);
        }
        return {
          declarations: [
            {
              file,
              text: `export declare function check(url: ${types.shift()}): boolean;`,
            },
          ],
          requirements: [],
        };
      }
      const name = basename(file, ".js");
      return {
        declarations: [
          { file, text: `export declare const ${name}: boolean;` },
        ],
        requirements: request.edges.map((edge) => ({
          ...edge,
          code:
            file === a
              ? "declare const url: string | null | undefined; dependency.check(url);"
              : file === b
                ? "dependency.check(new URL('https://example.org'));"
                : `const value: boolean = dependency.${basename(edge.dependency, ".js")};`,
        })),
      };
    },
  };
  const options = { ...fixture, jobs: 2, designer, record() {} };
  await expect(agreeContracts({ ...options, maxAttempts: 1 })).rejects.toThrow(
    /Исчерпаны попытки[\s\S]*TS2345/,
  );
  expect(calls.filter((file) => file === api)).toHaveLength(2);
  expect(reviewed.filter((r) => r.batch.files[0] === api)).toHaveLength(1);
  expect(calls).not.toContain(c);
  const contracts = join(fixture.run, "contracts");
  for (const file of [api, a, b, c]) {
    expect(existsSync(join(contracts, file.replace(".js", ".d.ts")))).toBe(
      false,
    );
    expect(
      existsSync(join(contracts, fixture.plan.owners.get(file) + ".json")),
    ).toBe(false);
  }
  calls.length = 0;
  await agreeContracts({ ...options, maxAttempts: 1 });
  expect(calls).toEqual([api, c]);
  const versions = reviewed.filter((r) => r.batch.files[0] === api);
  expect(versions).toHaveLength(2);
  expect(versions[1].previous).toEqual({
    design: versions[0].design,
    findings: [],
  });
  expect(reviewed.filter((r) => r.batch.files[0] === b)).toHaveLength(1);
  expect(readFileSync(join(contracts, "lib/url.d.ts"), "utf8")).toContain(
    "string | URL | null | undefined",
  );
}, 15000);

it("repairs a draft import before retrying the consumer with the updated dependency", async () => {
  const { context, ...options } = contractFixture(source);
  const retries: string[] = [];
  await agreeContracts({
    ...options,
    jobs: 3,
    maxAttempts: 2,
    record() {},
    designer: {
      context,
      reviewContract,
      async design(request) {
        const result = design(request);
        const file = request.batch.files[0];
        if (request.previous) {
          retries.push(file);
          if (file === b) expect(request.feedback).toContain("TS2307");
        } else if (file === b) {
          result.declarations[0].text +=
            "export type { Missing } from './missing.js';";
        } else if (file === c) {
          expect(retries).toEqual([b]);
          expect(request.context.get("lib/b.d.ts")).toBe(
            "export declare function parse(x: string | null): number;",
          );
          result.requirements[0].code = "dependency.parse(unknownVariable);";
        }
        return result;
      },
    },
  });
  expect(retries).toEqual([b, c]);
}, 15000);

it("stops when the same draft fails again and never starts a worker", async () => {
  const options = { ...fixture(), maxAttempts: 5 };
  let calls = 0;
  const designed: string[] = [];
  await expect(
    runMigration(options, () => ({
      reviewContract,
      async design(request) {
        designed.push(request.batch.files[0]);
        return design(request, true);
      },
      async migrate() {
        calls++;
        throw Error("unexpected worker");
      },
      async review() {
        throw Error("unexpected reviewer");
      },
    })),
  ).rejects.toThrow(/контракт не согласован[\s\S]*Повторились[\s\S]*TS2345/);
  expect(calls).toBe(0);
  expect(designed.filter((file) => file === b)).toHaveLength(2);
  expect(designed).not.toContain(c);
  expect(existsSync(join(options.caseDir, "target"))).toBe(false);
}, 15000);

it("resumes incomplete contract design and preserves a consumer accepted before its dependency", async () => {
  const options = { ...fixture(), jobs: 1 };
  const selected: string[] = [];
  let id = "";
  await expect(
    runMigration(options, (_config, run) => {
      id = basename(run);
      return {
        reviewContract,
        async design(request) {
          if (selected.length) throw new AgentUnavailable("offline");
          selected.push(request.batch.id);
          return design(request);
        },
        async migrate() {
          throw Error("unexpected worker");
        },
        async review() {
          throw Error("unexpected reviewer");
        },
      };
    }),
  ).rejects.toThrow("offline");
  const migrated: string[] = [];
  const agents: NonNullable<Parameters<typeof runMigration>[1]> = () => ({
    reviewContract,
    async design(request) {
      selected.push(request.batch.id);
      return design(request);
    },
    async migrate({ batch }) {
      const file = batch.files[0];
      migrated.push(file);
      return new Map([
        [file, source[file].replace("parse(x)", "parse(x: string | null)")],
      ]);
    },
    async review() {
      return { decision: "approve", findings: [] };
    },
  });
  const first = await runMigration(
    { ...options, resume: id, limit: 1 },
    agents,
  );
  expect(first.paused).toBe(true);
  const last = await runMigration(
    { ...options, resume: basename(first.run) },
    agents,
  );
  expect(last.paused).toBe(false);
  expect(selected).toHaveLength(3);
  expect(migrated.sort()).toEqual([a, b, c]);
  for (const file of ["lib/b.d.ts", "batch-1.json", "requirements.json"]) {
    expect(readFileSync(join(last.run, "contracts", file), "utf8")).toBe(
      readFileSync(join(first.run, "contracts", file), "utf8"),
    );
  }
  const path = join(last.run, "state/contracts.json");
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace("string | null", "string"),
  );
  await expect(
    runMigration({ ...options, resume: basename(last.run), verify: true }),
  ).rejects.toThrow("Повреждена контрольная точка контрактов");
}, 30000);

it("checks the declared API even where the examples cover only part of it", () => {
  const { caseDir } = fixture();
  const root = join(caseDir, "source");
  const files = new Map([
    [a, "export function read(x: string){return x.length}"],
  ]);
  writeFileSync(join(root, "lib/a.ts"), files.get(a)!);
  expect(() =>
    checkImplementation(root, files, {
      declarations: new Map([
        [a, "export declare function read(x: string | null): number;"],
      ]),
      requirements: [],
    }),
  ).toThrow("контракт");
  expect(() =>
    checkImplementation(root, files, {
      declarations: new Map([[a, "export type Options = { n: number };"]]),
      requirements: [],
    }),
  ).toThrow("Options");
});

it("requires a fresh resolution when the author resubmits the same rejected declaration", async () => {
  const { context, ...options } = contractFixture({
    [a]: "export const x = 1;",
  });
  const finding = {
    file: a,
    line: 1,
    example: "x === 1",
    acceptance: "use the literal 1",
  };
  let reviewed = 0;
  await agreeContracts({
    ...options,
    jobs: 1,
    maxAttempts: 2,
    record() {},
    designer: {
      context,
      async design() {
        return {
          declarations: [{ file: a, text: "export declare const x: number;" }],
          requirements: [],
        };
      },
      async reviewContract({ previous, design }) {
        reviewed++;
        if (!previous)
          return { decision: "request_changes", findings: [finding] };
        expect(previous).toEqual({ design, findings: [finding] });
        return reviewContract();
      },
    },
  });
  expect(reviewed).toBe(2);
});

it.each(["review", "compiler", "deferred"])(
  "returns a disputed draft example after a %s conflict and preserves other examples",
  async (reason) => {
    const { context, ...options } = contractFixture({
      [a]: "import {first} from './b.js'; import {empty} from './c.js'; export const name = first([]) ?? empty;",
      [b]: "export function first(items) { return items[0] }",
      [c]: "export const empty = '';",
    });
    const valid = "const name: string = dependency.first([]) ?? '';";
    const fixed = "const empty: string = dependency.empty;";
    const finding = {
      file: b,
      line: 1,
      example: "first([]) returns undefined",
      acceptance: "include undefined",
    };
    const reviews: string[] = [];
    const result = await agreeContracts({
      ...options,
      jobs: 1,
      maxAttempts: 3,
      record() {},
      designer: {
        context,
        async design({
          batch,
          previous,
          feedback,
          repairRequirements,
          edges,
          number,
        }) {
          const file = batch.files[0];
          if (file === c)
            return {
              declarations: [
                { file, text: "export declare const empty: string;" },
              ],
              requirements: [],
            };
          if (file === b) {
            if (reason === "deferred" && number === 4) {
              expect(feedback).toContain(finding.acceptance);
              expect(feedback).toContain("TS7016");
            }
            const type =
              reason !== "compiler" && number === 2
                ? "string"
                : "string | undefined";
            const backImport =
              reason === "deferred" && number === 3
                ? "export type Name = typeof import('./a.js').name;"
                : "";
            return {
              declarations: [
                {
                  file,
                  text: `export declare function first(items: string[]): ${type};${backImport}`,
                },
              ],
              requirements: [],
            };
          }
          if (previous) {
            expect(repairRequirements).toEqual([a + " → " + b]);
            if (reason !== "compiler")
              expect(feedback).toContain(finding.example);
            if (reason === "deferred") expect(feedback).not.toContain("TS7016");
            else expect(feedback).toContain("TS2322");
          }
          return {
            declarations: [
              { file, text: "export declare const name: string;" },
            ],
            requirements: edges
              .filter((edge) => !previous || edge.dependency === b)
              .map((edge) => ({
                ...edge,
                code:
                  edge.dependency === c
                    ? fixed
                    : previous
                      ? valid
                      : reason === "deferred"
                        ? "const name: typeof import('./a.js').name = dependency.first([]);"
                        : "const name: string = dependency.first([]);",
              })),
          };
        },
        async reviewContract({
          batch,
          number,
          incoming,
          pendingExamples,
          previous,
          design,
        }) {
          reviews.push(batch.files[0]);
          if (reason !== "compiler" && batch.files[0] === b && number === 2)
            return { decision: "request_changes", findings: [finding] };
          if (number === 3) {
            expect(previous?.findings).toEqual([finding]);
            expect(incoming).toEqual([]);
            expect(pendingExamples).toEqual([a + " → " + b]);
          }
          if (batch.files[0] === a)
            expect(design.requirements.map((r) => r.code)).toEqual(
              expect.arrayContaining([valid, fixed]),
            );
          return reviewContract();
        },
      },
    });
    expect(reviews.filter((file) => file === b)).toHaveLength(
      reason === "compiler" ? 1 : 3,
    );
    expect(reviews.at(-1)).toBe(a);
    expect(result.requirements).toHaveLength(2);
    expect(result.requirements).toEqual(
      expect.arrayContaining([
        { importer: a, dependency: b, code: valid },
        { importer: a, dependency: c, code: fixed },
      ]),
    );
  },
  15000,
);

it("returns a broken example to its author without asking the dependency to change", async () => {
  const options = fixture();
  const retries: string[] = [];
  const result = await runMigration({ ...options, limit: 1 }, () => ({
    reviewContract,
    async design(request) {
      const item = design(request);
      if (request.previous) {
        retries.push(request.batch.files[0]);
        expect(request.repairRequirements).toEqual([a + " → " + b]);
        expect(request.feedback).toContain("TS2304");
      } else if (request.batch.files[0] === a)
        item.requirements[0].code = "dependency.parse(unknownVariable);";
      return item;
    },
    async migrate({ batch }) {
      const file = batch.files[0];
      return new Map([
        [file, source[file].replace("parse(x)", "parse(x: string | null)")],
      ]);
    },
    async review() {
      return { decision: "approve", findings: [] };
    },
  }));
  expect(result.paused).toBe(true);
  expect(retries).toEqual([a]);
}, 20000);

it("reopens a dependency on a saved rejection, resumes interrupted design and checks affected code", async () => {
  const options = { ...fixture(), noPublish: true, maxAttempts: 2 };
  type Factory = NonNullable<Parameters<typeof runMigration>[1]>;
  let id = "";
  let diagnoses = 0;
  let approved = false;
  const migrated: string[] = [];
  const reviewed: string[] = [];
  const agents: Factory = (_config, run) => {
    id = basename(run);
    return {
      async design(request) {
        const result = design(request, !request.previous);
        if (request.batch.files[0] === a)
          result.requirements[0].code =
            "const n:number = dependency.parse('abc');";
        if (request.previous) {
          expect(request.batch.files).toEqual([b]);
          expect(JSON.parse(request.context.get("accepted.json")!)).toEqual({
            "lib/b.ts": source[b].replace("parse(x)", "parse(x: string)"),
          });
          expect(request.feedback).toContain("lib/a.js:1");
          expect(request.feedback).toContain("read(){return parse(null)}");
          expect(request.feedback).toContain("parse should accept null");
          if (!diagnoses) throw Error("unexpected redesign");
        } else expect(request.context.has("accepted.json")).toBe(false);
        return result;
      },
      async reviewContract(request) {
        if (request.guidance) {
          expect(request.batch.files).toEqual([b]);
          expect(JSON.parse(request.context.get("accepted.json")!)).toEqual({
            "lib/b.ts": source[b].replace("parse(x)", "parse(x: string)"),
          });
          expect(request.guidance).toContain("parse should accept null");
          expect(request.design.declarations[0].text).toContain(
            "string | null",
          );
          approved = true;
        }
        return reviewContract();
      },
      async migrate({ batch, previous, reviewFeedback, context }) {
        const file = batch.files[0];
        migrated.push(file);
        if (file === a && approved) {
          expect(previous.get(a)).toContain("as unknown as string");
          expect(reviewFeedback).toContain("unsafe cast");
          expect(context.get("lib/b.d.ts")).toContain("string | null");
        }
        return new Map([
          [
            file,
            source[file]
              .replace(
                "parse(x)",
                approved ? "parse(x: string | null)" : "parse(x: string)",
              )
              .replace(
                "parse(null)",
                approved ? "parse(null)" : "parse(null as unknown as string)",
              ),
          ],
        ]);
      },
      async review({ batch }) {
        const file = batch.files[0];
        reviewed.push(file);
        if (file === a && !approved)
          return {
            decision: "request_changes",
            findings: [
              {
                file: "lib/a.ts",
                line: 1,
                example: "unsafe cast",
                acceptance: "remove cast",
              },
            ],
          };
        return reviewContract();
      },
    };
  };
  await expect(runMigration(options, agents)).rejects.toThrow(
    "Принято партий: 2/3",
  );
  const initial = id;
  migrated.length = reviewed.length = 0;
  const interrupted: Factory = (...args) => ({
    ...agents(...args),
    async diagnose(attempt, visible) {
      diagnoses++;
      expect(attempt.batch.files).toEqual([a]);
      expect(visible).toContain(b);
      expect(attempt.reviewFeedback).toContain("unsafe cast");
      const request = {
        file: a,
        line: 1,
        contract: b,
        example: "parse(null)",
        acceptance: "parse should accept null",
      };
      return {
        requests: [
          request,
          { ...request, contract: c },
          { ...request, line: 99 },
        ],
      };
    },
    async design() {
      throw new AgentUnavailable("offline");
    },
  });
  await expect(
    runMigration({ ...options, resume: initial }, interrupted),
  ).rejects.toThrow("offline");
  expect(migrated).toEqual([]);
  expect(
    readFileSync(join(options.runsDir, id, "events.jsonl"), "utf8").match(
      /diagnosis_rejected/g,
    ),
  ).toHaveLength(2);
  const last = await runMigration({ ...options, resume: id }, agents);
  expect(last.files).toBe(3);
  expect(approved).toBe(true);
  expect(diagnoses).toBe(1);
  expect(migrated.sort()).toEqual([a, b]);
  expect(reviewed.sort()).toEqual([a, b, c]);
  expect(readFileSync(join(last.run, "accepted/lib/a.ts"), "utf8")).toBe(
    source[a],
  );
  expect(
    readFileSync(
      join(options.runsDir, initial, "contracts/lib/b.d.ts"),
      "utf8",
    ),
  ).not.toContain("null");
}, 60000);

it("stops after two automatic contract revisions and keeps attempts distinct", async () => {
  const options = { ...fixture(), limit: 1, maxAttempts: 1 };
  const attempts: number[] = [];
  const redesigns: number[] = [];
  let diagnoses = 0;
  await expect(
    runMigration(options, () => ({
      reviewContract,
      async design(request) {
        const result = design(request);
        if (request.previous) {
          redesigns.push(request.number);
          result.declarations[0].text += " // revision " + request.number;
        }
        return result;
      },
      async migrate({ batch, number, previous }) {
        attempts.push(number);
        expect(previous.size).toBe(number === 1 ? 0 : 1);
        const file = batch.files[0];
        return new Map([
          [file, source[file].replace("parse(x)", "parse(x: string | null)")],
        ]);
      },
      async review({ batch }) {
        return {
          decision: "request_changes",
          findings: [
            {
              file: batch.files[0],
              line: 1,
              example: "blocked",
              acceptance: "fix",
            },
          ],
        };
      },
      async diagnose({ batch, reviewFeedback }) {
        diagnoses++;
        expect(reviewFeedback).toContain("blocked");
        const file = batch.files[0];
        return {
          requests: [
            {
              file,
              line: 1,
              contract: file,
              example: "blocked",
              acceptance: "fix",
            },
          ],
        };
      },
    })),
  ).rejects.toThrow("исчерпаны попытки");
  expect(attempts).toEqual([1, 2, 3]);
  expect(redesigns).toEqual([2, 3]);
  expect(diagnoses).toBe(2);
}, 30000);

it("reopens a locked contract when the source passes one callback result to the next", async () => {
  const { context, ...options } = contractFixture({
    [a]: "export default class Registry { forEach(visit) { this.list.forEach(visit) } }",
    [b]: `import Registry from './a.js';
    export class Pipeline {
      constructor() { this.registry = new Registry() }
      run(input) {
        const queue = [];
        this.registry.forEach(item => queue.push(item.run, item.error));
        let i = 0;
        while (i < queue.length) {
          const step = queue[i++];
          const error = queue[i++];
          input = step ? step(input) : input;
        }
        return input;
      }
    }`,
  });
  const redesigned: string[] = [];
  const reviewed: string[] = [];
  const settings = {
    ...options,
    jobs: 1,
    maxAttempts: 2,
    record() {},
    designer: {
      context,
      async design({ batch, previous, feedback, edges }: DesignRequest) {
        const file = batch.files[0];
        if (previous) {
          expect(feedback).toContain("TS2345");
          redesigned.push(file);
        }
        const text =
          file === a
            ? `export default class Registry { forEach(fn:(item:{run:(n:${previous ? "number | Promise<number>" : "number"})=>number | Promise<number>} | undefined)=>void):void }`
            : "import Registry from './a.js'; export class Pipeline { registry: Registry; run(input:number):number|Promise<number> }";
        return {
          declarations: [{ file, text }],
          requirements: edges.map((edge) => ({
            ...edge,
            code: "new dependency.default().forEach(item => { item?.run(1); });",
          })),
        };
      },
      async reviewContract({ batch }: ContractReviewRequest) {
        reviewed.push(batch.files[0]);
        return reviewContract();
      },
    },
  };
  const old = await agreeContracts(settings);
  expect(old.requirements).toHaveLength(1);
  expect(context.chains).toMatchObject([{ importer: b, dependency: a }]);
  expect(context.chains[0].code).toContain("next(next(input))");
  reviewed.length = 0;
  const fixed = await agreeContracts({ ...settings, chains: context.chains });
  expect(redesigned).toEqual([a]);
  expect(reviewed).toEqual([a]);
  expect(fixed.requirements).toHaveLength(2);
  expect(fixed.round).toBe(1);
  expect(
    (await agreeContracts({ ...settings, chains: context.chains }))
      .requirements,
  ).toEqual(fixed.requirements);
}, 20000);

it("distinguishes loop-carried callbacks from awaited results and local inputs", () => {
  const { context } = contractFixture({
    [a]: `export default class Chain {
      run(x) { for (const next of this.steps) x = next(x) }
      async other(x) { for (const next of this.steps) x = await next(x) }
      local() { for (const next of this.steps) { let x=1; x=next(x) } }
    }`,
  });
  expect(context.chains).toHaveLength(1);
  expect(context.chains[0].code).toContain("instance.steps");
});

it("isolates a repeated review finding and keeps the other modules of the batch", async () => {
  const { root, run, context } = contractFixture({
    [a]: "export const a=1;",
    [b]: "export const b=2;",
  });
  const plan = migrationPlan(
    buildCodeGraph({ rootDir: root, include: ["lib/*.js"] }),
    100,
  );
  expect(plan.batches).toHaveLength(1);
  let reviews = 0;
  const result = await agreeContracts({
    root,
    run,
    plan,
    jobs: 1,
    maxAttempts: 3,
    record() {},
    designer: {
      context,
      async design({ number, repairFiles, feedback }) {
        if (number === 3) {
          expect(repairFiles).toEqual([a]);
          expect(feedback).toContain("still wrong");
          return {
            declarations: [{ file: a, text: "export declare const a:number;" }],
            requirements: [],
          };
        }
        return {
          declarations: [
            {
              file: a,
              text:
                "export declare const a:" +
                (number === 1 ? "string" : "boolean") +
                ";",
            },
            { file: b, text: "export declare const b:2;" },
          ],
          requirements: [],
        };
      },
      async reviewContract() {
        if (++reviews < 3)
          return {
            decision: "request_changes",
            findings: [
              {
                file: a,
                line: 1,
                example: reviews === 1 ? "wrong" : "still wrong",
                acceptance: "number",
              },
            ],
          };
        return reviewContract();
      },
    },
  });
  expect(reviews).toBe(3);
  expect(result.declarations.get(b)).toBe("export declare const b:2;");
  expect(result.declarations.get(a)).toContain("a:number");
}, 15000);

it("uses the locked consumer type for self imports during revision and validates the new supplier", async () => {
  const { context, ...options } = contractFixture({
    [a]: "export const value=1;",
    [b]: "export {value} from './a.js';",
    "lib/b.d.ts": "export declare const value:string;",
  });
  const supplier = options.plan.owners.get(a)!;
  const calls: string[] = [];
  const settings = {
    ...options,
    jobs: 1,
    maxAttempts: 2,
    record() {},
    designer: {
      context,
      reviewContract,
      async design({ batch, edges, previous, feedback }: DesignRequest) {
        const file = batch.files[0];
        if (previous) calls.push(feedback);
        return {
          declarations: [
            {
              file,
              text:
                file === b
                  ? "export declare const value:number;"
                  : "export declare const value:" +
                    (previous
                      ? calls.length === 1
                        ? "boolean"
                        : "1"
                      : "number") +
                    ";",
            },
          ],
          requirements: edges.map((edge) => ({
            ...edge,
            code: "const x: typeof import('./b.js').value = dependency.value;",
          })),
        };
      },
    },
  };
  await agreeContracts(settings);
  const result = await agreeContracts({
    ...settings,
    redesign: new Map([[supplier, "recheck"]]),
    automatic: true,
  });
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain(
    "Type 'boolean' is not assignable to type 'number'",
  );
  expect(result.declarations.get(a)).toContain("value:1");
  expect(result.declarations.get(b)).toContain("value:number");
}, 20000);

it("returns a self-import regression to the changed consumer without rewriting the approved example", async () => {
  const { context, ...options } = contractFixture({
    [a]: "export function first(xs) { return xs[0] }",
    [b]: "import {first} from './a.js'; export function visit(xs, fn) { fn(first(xs)) }",
  });
  const supplier = options.plan.owners.get(a)!;
  const consumer = options.plan.owners.get(b)!;
  const calls: string[] = [];
  const checked: string[] = [];
  const sample = `declare const fn: Parameters<typeof import('./b.js').visit>[1];
fn(dependency.first([]));`;
  const settings = {
    ...options,
    jobs: 1,
    maxAttempts: 2,
    record() {},
    designer: {
      context,
      async design(request: DesignRequest) {
        const { batch, previous, edges, feedback, repairRequirements } =
          request;
        const file = batch.files[0];
        if (previous) {
          calls.push(file);
          expect(repairRequirements).toEqual([]);
          if (file === a)
            expect(request.context.get("consumer-types.json")).toContain(
              "number | undefined",
            );
          if (calls.length === 3) {
            expect(feedback).toContain("TS2345");
            expect(feedback).toContain("прежним контрактом потребителя");
          }
        }
        const item =
          file === b && calls.length === 2 ? "number" : "number | undefined";
        const text =
          file === a
            ? "export declare function first(xs:number[]):number | undefined;"
            : `export declare function visit(xs:number[],fn:(x:${item})=>void):void;`;
        return {
          declarations: [{ file, text }],
          requirements: previous
            ? []
            : edges.map((edge) => ({ ...edge, code: sample })),
        };
      },
      async reviewContract(request: ContractReviewRequest) {
        checked.push(request.batch.files[0]);
        if (request.previous && request.batch.id === supplier)
          expect(request.context.get("consumer-types.json")).toContain(
            "number | undefined",
          );
        return reviewContract();
      },
    },
  };
  const old = await agreeContracts(settings);
  checked.length = 0;
  const result = await agreeContracts({
    ...settings,
    redesign: new Map([
      [supplier, "check first"],
      [consumer, "check callback"],
    ]),
    automatic: true,
  });
  expect(calls).toEqual([a, b, b]);
  expect(checked).toEqual([a, b]);
  expect(result.requirements).toEqual(old.requirements);
  expect(result.declarations).toEqual(old.declarations);
}, 20000);
