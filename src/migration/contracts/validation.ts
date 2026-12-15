import ts from "typescript";
import { z } from "zod";
import type { ImportEdge, MigrationBatch } from "../../planner/index.js";
import { declarationPath, tsPath, typeMetrics } from "../validation/types.js";

export const designSchema = z.strictObject({
  declarations: z.array(
    z.strictObject({ file: z.string(), text: z.string().trim().min(1) }),
  ),
  requirements: z.array(
    z.strictObject({
      importer: z.string(),
      dependency: z.string(),
      code: z.string().trim().min(1),
    }),
  ),
});
export type Design = z.infer<typeof designSchema>;
export type Requirement = Design["requirements"][number];

export interface Agreement {
  declarations: ReadonlyMap<string, string>;
  requirements: Requirement[];
}

// В .d.ts без списка экспортов TypeScript может неявно экспортировать
// локальные объявления. В .ts они остались бы внутренними.
export function explicitExports(
  file: string,
  text: string,
  source = ts.createSourceFile(
    declarationPath(file),
    text,
    ts.ScriptTarget.Latest,
  ),
) {
  if (
    !ts.isExternalModule(source) ||
    source.statements.some(
      (s) => ts.isExportAssignment(s) || ts.isExportDeclaration(s),
    )
  )
    return text;
  const hasLocals = source.statements.some(
    (s) =>
      (ts.isDeclarationStatement(s) || ts.isVariableStatement(s)) &&
      !ts.isImportDeclaration(s) &&
      !ts.isImportEqualsDeclaration(s) &&
      !(
        ts.canHaveModifiers(s) &&
        ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      ),
  );
  return hasLocals ? text + "\nexport {};" : text;
}

export function validateDesign(
  batch: MigrationBatch,
  edges: ImportEdge[],
  design: Design,
) {
  const { declarations, requirements } = design;
  if (
    declarations.length !== batch.files.length ||
    !batch.files.every((file) => declarations.some((d) => d.file === file))
  )
    throw new Error("Нужна ровно одна декларация на каждый файл партии.");
  if (
    requirements.length !== edges.length ||
    !edges.every((e) =>
      requirements.some(
        (r) => r.importer === e.importer && r.dependency === e.dependency,
      ),
    )
  )
    throw new Error("Нужна одна проверка на каждое указанное ребро графа.");
  const normalized = declarations.map(({ file, text }) => {
    typeMetrics(new Map([[file, text]]));
    const source = ts.createSourceFile(
      declarationPath(file),
      text,
      ts.ScriptTarget.Latest,
    );
    if (!ts.isExternalModule(source))
      throw new Error(
        `${file}: ожидается модуль с экспортом. Для скрипта укажи export {}.`,
      );
    if (
      source.statements.some(
        (node) =>
          ts.isModuleDeclaration(node) &&
          (ts.isStringLiteral(node.name) ||
            node.flags & ts.NodeFlags.GlobalAugmentation),
      )
    )
      throw new Error(
        `${file}: нельзя изменять чужие модули или глобальные типы.`,
      );
    return { file, text: explicitExports(file, text, source) };
  });
  for (const { importer, dependency, code } of requirements) {
    const metrics = typeMetrics(new Map([[importer, code]]));
    const source = ts.createSourceFile(
      tsPath(importer),
      code,
      ts.ScriptTarget.Latest,
      true,
    );
    let usesDependency = false;
    function visit(node: ts.Node) {
      if (
        ts.isIdentifier(node) &&
        node.text === "dependency" &&
        !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
        !(
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name === node
        )
      )
        usesDependency = true;
      if (ts.isModuleDeclaration(node))
        throw new Error("Нельзя менять типы из проверки потребителя.");
      ts.forEachChild(node, visit);
    }
    visit(source);
    if (
      metrics.assertions ||
      metrics.nonNull ||
      !usesDependency ||
      /\brequire\s*\(/.test(code)
    )
      throw new Error(
        `${importer} → ${dependency}: используй dependency без приведений типов, ! и require.`,
      );
  }
  return { declarations: normalized, requirements };
}

export function edgeKey({ importer, dependency }: ImportEdge) {
  return importer + " → " + dependency;
}

export function preserveRequirements(
  previous: Design,
  result: Design,
  repair: string[],
  extend: string[],
) {
  // Не поручаем агенту дословно воспроизводить уже проверенные примеры.
  const fixed = previous.requirements.filter(
    (r) => !repair.includes(edgeKey(r)),
  );
  const keys = new Set(fixed.map(edgeKey));
  const additions = new Map(
    result.requirements.map((r) => [edgeKey(r), r.code]),
  );
  return {
    ...result,
    requirements: [
      ...fixed.map((item) => {
        const key = edgeKey(item);
        const extra = additions.get(key);
        if (!extend.includes(key) || !extra || extra === item.code) return item;
        return { ...item, code: item.code + "\n" + extra };
      }),
      ...result.requirements.filter((r) => !keys.has(edgeKey(r))),
    ],
  };
}
