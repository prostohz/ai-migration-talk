import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadCases } from "../cases.js";
import {
  buildCodeGraph,
  exceedsBatchLimit,
  executionBatches,
} from "../planner/index.js";
import type { ImportIssue } from "../planner/index.js";
import { buildDependencyTree } from "./dependency-tree.js";
import type { DependencyEdge } from "./dependency-tree.js";

export type View = "files" | "batches";

interface Entry {
  key: string;
  lines: number;
  batch?: string;
  files?: string[];
  oversized?: boolean;
}

export interface ViewerEntry extends Entry {
  children: string[];
  dependsOn: string[];
  usedBy: string[];
}

export interface ViewerTree {
  roots: string[];
  entries: Record<string, ViewerEntry>;
}

export interface ViewerCase {
  id: string;
  name: string;
  version: string;
  scope: string;
  maxLines: number;
  lines: number;
  issues: ImportIssue[];
  files: ViewerTree;
  batches: ViewerTree;
}

export function loadViewerCases(repositoryRoot: string): ViewerCase[] {
  return loadCases(repositoryRoot).map(
    ({ id, name, directory, sourceDir, include, exclude, maxLines }) => {
      const rootDir = resolve(repositoryRoot, "cases", directory, sourceDir);
      const scope = [
        ...include,
        ...exclude.map((pattern) => "!" + pattern),
      ].join(", ");
      const manifest: unknown = JSON.parse(
        readFileSync(resolve(rootDir, "package.json"), "utf8"),
      );
      if (
        !manifest ||
        typeof manifest !== "object" ||
        !("version" in manifest) ||
        typeof manifest.version !== "string"
      ) {
        throw new Error(`Missing package version for ${name}`);
      }
      const graph = buildCodeGraph({ rootDir, include, exclude });
      const batches = executionBatches(graph, { maxLines });
      const fileBatches = new Map(
        batches.flatMap((batch) =>
          batch.files.map((file) => [file, batch.id] as const),
        ),
      );
      return {
        id,
        name,
        version: manifest.version,
        scope,
        maxLines,
        lines: graph.files.reduce((sum, file) => sum + file.lines, 0),
        issues: graph.issues,
        files: toTree(
          graph.files.map(({ path, lines }) => ({
            key: path,
            lines,
            batch: fileBatches.get(path),
          })),
          graph.edges.map(({ importer, dependency }) => ({
            source: importer,
            dependency,
          })),
        ),
        batches: toTree(
          batches.map((batch) => ({
            key: batch.id,
            lines: batch.lines,
            files: batch.files,
            oversized: exceedsBatchLimit(
              batch.files.length,
              batch.lines,
              maxLines,
            ),
          })),
          batches.flatMap((batch) =>
            batch.dependsOn.map((dependency) => ({
              source: batch.id,
              dependency,
            })),
          ),
        ),
      };
    },
  );
}

function toTree(
  entries: readonly Entry[],
  edges: readonly DependencyEdge[],
): ViewerTree {
  const keys = entries.map(({ key }) => key);
  const { roots, children } = buildDependencyTree(keys, edges);
  const byKey = new Map<string, ViewerEntry>(
    entries.map((entry, index) => [
      entry.key,
      {
        ...entry,
        children: children[index].map((child) => keys[child]),
        dependsOn: [],
        usedBy: [],
      },
    ]),
  );
  for (const { source, dependency } of edges) {
    byKey.get(source)?.dependsOn.push(dependency);
    byKey.get(dependency)?.usedBy.push(source);
  }
  return {
    roots: roots.map((root) => keys[root]),
    entries: Object.fromEntries(byKey),
  };
}
