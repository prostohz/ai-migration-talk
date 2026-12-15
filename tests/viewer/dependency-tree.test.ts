import { expect, it } from "vitest";
import { buildDependencyTree } from "../../src/viewer/dependency-tree.js";

it("shows a shared dependency once and handles a cycle without an entry point", () => {
  const keys = ["entry", "parse", "shared", "write", "standalone"];
  const edges = [
    { source: "entry", dependency: "parse" },
    { source: "entry", dependency: "write" },
    { source: "parse", dependency: "shared" },
    { source: "write", dependency: "shared" },
    { source: "shared", dependency: "entry" },
  ];
  const expected = { roots: [4, 0], children: [[1, 3], [2], [], [], []] };
  expect(buildDependencyTree(keys, edges)).toEqual(expected);
  expect(buildDependencyTree(keys, [...edges].reverse())).toEqual(expected);
});
