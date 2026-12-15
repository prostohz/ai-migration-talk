import dagre from "@dagrejs/dagre";
import type { View, ViewerEntry, ViewerTree } from "./cases.js";

const number = new Intl.NumberFormat("ru-RU");
const overviewThreshold = 24;
const neighborhoodLimit = 8;

export interface MapNode {
  id: string;
  label: string;
  detail: string;
  members?: string[];
  oversized?: boolean;
}

interface MapEdge {
  source: string;
  target: string;
  count: number;
}

interface DependencyMap {
  nodes: MapNode[];
  edges: MapEdge[];
  mode: "entries" | "directories" | "levels" | "neighborhood";
}

function directory(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

function entryNode(entry: ViewerEntry, view: View): MapNode {
  return {
    id: entry.key,
    oversized: entry.oversized,
    label: entry.key.split("/").at(-1) ?? entry.key,
    detail:
      view === "files"
        ? directory(entry.key) || "Корень проекта"
        : `Файлов ${number.format(entry.files?.length ?? 0)} · ${number.format(entry.lines)} строк`,
  };
}

export function buildOverview(
  tree: ViewerTree,
  view: View,
  { group = true } = {},
): DependencyMap {
  const entries = Object.values(tree.entries);
  if (group && entries.length > overviewThreshold) {
    if (view === "files") {
      return groupOverview(entries, "directories", ({ key }) => {
        const path = directory(key).split("/").slice(0, 2).join("/");
        return { id: `directory:${path}`, label: path || "Корень проекта" };
      });
    }
    const levels = batchLevels(tree);
    const lastLevel = Math.max(...levels.values());
    const individualLevels = Math.min(lastLevel, 3);
    const span = Math.max(1, Math.ceil((lastLevel - individualLevels) / 3));
    return groupOverview(entries, "levels", ({ key }) => {
      const level = levels.get(key) ?? 1;
      const start =
        level <= individualLevels
          ? level
          : individualLevels +
            Math.floor((level - individualLevels - 1) / span) * span +
            1;
      const end =
        start <= individualLevels
          ? start
          : Math.min(start + span - 1, lastLevel);
      return {
        id: `level:${start}`,
        label: end > start ? `Уровни ${start}–${end}` : `Уровень ${start}`,
      };
    });
  }

  return {
    mode: "entries",
    nodes: entries.map((entry) => entryNode(entry, view)),
    edges: entries.flatMap(({ key, dependsOn }) =>
      dependsOn.map((target) => ({ source: key, target, count: 1 })),
    ),
  };
}

function batchLevels(tree: ViewerTree): Map<string, number> {
  const remaining = new Map(
    Object.values(tree.entries).map(({ key, dependsOn }) => [
      key,
      dependsOn.length,
    ]),
  );
  const ready = [...remaining]
    .filter(([, count]) => count === 0)
    .map(([key]) => key);
  const levels = new Map(ready.map((key) => [key, 1]));
  for (const key of ready) {
    for (const importer of tree.entries[key].usedBy) {
      levels.set(
        importer,
        Math.max(levels.get(importer) ?? 1, levels.get(key)! + 1),
      );
      const count = remaining.get(importer)! - 1;
      remaining.set(importer, count);
      if (count === 0) ready.push(importer);
    }
  }
  return levels;
}

function groupOverview(
  entries: ViewerEntry[],
  mode: "directories" | "levels",
  describe: (entry: ViewerEntry) => Pick<MapNode, "id" | "label">,
): DependencyMap {
  const groups = new Map<
    string,
    { id: string; label: string; members: string[]; oversized: boolean }
  >();
  const membership = new Map<string, string>();
  for (const entry of entries) {
    const { id, label } = describe(entry);
    const group = groups.get(id) ?? {
      id,
      label,
      members: [],
      oversized: false,
    };
    group.members.push(entry.key);
    if (entry.oversized) group.oversized = true;
    groups.set(id, group);
    membership.set(entry.key, id);
  }

  const edges = new Map<string, MapEdge>();
  for (const entry of entries) {
    const source = membership.get(entry.key)!;
    for (const dependency of entry.dependsOn) {
      const target = membership.get(dependency)!;
      if (source === target) continue;
      const id = JSON.stringify([source, target]);
      const edge = edges.get(id) ?? { source, target, count: 0 };
      edge.count++;
      edges.set(id, edge);
    }
  }
  return {
    mode,
    nodes: [...groups.values()].map((group) => ({
      ...group,
      detail: `${mode === "directories" ? "Файлов" : "Партий"} ${number.format(group.members.length)}`,
    })),
    edges: [...edges.values()],
  };
}

export function buildNeighborhood(
  tree: ViewerTree,
  view: View,
  center: ViewerEntry,
): DependencyMap {
  const nodes = new Map([[center.key, entryNode(center, view)]]);
  const edges: MapEdge[] = [];
  for (const direction of ["incoming", "outgoing"] as const) {
    const incoming = direction === "incoming";
    const members = incoming ? center.usedBy : center.dependsOn;
    const neighbors = members.filter((key) => key !== center.key);
    const addEdge = (id: string, count: number) =>
      edges.push({
        source: incoming ? id : center.key,
        target: incoming ? center.key : id,
        count,
      });

    if (neighbors.length > neighborhoodLimit) {
      const id = `neighbors:${direction}`;
      nodes.set(id, {
        id,
        label: incoming ? "Зависящие узлы" : "Зависимости",
        detail: `${view === "files" ? "Файлов" : "Партий"} ${number.format(neighbors.length)}`,
        members: neighbors,
        oversized: neighbors.some((key) => tree.entries[key].oversized),
      });
      addEdge(id, neighbors.length);
    } else {
      for (const key of neighbors) {
        nodes.set(key, entryNode(tree.entries[key], view));
        addEdge(key, 1);
      }
    }
  }
  if (center.dependsOn.includes(center.key))
    edges.push({ source: center.key, target: center.key, count: 1 });
  return { mode: "neighborhood", nodes: [...nodes.values()], edges };
}

export function layoutDependencyMap({ nodes, edges, mode }: DependencyMap) {
  const dense = mode === "entries" && nodes.length > overviewThreshold;
  const vertical =
    mode === "directories" ||
    (mode === "entries" && nodes.length > 6 && !dense);
  if (!nodes.length)
    return { vertical, width: 0, height: 0, nodes: [], edges: [] };
  const graph = new dagre.graphlib.Graph().setGraph({
    rankdir: vertical ? "TB" : "LR",
    ranksep: dense ? 28 : 38,
    nodesep: dense ? 9 : 16,
    edgesep: dense ? 6 : 9,
    marginx: 18,
    marginy: 18,
    acyclicer: "greedy",
  });
  for (const { id } of nodes) {
    graph.setNode(id, { width: dense ? 142 : 150, height: dense ? 36 : 49 });
  }
  for (const { source, target } of edges) graph.setEdge(source, target, {});
  dagre.layout(graph);

  return {
    vertical,
    width: graph.graph().width || 0,
    height: graph.graph().height || 0,
    nodes: nodes.map((node) => {
      const { x, y, width, height } = graph.node(node.id);
      return { ...node, x: x - width / 2, y: y - height / 2, width, height };
    }),
    edges: edges.map((edge) => ({
      ...edge,
      points: graph.edge(edge.source, edge.target).points,
    })),
  };
}

export function findEntries(tree: ViewerTree, query: string): ViewerEntry[] {
  const term = query.trim().toLowerCase();
  return Object.values(tree.entries).filter(
    ({ key, files }) =>
      key.toLowerCase().includes(term) ||
      files?.some((file) => file.toLowerCase().includes(term)),
  );
}
