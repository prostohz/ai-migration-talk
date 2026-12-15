import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { loadViewerCases } from "../../src/viewer/cases.js";
import type { ViewerTree } from "../../src/viewer/cases.js";

const cases = loadViewerCases(fileURLToPath(new URL("../..", import.meta.url)));

it("loads the Axios case from its source package", () => {
  expect(
    cases.map((item) => [
      item.id,
      item.version,
      item.lines,
      Object.keys(item.files.entries).length,
    ]),
  ).toEqual([["axios", "1.21.0", 9_591, 73]]);
});

it.each(cases)(
  "keeps both trees and the file-to-batch assignment consistent for $name",
  (item) => {
    expect(item.maxLines).toBe(2_000);
    expect(item.issues.length).toBeGreaterThan(0);
    for (const tree of [item.files, item.batches]) verifyTree(tree);

    const batches = Object.values(item.batches.entries);
    expect(batches).toHaveLength(16);
    expect(batches.flatMap(({ files }) => files ?? []).sort()).toEqual(
      Object.keys(item.files.entries).sort(),
    );
    for (const batch of batches) {
      expect(batch.lines).toBeLessThanOrEqual(item.maxLines);
      const files = (batch.files ?? []).map((path) => item.files.entries[path]);
      expect(files.every((file) => file.batch === batch.key)).toBe(true);
      expect(batch.lines).toBe(
        files.reduce((sum, file) => sum + file.lines, 0),
      );
      expect(batch.oversized).toBe(false);
      const dependencies = new Set(
        files.flatMap((file) =>
          file.dependsOn.map((key) => item.files.entries[key].batch),
        ),
      );
      dependencies.delete(batch.key);
      expect(new Set(batch.dependsOn)).toEqual(dependencies);
    }
  },
);

it.each(cases)(
  "groups most files into multi-file batches in the $name case",
  (item) => {
    const batches = Object.values(item.batches.entries);
    const fileCount = Object.keys(item.files.entries).length;
    expect(batches.length).toBeLessThanOrEqual(Math.ceil(fileCount / 2));
    expect(
      batches.filter((batch) => batch.files?.length === 1).length,
    ).toBeLessThan(batches.length / 2);
  },
);

function verifyTree({ roots, entries }: ViewerTree): void {
  const order = [...roots];
  const visited = new Set<string>();
  for (const key of order) {
    expect(visited.has(key)).toBe(false);
    visited.add(key);
    for (const child of entries[key].children) {
      expect(entries[key].dependsOn).toContain(child);
      order.push(child);
    }
    for (const dependency of entries[key].dependsOn)
      expect(entries[dependency].usedBy).toContain(key);
  }
  expect(order.sort()).toEqual(Object.keys(entries).sort());
}
