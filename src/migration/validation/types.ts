import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";
import type { Sources } from "../orchestrator.js";

const require = createRequire(import.meta.url);
export const tsc = require.resolve("typescript/bin/tsc");

export function declarationPath(path: string) {
  return path.replace(/\.([cm]?)[jt]s$/, ".d.$1ts");
}

export function tsPath(file: string) {
  if (!/\.[cm]?js$/.test(file))
    throw new Error(`Ожидается исходный файл .js, .mjs или .cjs: ${file}`);
  return file.replace(/\.([cm]?)js$/, ".$1ts");
}

export function compilerOptions(outDir?: string, declarations = false) {
  return {
    strict: true,
    noEmitOnError: true,
    target: "ES2022",
    module: "NodeNext",
    moduleDetection: "force",
    allowJs: true,
    checkJs: false,
    resolveJsonModule: true,
    skipLibCheck: true,
    types: ["node"],
    typeRoots: [
      "./node_modules/@types",
      dirname(dirname(require.resolve("@types/node/package.json"))),
    ],
    rootDir: ".",
    declaration: declarations,
    emitDeclarationOnly: declarations && !outDir,
    outDir: outDir ?? (declarations ? ".migration-types" : undefined),
    noEmit: !outDir && !declarations,
  };
}

export function writeConfig(
  root: string,
  files: Iterable<string>,
  outDir?: string,
  declarations = false,
) {
  const config = {
    compilerOptions: compilerOptions(outDir, declarations),
    files: [...files].map(tsPath),
  };
  writeFileSync(
    join(root, "tsconfig.migration.json"),
    JSON.stringify(config, null, 2),
  );
}

export function typeMetrics(files: Sources) {
  const metrics = {
    explicitAny: 0,
    assertions: 0,
    throughUnknown: 0,
    nonNull: 0,
  };
  for (const [file, text] of files) {
    const path = tsPath(file);
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const { line } = source.getLineAndCharacterOfPosition(
          node.getStart(source),
        );
        throw new Error(
          `${path}:${line + 1}: явный any. Укажите точный тип или сузьте unknown.`,
        );
      }
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        metrics.assertions++;
        let inner = node.expression;
        while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
        if (
          (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
          inner.type.kind === ts.SyntaxKind.UnknownKeyword
        )
          metrics.throughUnknown++;
      }
      if (ts.isNonNullExpression(node)) metrics.nonNull++;
      ts.forEachChild(node, visit);
    }
    visit(source);
    // The parser knows where template literals and regular expressions end.
    const suppressed = /@ts-(?:ignore|nocheck|expect-error)\b/i;
    if (!suppressed.test(text)) continue;
    const pending: ts.Node[] = [source];
    while (pending.length) {
      const node = pending.pop()!;
      if (node.kind > ts.SyntaxKind.LastToken) {
        for (const child of node.getChildren(source)) pending.push(child);
      } else if (suppressed.test(text.slice(node.pos, node.getStart(source)))) {
        throw new Error(`${path}: уберите подавление диагностики TypeScript.`);
      }
    }
  }
  return metrics;
}
