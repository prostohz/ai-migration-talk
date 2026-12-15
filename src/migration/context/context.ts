import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CodeGraph, MigrationBatch } from "../../planner/index.js";
import type { Agreement } from "../contracts/validation.js";
import { declarations } from "./declarations.js";
import { declarationPath } from "../validation/types.js";
import { indexExamples } from "./examples.js";

export function agentContext(
  root: string,
  graph: CodeGraph,
  evidence?: string,
) {
  const { examples, publicTypes, testEvidence, chains } = indexExamples(
    root,
    graph,
  );
  const contextFor = (
    batch: MigrationBatch,
    contracts?: Pick<Agreement, "declarations"> | Agreement,
  ) => {
    // Только после общей проверки у партии есть зафиксированный contract.json.
    const agreement =
      contracts && "requirements" in contracts ? contracts : undefined;
    const own = new Set(batch.files);
    const entries = new Set<string>();
    for (const { importer, dependency } of graph.edges)
      if (own.has(importer)) entries.add(dependency);
    for (const issue of graph.issues)
      if (own.has(issue.importer) && issue.resolvedPath)
        entries.add(issue.resolvedPath);
    for (const file of own) {
      const declaration = declarationPath(file);
      if (agreement || existsSync(join(root, declaration)))
        entries.add(declaration);
    }
    const hints: string[] = [];
    const context = declarations(
      root,
      entries,
      contracts?.declarations,
      own,
      agreement ? undefined : hints,
    );
    if (hints.length) context.set("exports.txt", hints.join("\n"));
    if (agreement) {
      const declarations = batch.files.map((file) => ({
        file,
        text: agreement.declarations.get(file),
      }));
      const requirements = agreement.requirements.filter(
        (r) => own.has(r.dependency) || own.has(r.importer),
      );
      context.set(
        "contract.json",
        JSON.stringify({ declarations, requirements }, null, 2),
      );
      for (const file of own) {
        const name = declarationPath(file);
        context.delete(name);
        if (existsSync(join(root, name)))
          context.set(name, readFileSync(join(root, name), "utf8"));
      }
    }
    const usages = new Set<string>();
    for (const file of own) {
      context.set(file, readFileSync(join(root, file), "utf8"));
      for (const example of examples.get(file) ?? []) usages.add(example);
    }
    if (usages.size) context.set("usage.txt", [...usages].join("\n"));
    const relevant = chains.filter(
      (c) => own.has(c.importer) || own.has(c.dependency),
    );
    if (relevant.length)
      context.set("chains.json", JSON.stringify(relevant, null, 2));
    if (publicTypes) context.set("package-types.txt", publicTypes);
    if (evidence) context.set("compatibility.txt", evidence);
    for (const file of [...context.keys()]) {
      let dir = dirname(file);
      while (true) {
        const manifest = join(dir, "package.json");
        if (!context.has(manifest) && existsSync(join(root, manifest)))
          context.set(manifest, readFileSync(join(root, manifest), "utf8"));
        if (dir === ".") break;
        dir = dirname(dir);
      }
    }
    for (const [path, text] of testEvidence(own)) context.set(path, text);
    return context;
  };
  return Object.assign(contextFor, { chains });
}

export function writeContext(
  work: string,
  context: ReadonlyMap<string, string>,
) {
  for (const [file, text] of context) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), text);
  }
}
