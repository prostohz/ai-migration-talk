import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { loadViewerCases } from "../../src/viewer/cases.js";
import type { View } from "../../src/viewer/cases.js";
import {
  buildNeighborhood,
  buildOverview,
  layoutDependencyMap,
} from "../../src/viewer/dependency-map.js";

const cases = loadViewerCases(fileURLToPath(new URL("../..", import.meta.url)));

it.each(cases)(
  "represents each $name file and batch and preserves dependency directions",
  (item) => {
    for (const view of ["files", "batches"] satisfies View[]) {
      const tree = item[view];
      const map = buildOverview(tree, view);
      const membership = new Map(
        map.nodes.flatMap((node) =>
          (node.members ?? [node.id]).map((key) => [key, node.id] as const),
        ),
      );
      expect([...membership.keys()].sort()).toEqual(
        Object.keys(tree.entries).sort(),
      );

      const expected = new Map<string, number>();
      for (const { key, dependsOn } of Object.values(tree.entries)) {
        const source = membership.get(key);
        for (const dependency of dependsOn) {
          const target = membership.get(dependency);
          if (source === target && map.mode !== "entries") continue;
          const pair = JSON.stringify([source, target]);
          expected.set(pair, (expected.get(pair) ?? 0) + 1);
        }
      }
      expect(
        new Map(
          map.edges.map(({ source, target, count }) => [
            JSON.stringify([source, target]),
            count,
          ]),
        ),
      ).toEqual(expected);

      const layout = layoutDependencyMap(map);
      expect(
        layout.nodes.every(
          ({ x, y, width, height }) =>
            x >= 0 &&
            y >= 0 &&
            x + width <= layout.width &&
            y + height <= layout.height,
        ),
      ).toBe(true);
      expect(
        layout.edges.every(
          ({ points }) =>
            points.length >= 2 &&
            points.every(
              ({ x, y }) => Number.isFinite(x) && Number.isFinite(y),
            ),
        ),
      ).toBe(true);
    }
  },
);

it("keeps every dependency of the Axios HTTP adapter reachable from its group", () => {
  const { files } = cases.find(({ id }) => id === "axios")!;
  const adapter = files.entries["lib/adapters/http.js"];
  const map = buildNeighborhood(files, "files", adapter);
  const outgoing = map.nodes.find(({ id }) => id === "neighbors:outgoing");

  expect(outgoing?.members).toEqual(adapter.dependsOn);
  expect(map.edges).toContainEqual({
    source: adapter.key,
    target: outgoing?.id,
    count: adapter.dependsOn.length,
  });
  expect(map.nodes.length).toBeLessThan(10);
});

it("groups a long chain of batches without losing dependencies between levels", () => {
  const keys = Array.from({ length: 30 }, (_, i) => `batch-${i + 1}`);
  const entries = Object.fromEntries(
    keys.map((key, i) => [
      key,
      {
        key,
        lines: 1,
        children: [],
        dependsOn: i ? [keys[i - 1]] : [],
        usedBy: keys.slice(i + 1, i + 2),
      },
    ]),
  );
  const tree = { roots: [keys.at(-1)!], entries };
  const map = buildOverview(tree, "batches");
  expect(map.mode).toBe("levels");
  expect(map.nodes.flatMap((node) => node.members)).toEqual(keys);
  expect(map.edges).toEqual(
    map.nodes.slice(1).map((node, i) => ({
      source: node.id,
      target: map.nodes[i].id,
      count: 1,
    })),
  );
  expect(buildOverview(tree, "batches", { group: false }).nodes).toHaveLength(
    keys.length,
  );
});

it.each(["files", "batches"] as const)(
  "shows each Axios node and every direct dependency in the full %s map",
  (view) => {
    const tree = cases.find(({ id }) => id === "axios")![view];
    const entries = Object.values(tree.entries);
    const map = buildOverview(tree, view, { group: false });

    expect(map.nodes.map(({ id }) => id)).toEqual(
      entries.map(({ key }) => key),
    );
    expect(map.nodes.every(({ members }) => members === undefined)).toBe(true);
    expect(map.edges).toEqual(
      entries.flatMap(({ key, dependsOn }) =>
        dependsOn.map((target) => ({ source: key, target, count: 1 })),
      ),
    );
    const layout = layoutDependencyMap(map);
    expect(layout.edges).toHaveLength(map.edges.length);
  },
);
