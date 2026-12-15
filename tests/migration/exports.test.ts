import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  checkImplementation,
  conflicts,
} from "../../src/migration/contracts/compiler.js";
import {
  explicitExports,
  type Agreement,
} from "../../src/migration/contracts/validation.js";
import { tsPath } from "../../src/migration/validation/types.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "contract-exports-"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function check(
  declarations: Record<string, string>,
  implementations: Record<string, string>,
  requirements: Agreement["requirements"] = [],
) {
  const files = new Map(Object.entries(implementations));
  for (const [file, text] of files)
    writeFileSync(join(root, tsPath(file)), text);
  checkImplementation(root, files, {
    declarations: new Map(Object.entries(declarations)),
    requirements,
  });
}

it("keeps helper types private in both passes while checking their use in the API", () => {
  const api = `type Scalar = string | number;
    interface Parsed { result: string }
    type Output<T> = T extends Scalar ? Parsed : null;
    export declare function parse<T>(value: T): Output<T>;`;
  const normalized = explicitExports("api.js", api);
  expect(normalized).toContain("export {}");
  expect(explicitExports("api.js", normalized)).toBe(normalized);
  const usage = {
    importer: "caller.js",
    dependency: "api.js",
    code: "const text: string = dependency.parse(1).result;",
  };
  const owners = new Map([
    ["api.js", "api"],
    ["caller.js", "caller"],
  ]);
  const result = conflicts(
    root,
    {
      declarations: new Map([
        ["api.js", api],
        [
          "caller.js",
          "import type { Scalar } from './api.js'; export type Value = Scalar;",
        ],
      ]),
      requirements: [usage],
    },
    owners,
  );
  expect(result.feedback.get("caller")).toContain("Scalar");
  expect(result.feedback.has("api")).toBe(false);
  check({ "api.js": api }, { "api.js": api }, [usage]);
  expect(() =>
    check(
      { "api.js": api },
      { "api.js": api.replace("result: string", "result: number") },
    ),
  ).toThrow("контракт");
});

it("isolates a changed package declaration from an unrelated provider error", () => {
  writeFileSync(join(root, "index.d.ts"), "export type Value = string;");
  const provider = "api.js";
  const caller = "caller.js";
  const owners = new Map([
    [provider, "api"],
    [caller, "caller"],
    ["index.js", "entry"],
  ]);
  const declarations = new Map([
    [provider, "export declare function read(): import('./index.js').Value;"],
    [caller, "export {};"],
    ["index.js", "export type Value = number;"],
  ]);
  const code = "const value: string = dependency.read();";
  const requirements = [{ importer: caller, dependency: provider, code }];
  const agreement = { declarations, requirements };
  const result = conflicts(root, agreement, owners);
  expect([...result.feedback.keys()]).toEqual(["entry"]);
  expect(result.feedback.get("entry")).toContain(code);
  expect(result.feedback.get("entry")).toContain("TS2322");
  declarations.set(provider, "export declare function read(): boolean;");
  expect([...conflicts(root, agreement, owners).feedback.keys()]).toEqual([
    "api",
  ]);
});

it("defers a restored probe until the caller's second import is available", () => {
  writeFileSync(join(root, "helper.js"), "export const value = 42;");
  const owners = new Map([
    ["api.js", "api"],
    ["caller.js", "caller"],
    ["helper.js", "helper"],
  ]);
  const declarations = new Map([
    ["api.js", "export declare function read(value: string): void;"],
  ]);
  const requirements = [
    {
      importer: "caller.js",
      dependency: "api.js",
      code: "import {value} from './helper.js'; dependency.read(value);",
    },
  ];
  const agreement = { declarations, requirements };
  expect(conflicts(root, agreement, owners, new Map()).feedback.size).toBe(0);
  declarations.set("caller.js", "export {};");
  expect(conflicts(root, agreement, owners).feedback.get("caller")).toContain(
    "TS7016",
  );
  declarations.set("helper.js", "export declare const value: number;");
  expect(conflicts(root, agreement, owners).feedback.get("api")).toContain(
    "TS2345",
  );
});

it("preserves explicit aliases, re-exports and CommonJS export assignments", () => {
  const common =
    "interface Options { n: number } declare function f(x: Options): void; export = f;";
  expect(explicitExports("c.cjs", common)).toBe(common);
  const api = "type Local<T> = {value: T}; export type {Local as Public};";
  const index = "export type {Public as Box} from './api.mjs';";
  const contracts = { "api.mjs": api, "index.mjs": index, "c.cjs": common };
  check(contracts, {
    "api.mjs": "export interface Public<Item> { value: Item }",
    "index.mjs": index,
    "c.cjs": "function f(x: { n: number }) {} export = f;",
  });
  expect(() =>
    check(contracts, { "index.mjs": "export type Box<T> = {value: T[]};" }),
  ).toThrow("Box");
  expect(() => check(contracts, { "api.mjs": "export {};" })).toThrow("Public");
});

it("compares generic exports with shared arguments, constraints and defaults", () => {
  const api = `type Key = string | number;
    export type Result<T, Seen = never> = T extends readonly unknown[]
      ? T extends Seen ? string[] : { -readonly [I in keyof T]: Result<T[I], Seen | T> }
      : string;
    export interface Pair<K extends Key, V extends { id: K } = { id: K }> { key: K; item: V }
    export default class Failure<C extends object = object, R = unknown> { config?: C; request?: R; }`;
  const impl = api.replaceAll(/\bK\b/g, "Id").replaceAll(/\bR\b/g, "Request");
  check({ "api.js": api }, { "api.js": impl });
  expect(() =>
    check(
      { "api.js": api },
      { "api.js": impl.replace("item: V", "item: V[]") },
    ),
  ).toThrow("Pair");
  expect(() =>
    check(
      { "api.js": api },
      { "api.js": impl.replace("extends Key", "extends string") },
    ),
  ).toThrow("Pair");
  expect(() =>
    check(
      { "api.js": api },
      { "api.js": impl.replace("Request = unknown", "Request = string") },
    ),
  ).toThrow("default");
  expect(() =>
    check(
      { "api.js": api },
      { "api.js": impl.replace(": string;", ": number;") },
    ),
  ).toThrow("Result");
});

it("reports all missing and incompatible types together with value and consumer errors", () => {
  const run = () =>
    check(
      {
        "api.js":
          "export interface A { n: number } export type B = number; export type C<T> = {value: T}; export declare const x: string, y: number;",
        "other.js": "export type D = string; export interface E<T> { id: T }",
      },
      {
        "api.js":
          "export type B = number | null; export type C<T> = {value: T[]}; export const x = 1, y = false;",
        "other.js": "export interface E<U> { id: string }",
      },
      [
        {
          importer: "caller.js",
          dependency: "api.js",
          code: "dependency.x.toUpperCase();",
        },
      ],
    );
  let message = "";
  try {
    run();
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain("api.check.ts");
  expect(message).toContain("caller.usage-0.ts");
  expect(message).toContain("экспорт x");
  expect(message).toContain("экспорт y");
  for (const name of ["A", "B", "C", "D", "E"])
    expect(message).toContain(`экспорт типа ${name}.`);
});

it("compares private symbols across equivalent declarations without mixing brands", () => {
  const brands = "declare const a: unique symbol, b: unique symbol;";
  const types = "export interface Token { readonly [a]: true; value: number; }";
  const expected = { "api.js": brands + types + "export const n: number;" };
  const actual = "export const n = 1;" + brands + types;
  check(expected, { "api.js": actual });
  for (const changed of [
    actual.replace("[a]", "[b]"),
    actual.replace("value: number", "value: string"),
  ])
    expect(() => check(expected, { "api.js": changed })).toThrow("Token");
});

it("accepts identical emitted declarations with a private brand without skipping consumers", () => {
  const local = `declare const brand: unique symbol;
    interface Token { readonly [brand]: true; id: number; }`;
  const contracts = {
    "api.js": local + "export function read<T extends Token>(x: T): T;",
  };
  const files = {
    "api.js":
      local + "export function read<T extends Token>(x: T): T { return x; }",
  };
  check(contracts, files);
  expect(() =>
    check(contracts, {
      "api.js": files["api.js"].replace("id: number", "id: string"),
    }),
  ).toThrow("контракт");
  expect(() =>
    check(contracts, files, [
      {
        importer: "caller.js",
        dependency: "api.js",
        code: "dependency.read({id: 1});",
      },
    ]),
  ).toThrow("caller.usage");
});
