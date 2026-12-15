export interface DependencyEdge {
  source: string;
  dependency: string;
}

export function buildDependencyTree(
  keys: readonly string[],
  edges: readonly DependencyEdge[],
): { roots: number[]; children: number[][] } {
  const ids = new Map<string, number>();
  for (const [index, key] of keys.entries()) {
    if (ids.has(key)) throw new Error(`Duplicate graph node: ${key}`);
    ids.set(key, index);
  }
  const dependencies = keys.map(() => new Set<number>());
  const incoming = new Set<number>();
  for (const { source, dependency } of edges) {
    const from = ids.get(source);
    const to = ids.get(dependency);
    if (from === undefined || to === undefined)
      throw new Error(
        `Graph edge references an unknown node: ${source} -> ${dependency}`,
      );
    dependencies[from].add(to);
    incoming.add(to);
  }

  const ordered = dependencies.map((targets) =>
    [...targets].sort((left, right) => left - right),
  );
  const roots = keys.flatMap((_, index) =>
    incoming.has(index) ? [] : [index],
  );
  const visited = new Set<number>();
  const children = keys.map<number[]>(() => []);
  function grow(starts: readonly number[]): void {
    const queue = [...starts];
    for (const root of starts) visited.add(root);
    for (const node of queue) {
      for (const dependency of ordered[node]) {
        if (visited.has(dependency)) continue;
        visited.add(dependency);
        children[node].push(dependency);
        queue.push(dependency);
      }
    }
  }

  grow(roots);
  for (const node of keys.keys()) {
    if (visited.has(node)) continue;
    roots.push(node);
    grow([node]);
  }
  return { roots, children };
}
