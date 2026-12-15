import { join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { indexTestEvidence } from "./test-evidence.js";
import { callbackChains } from "../contracts/chains.js";
import type { Requirement } from "../contracts/validation.js";
import type { CodeGraph } from "../../planner/index.js";

function callExample(
  node: ts.CallExpression | ts.NewExpression,
  source: ts.SourceFile,
) {
  const conditions: string[] = [];
  for (let child: ts.Node = node; child.parent; child = child.parent) {
    const parent = child.parent;
    if (ts.isFunctionLike(parent)) break;
    if (ts.isIfStatement(parent) && child !== parent.expression) {
      const test = parent.expression.getText(source);
      conditions.unshift(child === parent.thenStatement ? test : `!(${test})`);
    }
  }
  const line =
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  return `L${line}: ${conditions.map((test) => `if (${test}) `).join("")}${node.getText(source)}`;
}

// По декларации вызываемой функции находим и обращения через публичный
// реэкспорт, например вызовы методов пакета в тестах с require("../").
export function indexExamples(root: string, graph: CodeGraph) {
  const files = new Set(graph.files.map(({ path }) => join(root, path)));
  const tests = ts.sys
    .readDirectory(
      root,
      [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"],
      ["**/node_modules", "**/fixtures", "**/dist", "**/.git"],
      [
        "**/test/**/*",
        "**/tests/**/*",
        "**/__tests__/**/*",
        "**/*.test.*",
        "**/*.spec.*",
        "test.*",
      ],
    )
    .filter((path) => !files.has(path) && !/\.d\.[cm]?ts$/.test(path));
  const options: ts.CompilerOptions = {
    allowJs: true,
    module: ts.ModuleKind.NodeNext,
    jsx: ts.JsxEmit.Preserve,
    noLib: true,
    types: [],
  };
  // Тесты установленного пакета импортируют его по имени. Направляем их
  // к исходной точке входа, даже когда main указывает в dist/.
  const manifest = ts.readConfigFile(
    join(root, "package.json"),
    ts.sys.readFile,
  ).config;
  // Справочная копия не должна участвовать в разрешении импортов NodeNext.
  const types = manifest?.types ?? manifest?.typings;
  const path = typeof types === "string" ? resolve(root, types) : "";
  const publicTypes =
    path.startsWith(resolve(root) + sep) && /\.d\.[cm]?ts$/.test(path)
      ? ts.sys.readFile(path)
      : undefined;
  if (manifest?.name) {
    const entry = [manifest.module, manifest.main, "index.js"].find(
      (file) => typeof file === "string" && files.has(join(root, file)),
    );
    if (entry) options.paths = { [manifest.name]: [join(root, entry)] };
  }
  const host = ts.createCompilerHost(options);
  // Нужны места вызова исходного JS, даже когда пакет публикует свои типы.
  host.fileExists = (path) =>
    !path.includes("/node_modules/") &&
    !/\.d\.[cm]?ts$/.test(path) &&
    ts.sys.fileExists(path);
  const program = ts.createProgram([...tests, ...files], options, host);
  const checker = program.getTypeChecker();
  const examples = new Map<string, string[]>();
  const chains: Requirement[] = [];
  for (const path of files) {
    const source = program.getSourceFile(path)!;
    for (const chain of callbackChains(root, source, checker)) {
      if (files.has(join(root, chain.dependency))) chains.push(chain);
    }
    const snippets = new Map<string, Set<string>>();
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const target = checker
          .getResolvedSignature(node)
          ?.declaration?.getSourceFile().fileName;
        if (target && target !== path && files.has(target)) {
          const dep = relative(root, target);
          const calls = snippets.get(dep) ?? new Set<string>();
          // Редкая перегрузка часто встречается лишь в последнем вызове.
          // Сохраняем все найденные места в файле, доступном для поиска.
          calls.add(callExample(node, source));
          snippets.set(dep, calls);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    for (const [dep, calls] of snippets) {
      const list = examples.get(dep) ?? [];
      list.push(`${dep} ← ${relative(root, path)}\n${[...calls].join("\n")}\n`);
      examples.set(dep, list);
    }
  }
  return {
    examples,
    chains,
    publicTypes,
    testEvidence: indexTestEvidence(root, program, tests, files),
  };
}
