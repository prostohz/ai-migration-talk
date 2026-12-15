import assert from "node:assert/strict";
import { posix } from "node:path";
import { it } from "vitest";
import { partitionGraph } from "../../src/planner/index.js";
import type { ImportEdge, MigrationBatch } from "../../src/planner/index.js";

const sizes = new Map([
  ["src/a.js", 0],
  ["src/b.js", 1],
  ["lib/c.js", 2],
]);
const paths = [...sizes.keys()].sort();
const files = paths.map((path) => ({ path, lines: sizes.get(path)! }));
const possibleEdges = paths.flatMap((importer) =>
  paths.map((dependency) => ({ importer, dependency })),
);

function mutuallyReachableFiles(edges: ImportEdge[]): string[][] {
  const reachable = new Map<string, Set<string>>();
  for (const start of paths) {
    const visited = new Set([start]);
    for (const next of visited) {
      for (const edge of edges) {
        if (edge.importer === next) visited.add(edge.dependency);
      }
    }
    reachable.set(start, visited);
  }

  const ungrouped = new Set(paths);
  const groups: string[][] = [];
  for (const path of ungrouped) {
    const group = [...ungrouped].filter(
      (other) =>
        reachable.get(path)!.has(other) && reachable.get(other)!.has(path),
    );
    groups.push(group);
    for (const member of group) ungrouped.delete(member);
  }
  return groups;
}

function verifyBatches(
  batches: MigrationBatch[],
  edges: ImportEdge[],
  groups: string[][],
  maxLines: number,
  scenario: string,
): void {
  assert.deepEqual(
    batches.flatMap((batch) => batch.files).sort(),
    paths,
    scenario,
  );
  const batchOfFile = new Map(
    batches.flatMap((batch, index) =>
      batch.files.map((file) => [file, index] as const),
    ),
  );
  for (const group of groups) {
    assert.equal(
      new Set(group.map((file) => batchOfFile.get(file))).size,
      1,
      scenario,
    );
  }

  const expectedDependencies = batches.map(() => new Set<string>());
  for (const { importer, dependency } of edges) {
    const from = batchOfFile.get(importer)!;
    const to = batchOfFile.get(dependency)!;
    if (from === to) continue;
    assert(to < from, scenario);
    expectedDependencies[from].add(batches[to].id);
  }

  for (const [index, batch] of batches.entries()) {
    const directories = new Set(batch.files.map((path) => posix.dirname(path)));
    if (directories.size > 1) {
      const wholeModules = paths.filter((path) =>
        directories.has(posix.dirname(path)),
      );
      const cycle = groups.find((group) => group.includes(batch.files[0]));
      if (batch.files.length === wholeModules.length)
        assert.deepEqual(batch.files, wholeModules, scenario);
      else assert.deepEqual(batch.files, cycle, scenario);
    }
    assert.equal(
      batch.lines,
      batch.files.reduce((sum, file) => sum + sizes.get(file)!, 0),
      scenario,
    );
    assert(batch.files.length === 1 || batch.lines <= maxLines, scenario);
    assert.deepEqual(
      new Set(batch.dependsOn),
      expectedDependencies[index],
      scenario,
    );
    assert.equal(
      batch.dependsOn.length,
      expectedDependencies[index].size,
      scenario,
    );
  }
}

it.each([1, 2, 3])(
  "satisfies the partition invariants for every three-file graph at maxLines %s",
  (maxLines) => {
    // Nine possible directed edges including self-imports give 512 graphs.
    for (
      let edgeMask = 0;
      edgeMask < 2 ** possibleEdges.length;
      edgeMask += 1
    ) {
      const edges = possibleEdges.filter(
        (_, index) => (edgeMask & (1 << index)) !== 0,
      );
      const scenario = `edge mask ${edgeMask}, line limit ${maxLines}`;
      const groups = mutuallyReachableFiles(edges);
      const oversizedComponents = groups
        .map((members) => ({
          files: members,
          lines: members.reduce((sum, file) => sum + sizes.get(file)!, 0),
        }))
        .filter(
          (component) =>
            component.files.length > 1 && component.lines > maxLines,
        );

      const result = partitionGraph({ files, edges }, { maxLines });
      const reversed = {
        files: [...files].reverse(),
        edges: [...edges].reverse(),
      };
      assert.deepEqual(
        partitionGraph(reversed, { maxLines }),
        result,
        scenario,
      );
      if (oversizedComponents.length > 0) {
        assert.deepEqual(result, { ok: false, oversizedComponents }, scenario);
      } else {
        assert(result.ok, scenario);
        verifyBatches(result.batches, edges, groups, maxLines, scenario);
      }
    }
  },
);
