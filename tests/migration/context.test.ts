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
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { buildCodeGraph } from "../../src/planner/index.js";
import {
  agentContext,
  writeContext,
} from "../../src/migration/context/context.js";
import { runMigration } from "../../src/migration/pipeline.js";
import { tsc, writeConfig } from "../../src/migration/validation/types.js";
import * as processes from "../../src/migration/process.js";

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "batch-context-"));
  directories.push(dir);
  const root = join(dir, "source");
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const graph = buildCodeGraph({ rootDir: root, include: ["lib/**/*"] });
  const prepare = agentContext(root, graph);
  return {
    root,
    dir,
    context: (file: string, accepted?: Record<string, string>) =>
      prepare(
        { id: "batch-1", files: [file], lines: 1, dependsOn: [] },
        accepted
          ? {
              declarations: new Map(Object.entries(accepted)),
              requirements: [],
            }
          : undefined,
      ),
  };
}

it("selects contracts by file and follows type references, not implementation imports", () => {
  const original =
    "import {format} from './b.js'; export const show = x => format(x);";
  const { context, dir } = fixture({
    "package.json": '{"type":"module"}',
    "lib/a.js": original,
    "lib/b.js":
      "import {read} from './c.js'; export function format(x) { return read(x); }",
    "lib/c.js": "export const read = x => x.value;",
    "lib/other.js": "export const untouched = 3;",
    "lib/use.js":
      "import {show as display} from './a.js'; display({value: 1}); const unrelated = 42;",
    "tests/a.test.js":
      "import {show} from '../lib/a.js'; assert.equal(show({value: 2}), 2);",
    "tests/unused.test.js": "import {show} from '../lib/a.js'; unrelated();",
    "tests/other.test.js":
      "import {read} from '../lib/c.js'; read({value: 99});",
  });
  const base = {
    "lib/a.js": "export declare const show: (x: {value:number})=>number;",
    "lib/b.js": "export declare function format(x: {value: number}): number;",
    "lib/c.js":
      "export interface Input {value: number} export declare const read: (x: Input) => number;",
    "lib/other.js": "export const untouched = 3;",
  };
  const first = context("lib/a.js", base);
  expect([...first.keys()].sort()).toEqual([
    "contract.json",
    "lib/a.js",
    "lib/b.d.ts",
    "package.json",
    "test-context/index.txt",
    "test-context/tests/a.test.js.txt",
    "usage.txt",
  ]);
  expect(first.get("lib/a.js")).toBe(original);
  expect(first.get("lib/b.d.ts")).toContain("): number;");
  expect(first.get("usage.txt")).toContain("display({value: 1})");
  expect(first.get("test-context/tests/a.test.js.txt")).toContain(
    "assert.equal(show({value: 2}), 2)",
  );
  expect(first.get("usage.txt")).not.toMatch(/unrelated|99/);
  const second = context("lib/a.js", {
    ...base,
    "lib/b.js":
      "import type { Input } from './c.js'; export declare function format(x: Input): number;",
  });
  expect(second.get("lib/c.d.ts")).toContain("interface Input");
  expect(first.has("lib/c.d.ts")).toBe(false);
  const work = join(dir, "agent");
  writeContext(work, second);
  writeConfig(work, ["lib/a.js"]);
  const compile = () =>
    execFileSync(process.execPath, [tsc, "-p", "tsconfig.migration.json"], {
      cwd: work,
      stdio: "pipe",
    });
  writeFileSync(
    join(work, "lib/a.ts"),
    "import {format} from './b.js'; format({value: 1});",
  );
  compile();
  writeFileSync(
    join(work, "lib/a.ts"),
    "import {format} from './b.js'; format({value: 'no'});",
  );
  expect(compile).toThrow();
}, 15000);

it("finds calls through a public re-export while ignoring a shadowed binding", () => {
  const { context } = fixture({
    "package.json": '{"main":"lib/index.js"}',
    "lib/index.js": "module.exports = {parse: require('./parse')};",
    "lib/parse.js": "module.exports = function parse(x) { return x; };",
    "test/parse.js": `const api = require('../');
      api.parse('from test');
      function unrelated(api) { api.parse('wrong receiver'); }`,
  });
  const usage = context("lib/parse.js").get("test-context/test/parse.js.txt");
  expect(usage).toContain("api.parse('from test')");
  expect(usage).not.toContain("wrong receiver");
});

it("shows the original package types and caller guards in both passes without shadowing contracts", () => {
  const original =
    "export declare function from(value: Uint8Array): Uint8Array;";
  const { context } = fixture({
    "package.json": '{"type":"module","types":"./index.d.ts"}',
    "index.d.ts": original,
    "lib/bytes.js": "export const from = value => new Uint8Array(value);",
    "lib/use.js": `import {from} from './bytes.js';
      export function copy(value, skip) {
        if (value instanceof Uint8Array) {
          if (skip) return;
          else return from(value);
        }
      }`,
  });
  for (const files of [
    context("lib/bytes.js"),
    context("lib/bytes.js", { "lib/bytes.js": original }),
  ]) {
    expect(files.get("package-types.txt")).toBe(original);
    expect(files.has("index.d.ts")).toBe(false);
    expect(files.get("usage.txt")).toContain(
      "L5: if (value instanceof Uint8Array) if (!(skip)) from(value)",
    );
    expect(files.has("lib/use.js")).toBe(false);
  }
});

it("follows inputs and results through assertions, without unrelated setup or sibling checks", () => {
  const { context } = fixture({
    "package.json": '{"type":"module"}',
    "lib/a.js": "export function parse(value, opts) { return value; }",
    "lib/b.js": "export const other = () => 123;",
    "lib/index.js":
      "export { parse } from './a.js'; export { other } from './b.js';",
    "tests/inputs.js":
      "export const empty = ''; export const extra = 'unused';",
    "tests/example.test.js": `import {parse as read, other} from '../lib/index.js';
      import {empty} from './inputs.js';
      describe('parser', () => {
        let opts;
        beforeEach(() => {opts = {strict: true}; startUnrelatedServer();});
        it('accepts empty input', () => {
          const input = empty;
          const result = read(input, opts);
          const count = result.items.length;
          expect(count).toBe(0);
          expect(other(input)).toBe(123);
          logNoise();
        });
        it('throws', () => {expect(() => read(null)).toThrow(TypeError);});
        it('unrelated', () => { expect(other()).toBe(123); });
      });`,
  });
  const files = context("lib/a.js");
  const evidence = files.get("test-context/tests/example.test.js.txt");
  for (const fragment of [
    "describe('parser'",
    "beforeEach",
    "opts = {strict: true}",
    "const input = empty",
    "read(input, opts)",
    "result.items.length",
    "expect(count).toBe(0)",
    "expect(() => read(null)).toThrow(TypeError)",
  ])
    expect(evidence).toContain(fragment);
  expect(evidence).not.toMatch(
    /unrelated|logNoise|other\(|startUnrelatedServer/,
  );
  expect(files.get("test-context/tests/inputs.js.txt")?.trim()).toBe(
    "export const empty = '';",
  );
  expect(
    context("lib/b.js").get("test-context/tests/example.test.js.txt"),
  ).not.toMatch(/strict|read\(|result.items|throws/);
});

it("keeps all test evidence across files and long chained calls in both passes", () => {
  const large = "a".repeat(500);
  const { context } = fixture({
    "package.json": '{"name":"example","type":"module","main":"lib/index.js"}',
    "lib/index.js": "export const parse = value => value;",
    ...Object.fromEntries(
      Array.from({ length: 5 }, (_, n) => [
        `tests/case-${n}.spec.js`,
        `import {parse} from 'example';
      it('case ${n}', () => {
        expect(parse('')).toEqual({});
        expect(parse(null)).toBeNull();
        expect(parse(0)).toBe(0);
        expect(parse('${large}')).toBeDefined();
        expect(parse({id:${n}})).toMatchObject({id:${n}});
      });`,
      ]),
    ),
  });
  for (const files of [
    context("lib/index.js"),
    context("lib/index.js", {
      "lib/index.js": "export declare const parse: (x: unknown) => unknown;",
    }),
  ]) {
    for (let n = 0; n < 5; n++) {
      const text = files.get(`test-context/tests/case-${n}.spec.js.txt`);
      expect(text).toContain("expect(parse('')).toEqual({})");
      expect(text).toContain(`expect(parse('${large}')).toBeDefined()`);
      expect(text).toContain(
        `expect(parse({id:${n}})).toMatchObject({id:${n}})`,
      );
    }
  }
});

it("retains property checks, callback types, constructors and parameterized cases", () => {
  const { context } = fixture({
    "package.json": '{"type":"module"}',
    "lib/api.js": "export class Client {} export const version = 1;",
    "lib/noise.js": "export const other = 2;",
    "tests/public.test.ts": `import {Client, version} from '../lib/api.js';
      import {other} from '../lib/noise.js';
      const rows = [[1], [null]];
      it.each(rows)('accepts %s', (arg) => {
        const client = new Client(arg);
        client.on('result', value => {expect(value.id).toBe(1);});
        expect(typeof version).toBe('number');
        expect(other).toBe(2);
      });`,
  });
  const text = context("lib/api.js").get(
    "test-context/tests/public.test.ts.txt",
  );
  expect(text).toContain("const rows = [[1], [null]]");
  expect(text).toContain("it.each(rows)");
  expect(text).toContain("new Client(arg)");
  expect(text).toContain(
    "client.on('result', value => {expect(value.id).toBe(1);})",
  );
  expect(text).toContain("expect(typeof version).toBe('number')");
  expect(text).not.toContain("other");
});

it("shares only necessary setup and includes a cross-module check once per batch", () => {
  const { root } = fixture({
    "lib/a.js": "module.exports = x => x.id;",
    "lib/b.js": "module.exports = x => x + 1;",
    "test/unused.js": "const a = require('../lib/a');",
    "test/chain.js": `const a = require('../lib/a');
      const b = require('../lib/b');
      [1,2].forEach(id => {
        it('chain', () => {
          const opts = {};
          opts.id = id;
          expect(b(a(opts))).toBe(id + 1);
        });
        it('unrelated', () => { expect(true).toBe(true); });
      });`,
  });
  const graph = buildCodeGraph({ rootDir: root, include: ["lib/**/*"] });
  const files = agentContext(
    root,
    graph,
  )({
    id: "both",
    files: ["lib/a.js", "lib/b.js"],
    lines: 2,
    dependsOn: [],
  });
  const snippet = files.get("test-context/test/chain.js.txt");
  expect(snippet).toContain("opts.id = id");
  expect(snippet?.match(/expect\(/g)).toHaveLength(1);
  expect(snippet).toContain("expect(b(a(opts))).toBe(id + 1)");
  expect(snippet).not.toContain("unrelated");
  expect(files.has("test-context/test/unused.js.txt")).toBe(false);
  expect(files.get("test-context/index.txt")).toBe(
    "lib/a.js\n  test/chain.js.txt\nlib/b.js\n  test/chain.js.txt\n",
  );
});

it("keeps assignments scoped to the test even when the suite reuses variables", () => {
  const { context } = fixture({
    "package.json": '{"type":"module"}',
    "lib/a.js": "export const parse = x => x;",
    "lib/b.js": "export const other = x => x;",
    "tests/shared.js": `import {parse} from '../lib/a.js';
      import {other} from '../lib/b.js';
      let opts, result;
      beforeEach(() => { opts = {}; });
      it('a', () => {
        opts.foo = true;
        result = parse(opts);
        expect(result).toEqual({foo:true});
      });
      it('b', () => {
        opts.bar = true;
        result = other(opts);
        expect(result).toEqual({bar:true});
      });`,
  });
  const snippet = context("lib/a.js").get("test-context/tests/shared.js.txt");
  expect(snippet).toContain("opts = {}");
  expect(snippet).toContain("opts.foo = true");
  expect(snippet).toContain("expect(result).toEqual({foo:true})");
  expect(snippet).not.toMatch(/other|bar|it\('b'/);
});

it("rejects an incomplete local type dependency instead of leaving a broken import in a declaration", () => {
  const { context } = fixture({
    "package.json": '{"type":"module"}',
    "lib/a.js": "import {b} from './b.js'; export const a = b;",
    "lib/b.js": "export const b = 1;",
    "lib/types.d.ts": "export type {Input} from './missing.js';",
  });
  expect(() =>
    context("lib/a.js", {
      "lib/a.js": "export declare const a: number;",
      "lib/b.js":
        "import type {Input} from './types.js'; export declare const b: (x: Input) => Input;",
    }),
  ).toThrow("missing.js");
});

it("infers a declaration from the remaining JS in a split cycle and keeps local JSON", () => {
  const { context } = fixture({
    "package.json": '{"type":"module"}',
    "lib/a.mjs":
      "import {b} from './b.mjs'; import data from './data.json' with {type:'json'}; export const a = b(data.x);",
    "lib/b.mjs": "import './a.mjs'; export function b(x = 1) { return x + 1; }",
    "lib/data.json": '{"x":1}',
  });
  const files = context("lib/a.mjs");
  expect(files.get("lib/b.d.mts")).toContain("x?: number");
  expect(files.get("lib/data.json")).toBe('{"x":1}');
  expect(files.has("lib/b.mjs")).toBe(false);
  expect(files.has("lib/a.d.mts")).toBe(false);
});

it("rejects an unexportable contract before review and supplies only the fixed declarations after resume", async () => {
  const { dir, root } = fixture({
    "package.json": '{"type":"commonjs"}',
    "lib/a.cjs":
      "const b = require('./b.cjs'); module.exports = b.parse({x: 1});",
    "lib/b.cjs": "const parse = require('./c.cjs'); module.exports = {parse};",
    "lib/c.cjs": "module.exports = o => o.x;",
    "test.cjs":
      "require('node:assert/strict').equal(require('./lib/a.cjs'), 1);",
  });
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
  const options = {
    caseDir: dir,
    runsDir: join(dir, "runs"),
    jobs: 1,
    maxAttempts: 2,
    config: {
      id: "fixture",
      name: "Fixture",
      repository: root,
      commit: git("rev-parse", "HEAD"),
      sourceDir: "source",
      targetDir: "target",
      include: ["lib/*.cjs"],
      exclude: [],
      maxLines: 1,
      setup: [],
      test: [process.execPath, "test.cjs"],
    },
  };
  const command = processes.command;
  const steps: string[] = [];
  const designs: string[] = [];
  const contractReviews: string[] = [];
  vi.spyOn(processes, "command").mockImplementation(
    async (args, work, log, prompt) => {
      if (args[0] !== "codex") return command(args, work, log, prompt);
      if (existsSync(join(work, "lib/a.cjs"))) {
        expect(prompt).toContain("test-context/index.txt");
        expect(prompt).not.toContain("node:assert/strict");
        expect(
          readFileSync(join(work, "test-context/test.cjs.txt"), "utf8"),
        ).toContain("equal(require('./lib/a.cjs'), 1)");
      } else {
        expect(existsSync(join(work, "test-context"))).toBe(false);
      }
      if (args.some((a) => a.endsWith("design-schema.json"))) {
        const key = ["a", "b", "c"].find((n) =>
          existsSync(join(work, "lib", n + ".cjs")),
        )!;
        designs.push(key);
        expect(existsSync(join(work, "contract.json"))).toBe(false);
        if (key !== "c")
          expect(readFileSync(join(work, "lib/c.d.cts"), "utf8")).toContain(
            "interface Options",
          );
        if (key === "a")
          expect(readFileSync(join(work, "lib/b.d.cts"), "utf8")).toContain(
            "typeof parse",
          );
        const file = "lib/" + key + ".cjs";
        const text = {
          a: "declare const a: number; export = a;",
          b: "import parse = require('./c.cjs'); declare const api:{parse:typeof parse}; export = api;",
          c:
            designs.length === 1
              ? "declare function parse(o:any):number; export = parse;"
              : "interface Options {x:number} declare function parse(o:Options):number; export = parse;",
        }[key];
        const requirements =
          key === "c"
            ? []
            : [
                {
                  importer: file,
                  dependency: key === "a" ? "lib/b.cjs" : "lib/c.cjs",
                  code:
                    key === "a"
                      ? "const n:number=dependency.parse({x:1});"
                      : "const n:number=dependency({x:1});",
                },
              ];
        writeFileSync(
          args[args.indexOf("-o") + 1],
          JSON.stringify({ declarations: [{ file, text }], requirements }),
        );
        return;
      }
      const review = args.includes("--output-schema");
      const module = ["a", "b", "c"].find((n) =>
        existsSync(join(work, "lib", n + ".cjs")),
      )!;
      const file = (name: string) => join(work, "lib", name);
      if (prompt?.includes("независимое ревью контракта")) {
        expect(args).toContain("read-only");
        expect(args).toContain("--ephemeral");
        expect(existsSync(join(work, "tsconfig.migration.json"))).toBe(false);
        expect(existsSync(file(module + ".cts"))).toBe(false);
        expect(readFileSync(join(work, "contract.json"), "utf8")).toContain(
          "lib/" + module + ".cjs",
        );
        if (module === "b")
          expect(readFileSync(file("c.d.cts"), "utf8")).toContain(
            "interface Options",
          );
        contractReviews.push(module);
        writeFileSync(
          args[args.indexOf("-o") + 1],
          JSON.stringify({ decision: "approve", findings: [], notes: [] }),
        );
        return;
      }
      steps.push(module + (review ? "-review" : ""));
      if (module === "a") {
        for (const name of ["b.cjs", "b.cts", "c.cjs", "c.cts"])
          expect(existsSync(file(name))).toBe(false);
        expect(readFileSync(file("b.d.cts"), "utf8")).toContain("typeof parse");
        expect(readFileSync(file("c.d.cts"), "utf8")).toContain(
          "interface Options",
        );
        expect(existsSync(join(work, "test.cjs"))).toBe(false);
      }
      if (review) {
        writeFileSync(
          args[args.indexOf("-o") + 1],
          JSON.stringify({ decision: "approve", findings: [], notes: [] }),
        );
      } else if (module === "c") {
        writeFileSync(
          file("c.cts"),
          "interface Options {x:number} export = (o:Options)=>o.x;",
        );
      } else if (module === "b") {
        const second = existsSync(file("b.cts"));
        if (second) expect(prompt).toContain("TS4082");
        writeFileSync(
          file("b.cts"),
          "import parse = require('./c.cjs'); " +
            (second
              ? "const api: {parse:typeof parse} = {parse}; export = api;"
              : "export = {parse};"),
        );
      } else {
        writeFileSync(
          file("a.cts"),
          "import b = require('./b.cjs'); export = b.parse({x:1});",
        );
        await command(
          [process.execPath, tsc, "-p", "tsconfig.migration.json"],
          work,
          log,
        );
      }
    },
  );
  const first = await runMigration({ ...options, limit: 2 });
  expect(first.paused).toBe(true);
  await runMigration({ ...options, resume: basename(first.run) });
  expect(designs).toEqual(["c", "c", "b", "a"]);
  expect(contractReviews).toEqual(["c", "b", "a"]);
  expect(steps).toEqual([
    "c",
    "c-review",
    "b",
    "b",
    "b-review",
    "a",
    "a-review",
  ]);
}, 30000);

it("compares the same typed public scenario on the original and compiled modules", async () => {
  const { dir, root } = fixture({
    "package.json": '{"type":"module"}',
    "lib/a.js": "export const x=1;",
    "lib/a.d.ts": "export const x:number;",
  });
  const { compatibilityChecks } =
    await import("../../src/migration/validation/compatibility.js");
  const run = join(dir, "run");
  mkdirSync(run);
  writeFileSync(
    join(dir, "compatibility.mts"),
    "import {x} from './lib/a.js'; const y:number=x; console.log(JSON.stringify({y}));",
  );
  writeFileSync(
    join(dir, "compatibility.mjs"),
    "import * as api from './lib/a.js'; console.log(JSON.stringify({keys:Object.keys(api)}));",
  );
  const suite = await compatibilityChecks(dir, root, run);
  suite!.compare("baseline");
  expect(suite!.evidence()).toContain('"y": 1');
  writeFileSync(join(root, "lib/a.js"), "export const x=1, z=2;");
  expect(() => suite!.compare("changedKeys")).toThrow("Изменилось поведение");
  writeFileSync(join(root, "lib/a.js"), "export const x=2;");
  expect(() => suite!.compare("changed")).toThrow("Изменилось поведение");
  writeFileSync(join(root, "lib/a.js"), "export const x=1;");
  suite!.compare("final");
  expect(readFileSync(join(run, "final.compatibility.json"), "utf8")).toBe(
    readFileSync(join(run, "baseline.compatibility.json"), "utf8"),
  );
});

it("keeps rare call forms even after many earlier callers and long callback bodies", () => {
  const files: Record<string, string> = {
    "lib/api.js": "export function use(fn, optional) { fn(optional); }",
  };
  for (let i = 0; i < 8; i++)
    files["lib/user" + i + ".js"] =
      "import {use} from './api.js'; use(()=>1); use(()=>2); use(()=>3); use(()=>'" +
      "x".repeat(410) +
      "', {id:" +
      i +
      "});";
  const { context } = fixture(files);
  const usages = context("lib/api.js").get("usage.txt")!;
  for (let i = 0; i < 8; i++) expect(usages).toContain("{id:" + i + "}");
});
