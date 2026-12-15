import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCodeGraph,
  partitionGraph,
  previewBatches,
} from "../../src/planner/index.js";
import type { CodeGraph } from "../../src/planner/index.js";

function withProject(
  files: Record<string, string>,
  check: (rootDir: string) => void,
): void {
  const rootDir = mkdtempSync(join(tmpdir(), "planner-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      const absolutePath = join(rootDir, path);
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, content);
    }
    check(rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

describe("buildCodeGraph", () => {
  it("resolves ESM, CommonJS, relative paths and aliases while reporting incomplete edges", () => {
    withProject(
      {
        "package.json": JSON.stringify({
          type: "module",
          imports: {
            "#platform": {
              import: "./src/node.mjs",
              require: "./src/node.cjs",
            },
          },
        }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            module: "NodeNext",
            paths: { "@/*": ["./src/*"] },
            outDir: "generated",
          },
        }),
        "src/main.js": [
          'import "@/shared.js"',
          'export { x } from "./shared.js"',
          'import "#platform"',
          "import(`./common.cjs`)",
          "import(target)",
          'import "./missing.js"',
          'import "./excluded.js"',
        ].join("\r\n"),
        "src/common.cjs": 'require("#platform")\nrequire("node:fs")\n',
        "src/shared.ts": "export const x = 1\n",
        "src/node.mjs": "",
        "src/node.cjs": "",
        "src/excluded.js": "",
        "src/types.d.ts": "export type T = string",
        "node_modules/mock/index.js": "",
        "generated/out.js": "",
      },
      (rootDir) => {
        const graph = buildCodeGraph({ rootDir, exclude: ["src/excluded.js"] });
        expect(graph).toEqual({
          files: [
            { path: "src/common.cjs", lines: 2 },
            { path: "src/main.js", lines: 7 },
            { path: "src/node.cjs", lines: 0 },
            { path: "src/node.mjs", lines: 0 },
            { path: "src/shared.ts", lines: 1 },
          ],
          edges: [
            { importer: "src/common.cjs", dependency: "src/node.cjs" },
            { importer: "src/main.js", dependency: "src/common.cjs" },
            { importer: "src/main.js", dependency: "src/node.mjs" },
            { importer: "src/main.js", dependency: "src/shared.ts" },
          ],
          issues: [
            {
              importer: "src/main.js",
              line: 5,
              specifier: "target",
              reason: "computed",
            },
            {
              importer: "src/main.js",
              line: 6,
              specifier: "./missing.js",
              reason: "unresolved",
            },
            {
              importer: "src/main.js",
              line: 7,
              specifier: "./excluded.js",
              reason: "outside-scope",
              resolvedPath: "src/excluded.js",
            },
          ],
        });
      },
    );
  });

  it("keeps a runtime edge when a declaration sits alongside JavaScript", () => {
    withProject(
      {
        "package.json": '{"type":"module"}',
        "index.js": 'export * from "./core.js"',
        "core.js": "export const core = true",
        "core.d.ts": "export declare const core: boolean",
      },
      (rootDir) => {
        expect(buildCodeGraph({ rootDir }).edges).toEqual([
          { importer: "index.js", dependency: "core.js" },
        ]);
        expect(buildCodeGraph({ rootDir, include: [] })).toEqual({
          files: [],
          edges: [],
          issues: [],
        });
      },
    );
  });

  it("uses aliases inherited by an explicit config for type-only imports", () => {
    withProject(
      {
        "tsconfig.json": '{"compilerOptions":{"module":"NodeNext"}}',
        "config/base.json": JSON.stringify({
          compilerOptions: {
            module: "NodeNext",
            paths: { "@lib/*": ["../lib/*"] },
          },
        }),
        "config/project.json": '{"extends":"./base.json"}',
        "src/view.tsx": [
          'import type { Shape } from "@lib/shape.js"',
          'export type Colour = import("@lib/colour.js").Colour',
          "export const view = (shape: Shape) => <span>{shape.name}</span>",
        ].join("\n"),
        "lib/shape.ts": "export type Shape = { name: string }",
        "lib/colour.ts": 'export type Colour = "red" | "blue"',
      },
      (rootDir) => {
        const graph = buildCodeGraph({
          rootDir,
          configPath: "config/project.json",
        });
        expect(graph.edges).toEqual([
          { importer: "src/view.tsx", dependency: "lib/colour.ts" },
          { importer: "src/view.tsx", dependency: "lib/shape.ts" },
        ]);
        expect(graph.issues).toEqual([]);
      },
    );
  });

  it("distinguishes an installed external package from a local file excluded by include", () => {
    withProject(
      {
        "src/main.cjs":
          'require("mock")\nrequire("../config/local.cjs")\nrequire("absent-package")',
        "node_modules/mock/package.json": '{"name":"mock","main":"index.cjs"}',
        "node_modules/mock/index.cjs": "module.exports = true",
        "config/local.cjs": "module.exports = true",
      },
      (rootDir) => {
        expect(buildCodeGraph({ rootDir, include: ["src/**/*.cjs"] })).toEqual({
          files: [{ path: "src/main.cjs", lines: 3 }],
          edges: [],
          issues: [
            {
              importer: "src/main.cjs",
              line: 2,
              specifier: "../config/local.cjs",
              reason: "outside-scope",
              resolvedPath: "config/local.cjs",
            },
            {
              importer: "src/main.cjs",
              line: 3,
              specifier: "absent-package",
              reason: "unresolved",
            },
          ],
        });
      },
    );
  });

  it("returns an empty graph for a project with no matching files", () => {
    withProject(
      { "README.md": "# Project", "index.d.ts": "export {}" },
      (rootDir) => {
        expect(buildCodeGraph({ rootDir })).toEqual({
          files: [],
          edges: [],
          issues: [],
        });
      },
    );
  });

  it("reports invalid roots and invalid configurations", () => {
    withProject(
      { "broken.json": '{"compilerOptions": "NodeNext"}' },
      (rootDir) => {
        expect(() =>
          buildCodeGraph({ rootDir: join(rootDir, "missing") }),
        ).toThrow(/Source directory does not exist/);
        expect(() =>
          buildCodeGraph({ rootDir, configPath: "missing.json" }),
        ).toThrow(/missing\.json/);
        expect(() =>
          buildCodeGraph({ rootDir, configPath: "broken.json" }),
        ).toThrow(/compilerOptions/);
      },
    );
  });
});

describe("planning a source project", () => {
  it("builds the same plan regardless of file creation order", () => {
    const files = {
      "src/entry.cjs":
        'const run = require("../state/a.cjs")\nrequire("../support/init.cjs")',
      "state/a.cjs": 'module.exports = require("./b.cjs")',
      "state/b.cjs": 'exports.run = () => require("./a.cjs")',
      "support/init.cjs":
        'throw new Error("Analyzed files must never execute")',
    };
    const expected: CodeGraph = {
      files: [
        { path: "src/entry.cjs", lines: 2 },
        { path: "state/a.cjs", lines: 1 },
        { path: "state/b.cjs", lines: 1 },
        { path: "support/init.cjs", lines: 1 },
      ],
      edges: [
        { importer: "src/entry.cjs", dependency: "state/a.cjs" },
        { importer: "src/entry.cjs", dependency: "support/init.cjs" },
        { importer: "state/a.cjs", dependency: "state/b.cjs" },
        { importer: "state/b.cjs", dependency: "state/a.cjs" },
      ],
      issues: [],
    };

    for (const sources of [
      files,
      Object.fromEntries(Object.entries(files).reverse()),
    ]) {
      withProject(sources, (rootDir) => {
        const graph = buildCodeGraph({ rootDir });
        expect(graph).toEqual(expected);
        expect(partitionGraph(graph, { maxLines: 2 })).toEqual({
          ok: true,
          batches: [
            {
              id: "batch-1",
              files: ["state/a.cjs", "state/b.cjs"],
              lines: 2,
              dependsOn: [],
            },
            {
              id: "batch-2",
              files: ["support/init.cjs"],
              lines: 1,
              dependsOn: [],
            },
            {
              id: "batch-3",
              files: ["src/entry.cjs"],
              lines: 2,
              dependsOn: ["batch-1", "batch-2"],
            },
          ],
        });
      });
    }
  });
});

describe("partitionGraph", () => {
  const graph: Pick<CodeGraph, "files" | "edges"> = {
    files: ["a", "b", "left", "right", "main", "unused"].map((path) => ({
      path,
      lines: 2,
    })),
    edges: [
      { importer: "a", dependency: "b" },
      { importer: "b", dependency: "a" },
      { importer: "left", dependency: "a" },
      { importer: "right", dependency: "b" },
      { importer: "main", dependency: "left" },
      { importer: "main", dependency: "right" },
    ],
  };

  it("combines flat modules into bounded batches in dependency order", () => {
    const result = partitionGraph(graph, { maxLines: 4 });
    expect(result).toEqual({
      ok: true,
      batches: [
        { id: "batch-1", files: ["a", "b"], lines: 4, dependsOn: [] },
        {
          id: "batch-2",
          files: ["left", "right"],
          lines: 4,
          dependsOn: ["batch-1"],
        },
        {
          id: "batch-3",
          files: ["main", "unused"],
          lines: 4,
          dependsOn: ["batch-2"],
        },
      ],
    });
    const reordered = {
      files: [...graph.files].reverse(),
      edges: [...graph.edges].reverse(),
    };
    expect(partitionGraph(reordered, { maxLines: 4 })).toEqual(result);
    expect({
      ok: true,
      batches: previewBatches(graph, { maxLines: 4 }),
    }).toEqual(result);
  });

  it("keeps the full internal dependency tree in a batch when it fits", () => {
    const result = partitionGraph(graph, { maxLines: 10 });
    expect(result).toEqual({
      ok: true,
      batches: [
        {
          id: "batch-1",
          files: ["a", "b", "left", "main", "right"],
          lines: 10,
          dependsOn: [],
        },
        { id: "batch-2", files: ["unused"], lines: 2, dependsOn: [] },
      ],
    });
  });

  it.each([9, 10])(
    "packs two whole sibling modules only when their combined size fits (limit %i)",
    (maxLines) => {
      const files = [
        { path: "a/first.js", lines: 3 },
        { path: "a/second.js", lines: 2 },
        { path: "b/first.js", lines: 4 },
        { path: "b/second.js", lines: 1 },
      ];
      const plan = partitionGraph({ files, edges: [] }, { maxLines });
      if (!plan.ok) throw new Error("Expected a plan");
      expect(plan.batches.map((batch) => batch.files)).toEqual(
        maxLines === 10
          ? [files.map((file) => file.path)]
          : [
              ["a/first.js", "a/second.js"],
              ["b/first.js", "b/second.js"],
            ],
      );
    },
  );

  it("keeps oversized modules' small tails separate from each other and from complete modules", () => {
    const files = [
      { path: "a/1.js", lines: 9 },
      { path: "a/2.js", lines: 2 },
      { path: "b/1.js", lines: 8 },
      { path: "b/2.js", lines: 3 },
      { path: "c/1.js", lines: 1 },
      { path: "d/1.js", lines: 2 },
    ];
    const plan = partitionGraph({ files, edges: [] }, { maxLines: 10 });
    if (!plan.ok) throw new Error("Expected a plan");
    expect(plan.batches.map((batch) => batch.files)).toEqual([
      ["a/1.js"],
      ["a/2.js"],
      ["b/1.js"],
      ["b/2.js"],
      ["c/1.js", "d/1.js"],
    ]);
  });

  it("orders two small complete modules separately when a fragment must run between them", () => {
    const files = [
      { path: "source/start.js", lines: 1 },
      { path: "target/end.js", lines: 1 },
      { path: "large/base.js", lines: 6 },
      { path: "large/main.js", lines: 6 },
    ];
    const edges = [
      { importer: "large/base.js", dependency: "source/start.js" },
      { importer: "large/main.js", dependency: "large/base.js" },
      { importer: "target/end.js", dependency: "large/main.js" },
    ];
    const plan = partitionGraph({ files, edges }, { maxLines: 10 });
    if (!plan.ok) throw new Error("Expected a plan");
    expect(plan.batches.map((batch) => [batch.files, batch.dependsOn])).toEqual(
      [
        [["source/start.js"], []],
        [["large/base.js"], ["batch-1"]],
        [["large/main.js"], ["batch-2"]],
        [["target/end.js"], ["batch-3"]],
      ],
    );
  });

  it("keeps a small helpers module intact while splitting its oversized consumer module", () => {
    const files = [
      { path: "adapters/http.js", lines: 9 },
      { path: "adapters/fetch.js", lines: 8 },
      { path: "helpers/stream.js", lines: 3 },
      { path: "helpers/session.js", lines: 2 },
      { path: "helpers/shared.js", lines: 1 },
      { path: "helpers/unused.js", lines: 1 },
    ];
    const edges = [
      { importer: "adapters/http.js", dependency: "helpers/stream.js" },
      { importer: "adapters/http.js", dependency: "helpers/session.js" },
      { importer: "adapters/http.js", dependency: "helpers/shared.js" },
      { importer: "adapters/fetch.js", dependency: "helpers/shared.js" },
    ];
    const plan = partitionGraph({ files, edges }, { maxLines: 10 });
    if (!plan.ok) throw new Error("Expected a plan");
    const batches = plan.batches.map((batch) => batch.files);
    expect(batches).toHaveLength(3);
    expect(batches).toContainEqual([
      "helpers/session.js",
      "helpers/shared.js",
      "helpers/stream.js",
      "helpers/unused.js",
    ]);
    expect(batches).toContainEqual(["adapters/http.js"]);
    expect(batches).toContainEqual(["adapters/fetch.js"]);
  });

  it("splits a flat directory of independent rules into multi-file batches", () => {
    const rules = Array.from({ length: 24 }, (_, index) => ({
      path: `rules/rule-${index}.js`,
      lines: 4,
    }));
    const files = [...rules, { path: "registry/index.js", lines: 2 }];
    const edges = rules.map(({ path }) => ({
      importer: "registry/index.js",
      dependency: path,
    }));
    const plan = partitionGraph({ files, edges }, { maxLines: 18 });
    if (!plan.ok) throw new Error("Expected a plan");
    const batches = plan.batches.slice(0, -1);
    expect(batches).toHaveLength(6);
    expect(
      batches.every((batch) => batch.files.length === 4 && batch.lines === 16),
    ).toBe(true);
    expect(plan.batches.at(-1)).toMatchObject({
      files: ["registry/index.js"],
      dependsOn: batches.map((batch) => batch.id),
    });
  });

  it("reports only oversized multi-file cycles when a separate file also exceeds the limit", () => {
    const files = [...graph.files, { path: "large", lines: 9 }];
    expect(
      partitionGraph({ files, edges: graph.edges }, { maxLines: 3 }),
    ).toEqual({
      ok: false,
      oversizedComponents: [{ files: ["a", "b"], lines: 4 }],
    });
  });

  it("plans a large single file on its own between its dependency and importer", () => {
    const files = [
      { path: "base.js", lines: 0 },
      { path: "large.js", lines: 2_001 },
      { path: "main.js", lines: 10 },
    ];
    const edges = [
      { importer: "large.js", dependency: "base.js" },
      { importer: "main.js", dependency: "large.js" },
    ];
    expect(partitionGraph({ files, edges }, { maxLines: 2_000 })).toEqual({
      ok: true,
      batches: [
        { id: "batch-1", files: ["base.js"], lines: 0, dependsOn: [] },
        {
          id: "batch-2",
          files: ["large.js"],
          lines: 2_001,
          dependsOn: ["batch-1"],
        },
        {
          id: "batch-3",
          files: ["main.js"],
          lines: 10,
          dependsOn: ["batch-2"],
        },
      ],
    });
  });

  it("previews an oversized cycle alone and preserves its incoming and outgoing edges", () => {
    const files = [
      { path: "a", lines: 2 },
      { path: "b", lines: 2 },
      { path: "base", lines: 0 },
      { path: "main", lines: 1 },
    ];
    const edges = [
      { importer: "a", dependency: "b" },
      { importer: "b", dependency: "a" },
      { importer: "b", dependency: "base" },
      { importer: "main", dependency: "a" },
    ];
    expect(previewBatches({ files, edges }, { maxLines: 3 })).toEqual([
      { id: "batch-1", files: ["base"], lines: 0, dependsOn: [] },
      { id: "batch-2", files: ["a", "b"], lines: 4, dependsOn: ["batch-1"] },
      { id: "batch-3", files: ["main"], lines: 1, dependsOn: ["batch-2"] },
    ]);
  });

  it("handles a deep import chain without relying on the call stack", () => {
    const files = Array.from({ length: 12_000 }, (_, index) => ({
      path: `${index}`,
      lines: 1,
    }));
    const edges = files.slice(1).map((file, index) => ({
      importer: file.path,
      dependency: files[index].path,
    }));
    const result = partitionGraph({ files, edges }, { maxLines: 1_000 });
    expect(result.ok && result.batches).toHaveLength(12);
  });

  it("keeps a directory module together when its files have different prerequisites", () => {
    const files = [
      { path: "core/a.js", lines: 3 },
      { path: "core/b.js", lines: 3 },
      { path: "consumer/a.js", lines: 1 },
      { path: "consumer/b.js", lines: 1 },
    ];
    const edges = [
      { importer: "consumer/a.js", dependency: "consumer/b.js" },
      { importer: "consumer/a.js", dependency: "core/a.js" },
      { importer: "consumer/b.js", dependency: "core/b.js" },
    ];
    expect(partitionGraph({ files, edges }, { maxLines: 3 })).toEqual({
      ok: true,
      batches: [
        { id: "batch-1", files: ["core/a.js"], lines: 3, dependsOn: [] },
        { id: "batch-2", files: ["core/b.js"], lines: 3, dependsOn: [] },
        {
          id: "batch-3",
          files: ["consumer/a.js", "consumer/b.js"],
          lines: 2,
          dependsOn: ["batch-1", "batch-2"],
        },
      ],
    });
  });

  it("packs a parent and nested module together with their private files", () => {
    const files = [
      "lib/format/index.js",
      "lib/format/numbers.js",
      "lib/format/table/index.js",
      "lib/format/table/render.js",
    ].map((path) => ({ path, lines: 2 }));
    const edges = [
      { importer: "lib/format/index.js", dependency: "lib/format/numbers.js" },
      {
        importer: "lib/format/index.js",
        dependency: "lib/format/table/index.js",
      },
      {
        importer: "lib/format/table/index.js",
        dependency: "lib/format/table/render.js",
      },
    ];
    expect(partitionGraph({ files, edges }, { maxLines: 8 })).toEqual({
      ok: true,
      batches: [
        {
          id: "batch-1",
          files: files.map((file) => file.path),
          lines: 8,
          dependsOn: [],
        },
      ],
    });
  });

  it.each([5, 6])(
    "joins interleaved whole modules if they fit, otherwise orders their parts (limit %i)",
    (maxLines) => {
      const files = ["lib/main.js", "bridge.js", "lib/base.js"].map((path) => ({
        path,
        lines: 2,
      }));
      const edges = [
        { importer: "lib/main.js", dependency: "bridge.js" },
        { importer: "bridge.js", dependency: "lib/base.js" },
      ];
      expect(partitionGraph({ files, edges }, { maxLines })).toEqual({
        ok: true,
        batches:
          maxLines === 6
            ? [
                {
                  id: "batch-1",
                  files: ["bridge.js", "lib/base.js", "lib/main.js"],
                  lines: 6,
                  dependsOn: [],
                },
              ]
            : [
                {
                  id: "batch-1",
                  files: ["lib/base.js"],
                  lines: 2,
                  dependsOn: [],
                },
                {
                  id: "batch-2",
                  files: ["bridge.js"],
                  lines: 2,
                  dependsOn: ["batch-1"],
                },
                {
                  id: "batch-3",
                  files: ["lib/main.js"],
                  lines: 2,
                  dependsOn: ["batch-2"],
                },
              ],
      });
    },
  );

  it("partitions oversized siblings the same way in isolation and with cross-module imports", () => {
    const paths = ["base.js", "format.js", "index.js", "parse.js"];
    const filesFor = (module: string) =>
      paths.map((path) => ({ path: module + "/" + path, lines: 3 }));
    const edgesFor = (module: string) => [
      { importer: module + "/index.js", dependency: module + "/parse.js" },
      { importer: module + "/parse.js", dependency: module + "/base.js" },
    ];
    const options = { maxLines: 7 };
    const isolated = ["reader", "writer"].flatMap((module) => {
      const plan = partitionGraph(
        { files: filesFor(module), edges: edgesFor(module) },
        options,
      );
      if (!plan.ok) throw new Error("Expected a plan");
      return plan.batches.map((batch) => batch.files);
    });
    const together = partitionGraph(
      {
        files: [...filesFor("reader"), ...filesFor("writer")],
        edges: [
          ...edgesFor("reader"),
          ...edgesFor("writer"),
          { importer: "writer/base.js", dependency: "reader/index.js" },
        ],
      },
      options,
    );
    if (!together.ok) throw new Error("Expected a plan");
    expect(together.batches).toHaveLength(4);
    expect(together.batches.map((batch) => batch.files)).toEqual(
      expect.arrayContaining(isolated),
    );
  });

  it("accepts an empty graph", () => {
    expect(partitionGraph({ files: [], edges: [] }, { maxLines: 1 })).toEqual({
      ok: true,
      batches: [],
    });
  });

  it.each([-1, 0, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid maxLines %s",
    (maxLines) => {
      expect(() => partitionGraph(graph, { maxLines })).toThrow(RangeError);
    },
  );

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid file weight %s",
    (lines) => {
      const files = [{ path: "invalid.js", lines }];
      expect(() =>
        partitionGraph({ files, edges: [] }, { maxLines: 1 }),
      ).toThrow(/Invalid line count for invalid\.js/);
    },
  );

  it("rejects duplicate files and imports with missing endpoints", () => {
    const file = { path: "main.js", lines: 1 };
    expect(() =>
      partitionGraph({ files: [file, file], edges: [] }, { maxLines: 1 }),
    ).toThrow(/Duplicate source file/);
    for (const edge of [
      { importer: "main.js", dependency: "missing.js" },
      { importer: "missing.js", dependency: "main.js" },
    ]) {
      expect(() =>
        partitionGraph({ files: [file], edges: [edge] }, { maxLines: 1 }),
      ).toThrow(/unknown file/);
    }
  });
});
