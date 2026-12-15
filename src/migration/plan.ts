import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  executionBatches,
  type CodeGraph,
  type ImportEdge,
  type MigrationBatch,
} from "../planner/index.js";

export function migrationPlan(
  graph: Pick<CodeGraph, "files" | "edges">,
  maxLines: number,
) {
  const batches = executionBatches(graph, { maxLines });
  const owners = new Map<string, string>();
  const exported = new Set<string>();
  const imports = new Map<string, ImportEdge[]>();
  for (const batch of batches) {
    imports.set(batch.id, []);
    for (const file of batch.files) owners.set(file, batch.id);
  }
  // Для контрактов и --redo сохраняем реальные импорты, включая циклы.
  for (const edge of graph.edges) {
    const owner = owners.get(edge.importer)!;
    if (owner === owners.get(edge.dependency)) continue;
    imports.get(owner)!.push(edge);
    exported.add(edge.dependency);
  }
  for (const batch of batches) {
    const required = imports
      .get(batch.id)!
      .map((e) => owners.get(e.dependency)!);
    batch.dependsOn = [...new Set(required)];
  }
  return { batches, owners, imports, exported };
}

export type MigrationPlan = ReturnType<typeof migrationPlan>;

// Повторное ревью затрагивает саму партию и всех прямых и косвенных потребителей.
export function affectedBatches(batches: MigrationBatch[], redo?: string) {
  const affected = new Set<string>();
  if (!redo) return affected;
  if (!batches.some((b) => b.id === redo))
    throw new Error("Нет партии " + redo);
  const consumers = new Map<string, string[]>();
  for (const batch of batches) {
    for (const id of batch.dependsOn) {
      const list = consumers.get(id) ?? [];
      list.push(batch.id);
      consumers.set(id, list);
    }
  }
  affected.add(redo);
  for (const id of affected) {
    for (const consumer of consumers.get(id) ?? []) affected.add(consumer);
  }
  return affected;
}

const planSchema = z.object({
  config: z.object({ name: z.string(), commit: z.string() }),
  resume: z.string().optional(),
  redo: z.string().optional(),
  startedAt: z.string().optional(),
  verify: z.boolean().optional(),
  noPublish: z.boolean().optional(),
  maxLines: z.number(),
  plan: z.object({
    batches: z.array(
      z.object({
        id: z.string().regex(/^batch-\d+$/),
        files: z.array(z.string()),
        lines: z.number(),
      }),
    ),
  }),
});

export function readPlan(file: string) {
  return planSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}
