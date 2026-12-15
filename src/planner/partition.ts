import { posix } from "node:path";
import type { CodeGraph, SourceFile } from "./graph.js";

export interface PartitionOptions {
  maxLines: number;
}

export interface MigrationBatch {
  id: string;
  files: string[];
  lines: number;
  dependsOn: string[];
}

export interface OversizedComponent {
  files: string[];
  lines: number;
}

export type PartitionResult =
  | { ok: true; batches: MigrationBatch[] }
  | { ok: false; oversizedComponents: OversizedComponent[] };

type FileGraph = Pick<CodeGraph, "files" | "edges">;

export function exceedsBatchLimit(
  fileCount: number,
  lines: number,
  maxLines: number,
): boolean {
  return fileCount > 1 && lines > maxLines;
}

export function partitionGraph(
  graph: FileGraph,
  { maxLines }: PartitionOptions,
): PartitionResult {
  const components = analyzeComponents(graph, maxLines);
  const { files, cycles, sizes } = components;
  const oversizedComponents = cycles.flatMap((members, index) =>
    exceedsBatchLimit(members.length, sizes[index], maxLines)
      ? [describeComponent(members, files)]
      : [],
  );
  if (oversizedComponents.length > 0) return { ok: false, oversizedComponents };
  return { ok: true, batches: buildBatches(components, maxLines) };
}

/** Keeps each oversized component as a separate node for inspection. */
export function previewBatches(
  graph: FileGraph,
  { maxLines }: PartitionOptions,
): MigrationBatch[] {
  return buildBatches(analyzeComponents(graph, maxLines), maxLines);
}

/** В смешанной сборке ещё не перенесённые участники цикла остаются JS. */
export function executionBatches(
  graph: FileGraph,
  options: PartitionOptions,
): MigrationBatch[] {
  const sizes = new Map(graph.files.map((file) => [file.path, file.lines]));
  const batches: MigrationBatch[] = [];
  const lastPart = new Map<string, string>();
  for (const batch of previewBatches(graph, options)) {
    let dependsOn = batch.dependsOn.map((id) => lastPart.get(id)!);
    let files: string[] = [];
    let lines = 0;
    function flush() {
      const id = batchId(batches.length);
      batches.push({ id, files, lines, dependsOn });
      lastPart.set(batch.id, id);
      dependsOn = [id];
      files = [];
      lines = 0;
    }
    for (const path of batch.files) {
      const size = sizes.get(path)!;
      if (files.length && lines + size > options.maxLines) flush();
      files.push(path);
      lines += size;
    }
    flush();
  }
  return batches;
}

/** Взаимозависимые партии образуют одну вершину графа зависимостей. */
export function batchComponents(batches: readonly MigrationBatch[]) {
  const indices = new Map(batches.map(({ id }, index) => [id, index]));
  const importers = batches.map(() => new Set<number>());
  const dependencies = batches.map(({ dependsOn }, index) => {
    const refs = new Set<number>();
    for (const id of dependsOn) {
      const dep = indices.get(id);
      if (dep === undefined) throw new Error(`Нет партии ${id}`);
      refs.add(dep);
      importers[dep].add(index);
    }
    return refs;
  });
  const groups = stronglyConnectedComponents(dependencies, importers);
  const graph = groupGraph(dependencies, groups);
  return groups.map((members, index) => ({
    batches: members.map((member) => batches[member]),
    dependencies: graph.dependencies[index],
    importers: graph.importers[index],
  }));
}

function analyzeComponents(graph: FileGraph, maxLines: number) {
  if (!Number.isSafeInteger(maxLines) || maxLines < 1) {
    throw new RangeError("maxLines must be a positive safe integer");
  }

  const files = [...graph.files].sort((left, right) =>
    comparePaths(left.path, right.path),
  );
  const fileIndices = new Map<string, number>();
  for (const [index, file] of files.entries()) {
    if (fileIndices.has(file.path))
      throw new Error(`Duplicate source file: ${file.path}`);
    if (!Number.isSafeInteger(file.lines) || file.lines < 0) {
      throw new RangeError(
        `Invalid line count for ${file.path}: ${file.lines}`,
      );
    }
    fileIndices.set(file.path, index);
  }

  const dependencies = files.map(() => new Set<number>());
  const importers = files.map(() => new Set<number>());
  for (const edge of graph.edges) {
    const importer = fileIndices.get(edge.importer);
    const dependency = fileIndices.get(edge.dependency);
    if (importer === undefined || dependency === undefined) {
      throw new Error(
        `Import edge references an unknown file: ${edge.importer} -> ${edge.dependency}`,
      );
    }
    dependencies[importer].add(dependency);
    importers[dependency].add(importer);
  }

  const cycles = stronglyConnectedComponents(dependencies, importers);
  const sizes = cycles.map((members) =>
    members.reduce((sum, file) => sum + files[file].lines, 0),
  );
  return { files, dependencies, cycles, sizes };
}

function buildBatches(
  { files, dependencies, cycles, sizes }: ReturnType<typeof analyzeComponents>,
  maxLines: number,
): MigrationBatch[] {
  const componentGraph = groupGraph(dependencies, cycles);
  const units = directoryUnits(files, dependencies, maxLines);
  const unitOf = membership(units);
  const modules = cycles.map((members, index) => {
    const unit = unitOf[members[0]];
    return sizes[index] <= maxLines &&
      members.every((file) => unitOf[file] === unit)
      ? unit
      : units.length + index;
  });
  const candidates = splitModules(componentGraph, modules, sizes, maxLines);

  // Цикл между партиями может появиться даже в ацикличном графе файлов:
  // например, A/main → B/bridge → A/base. Чередуем части A и B только
  // внутри такого цикла. Остальные локальные партии сохраняем целиком.
  const batchGraph = groupGraph(componentGraph.dependencies, candidates);
  const clusters = stronglyConnectedComponents(
    batchGraph.dependencies,
    batchGraph.importers,
  );
  let groups = candidates;
  let finalGraph = batchGraph;
  if (clusters.some((cluster) => cluster.length > 1)) {
    groups = clusters.flatMap((cluster) =>
      cluster.length === 1
        ? [candidates[cluster[0]]]
        : splitInterleavedBatches(
            cluster.map((index) => candidates[index]),
            componentGraph,
          ),
    );
    finalGraph = groupGraph(componentGraph.dependencies, groups);
  }
  const groupFiles = groups.map((group) =>
    group.flatMap((component) => cycles[component]),
  );
  const groupOfFile = membership(groupFiles);
  const weights = groups.map((group) =>
    group.reduce((sum, component) => sum + sizes[component], 0),
  );
  const whole = weights.map((lines) => lines <= maxLines);
  for (const unit of units) {
    const first = groupOfFile[unit[0]];
    if (unit.some((file) => groupOfFile[file] !== first)) {
      for (const file of unit) whole[groupOfFile[file]] = false;
    }
  }
  const packed = packWholeModules(finalGraph, whole, weights, maxLines);
  const packedGraph = groupGraph(finalGraph.dependencies, packed);
  const order = dependencyOrder(packedGraph);
  const batchIndex = new Map(order.map((group, index) => [group, index]));
  return order.map((group, index): MigrationBatch => {
    const members = packed[group]
      .flatMap((part) => groupFiles[part])
      .sort(byIndex);
    return {
      id: batchId(index),
      ...describeComponent(members, files),
      dependsOn: [...packedGraph.dependencies[group]]
        .map((dep) => batchIndex.get(dep)!)
        .sort(byIndex)
        .map(batchId),
    };
  });
}

interface IndexedGraph {
  dependencies: Set<number>[];
  importers: Set<number>[];
}

function membership(groups: readonly number[][]): number[] {
  const groupOf: number[] = [];
  for (const [index, members] of groups.entries()) {
    for (const member of members) groupOf[member] = index;
  }
  return groupOf;
}

function groupGraph(
  edges: ReadonlyArray<ReadonlySet<number>>,
  groups: readonly number[][],
): IndexedGraph {
  const groupOf = membership(groups);
  const dependencies = groups.map(() => new Set<number>());
  const importers = groups.map(() => new Set<number>());
  for (const [node, references] of edges.entries()) {
    const from = groupOf[node];
    for (const reference of references) {
      const to = groupOf[reference];
      if (from === to) continue;
      dependencies[from].add(to);
      importers[to].add(from);
    }
  }
  return { dependencies, importers };
}

function directoryUnits(
  files: readonly SourceFile[],
  dependencies: ReadonlyArray<ReadonlySet<number>>,
  maxLines: number,
): number[][] {
  const directories = new Map<string, number[]>();
  for (const [index, file] of files.entries()) {
    const path = posix.dirname(file.path);
    const members = directories.get(path) ?? [];
    members.push(index);
    directories.set(path, members);
  }
  const directoryFiles = [...directories.values()];
  const directoryGraph = groupGraph(dependencies, directoryFiles);
  // Взаимные импорты каталогов допускают совместный перенос, если влезают
  // все их файлы, включая те, которые не участвуют в цепочке импортов.
  return stronglyConnectedComponents(
    directoryGraph.dependencies,
    directoryGraph.importers,
  ).flatMap((cluster) => {
    const parts = cluster.map((index) => directoryFiles[index]);
    if (parts.length === 1) return parts;
    const members = parts.flat();
    return members.reduce((sum, file) => sum + files[file].lines, 0) <= maxLines
      ? [members]
      : parts;
  });
}

function splitModules(
  graph: IndexedGraph,
  modules: readonly number[],
  sizes: readonly number[],
  maxLines: number,
): number[][] {
  const entries = modules.flatMap((module, index) =>
    [...graph.importers[index]].some((caller) => modules[caller] === module)
      ? []
      : [index],
  );
  const internal = graph.dependencies.map(
    (references, index) =>
      new Set(
        [...references]
          .filter((dep) => modules[dep] === modules[index])
          .sort(byIndex),
      ),
  );
  const candidates: number[][] = [];
  const open = new Map<number, { members: number[]; lines: number }>();
  // Обход от каждой точки входа оставляет её зависимости рядом даже при
  // наличии других независимых ветвей в том же каталоге.
  for (const node of finishingOrder(internal, entries)) {
    const module = modules[node];
    let batch = open.get(module);
    if (!batch || sizes[node] > maxLines - batch.lines) {
      batch = { members: [], lines: 0 };
      open.set(module, batch);
      candidates.push(batch.members);
    }
    batch.members.push(node);
    batch.lines += sizes[node];
  }
  return candidates;
}

function splitInterleavedBatches(
  candidates: number[][],
  graph: IndexedGraph,
): number[][] {
  const nodes = candidates.flat();
  const localIndex = new Map(nodes.map((node, index) => [node, index]));
  const localEdges = nodes.map((node) => {
    const dependencies = new Set<number>();
    for (const dep of graph.dependencies[node]) {
      const local = localIndex.get(dep);
      if (local !== undefined) dependencies.add(local);
    }
    return dependencies;
  });
  const candidateOf = candidates.flatMap((members, index) =>
    members.map(() => index),
  );
  let groups = nodes.map((_, index) => [index]);
  // Сначала сохраняем крупные партии. Каждый выход из текущей партии
  // и возврат в неё требует новой части. На одном этапе части совместимы.
  const priority = candidates
    .map((_, index) => index)
    .sort((a, b) => candidates[b].length - candidates[a].length);
  for (const candidate of priority) {
    if (candidates[candidate].length === 1) continue;
    const current = groupGraph(localEdges, groups);
    const stages: number[] = [];
    const owner = groups.map((members) => candidateOf[members[0]]);
    const byStage = new Map<number, number[]>();
    for (const index of dependencyOrder(current)) {
      const inside = owner[index] === candidate;
      let stage = inside ? 1 : 0;
      for (const dep of current.dependencies[index]) {
        const enters = inside && owner[dep] !== candidate;
        stage = Math.max(stage, stages[dep] + Number(enters));
      }
      stages[index] = stage;
      if (inside) {
        const part = byStage.get(stage) ?? [];
        for (const member of groups[index]) part.push(member);
        byStage.set(stage, part);
      }
    }
    groups = groups
      .filter((_, index) => owner[index] !== candidate)
      .concat([...byStage.values()]);
  }
  return groups.map((members) => members.map((index) => nodes[index]));
}

function packWholeModules(
  graph: IndexedGraph,
  whole: readonly boolean[],
  weights: readonly number[],
  maxLines: number,
): number[][] {
  const groups: number[][] = [];
  const destination: number[] = [];
  const stages: number[] = [];
  const openByStage = new Map<number, { index: number; remaining: number }[]>();
  for (const node of dependencyOrder(graph)) {
    // Если путь из целого модуля в другой проходит через фрагмент, эти
    // модули должны попасть в разные партии, иначе получится цикл.
    let stage = whole[node] ? 1 : 0;
    for (const dep of graph.dependencies[node]) {
      const enters = whole[node] && !whole[dep];
      stage = Math.max(stage, stages[dep] + Number(enters));
    }
    stages[node] = stage;
    if (!whole[node]) {
      groups.push([node]);
      continue;
    }

    let earliest = 0;
    for (const dep of graph.dependencies[node]) {
      if (whole[dep] && stages[dep] === stage)
        earliest = Math.max(earliest, destination[dep]);
    }
    const open = openByStage.get(stage) ?? [];
    let batch = open.find(
      (batch) => batch.index >= earliest && weights[node] <= batch.remaining,
    );
    if (!batch) {
      batch = { index: groups.length, remaining: maxLines };
      groups.push([]);
      open.push(batch);
      openByStage.set(stage, open);
    }
    destination[node] = batch.index;
    groups[batch.index].push(node);
    batch.remaining -= weights[node];
  }
  return groups;
}

function dependencyOrder({ dependencies, importers }: IndexedGraph): number[] {
  const remaining = dependencies.map((references) => references.size);
  const order = remaining.flatMap((count, component) =>
    count === 0 ? [component] : [],
  );
  for (const component of order) {
    for (const importer of [...importers[component]].sort(byIndex)) {
      if (--remaining[importer] === 0) order.push(importer);
    }
  }
  return order;
}

function finishingOrder(
  dependencies: ReadonlyArray<ReadonlySet<number>>,
  starts: Iterable<number>,
): number[] {
  const finished: number[] = [];
  const visited = new Set<number>();
  for (const start of starts) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack = [{ file: start, edges: dependencies[start].values() }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const edge = frame.edges.next();
      if (edge.done) {
        finished.push(frame.file);
        stack.pop();
      } else if (!visited.has(edge.value)) {
        visited.add(edge.value);
        stack.push({
          file: edge.value,
          edges: dependencies[edge.value].values(),
        });
      }
    }
  }

  return finished;
}

// Два итеративных обхода Косарайю. Глубина графа не ограничена стеком вызовов.
function stronglyConnectedComponents(
  dependencies: ReadonlyArray<ReadonlySet<number>>,
  importers: ReadonlyArray<ReadonlySet<number>>,
): number[][] {
  const finished = finishingOrder(dependencies, dependencies.keys());
  const visited = new Set<number>();
  const components: number[][] = [];
  for (const start of finished.reverse()) {
    if (visited.has(start)) continue;
    visited.add(start);
    const members: number[] = [];
    const stack = [start];
    while (stack.length > 0) {
      const file = stack[stack.length - 1];
      stack.pop();
      members.push(file);
      for (const importer of importers[file]) {
        if (visited.has(importer)) continue;
        visited.add(importer);
        stack.push(importer);
      }
    }
    components.push(members.sort(byIndex));
  }
  return components.sort((left, right) => left[0] - right[0]);
}

function describeComponent(
  members: readonly number[],
  files: readonly SourceFile[],
): OversizedComponent {
  return {
    files: members.map((member) => files[member].path),
    lines: members.reduce((sum, member) => sum + files[member].lines, 0),
  };
}

function comparePaths(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function byIndex(left: number, right: number): number {
  return left - right;
}

function batchId(index: number): string {
  return `batch-${index + 1}`;
}
