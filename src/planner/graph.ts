import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import ts from "typescript";

const extensions = [
  ".js",
  ".jsx",
  ".cjs",
  ".mjs",
  ".ts",
  ".tsx",
  ".cts",
  ".mts",
];
const declarations = /\.d\.(ts|cts|mts)$/i;
const defaultExcludes = [
  "**/node_modules",
  "**/.git",
  "**/bower_components",
  "**/jspm_packages",
];

export interface GraphOptions {
  rootDir: string;
  include?: readonly string[];
  exclude?: readonly string[];
  configPath?: string;
}

export interface SourceFile {
  path: string;
  lines: number;
}

export interface ImportEdge {
  importer: string;
  dependency: string;
}

export interface ImportIssue {
  importer: string;
  line: number;
  specifier: string;
  reason: "computed" | "unresolved" | "outside-scope";
  resolvedPath?: string;
}

export interface CodeGraph {
  files: SourceFile[];
  edges: ImportEdge[];
  issues: ImportIssue[];
}

export function buildCodeGraph(options: GraphOptions): CodeGraph {
  const root = resolve(options.rootDir);
  if (!ts.sys.directoryExists(root)) {
    throw new Error(`Source directory does not exist: ${root}`);
  }

  const compilerOptions = readCompilerOptions(root, options.configPath);
  const selected = selectSourceFiles(root, options, compilerOptions.outDir);
  const graph: CodeGraph = { files: [], edges: [], issues: [] };
  const sourceHost: ts.ModuleResolutionHost = {
    ...ts.sys,
    fileExists: (path) => !declarations.test(path) && ts.sys.fileExists(path),
  };
  const sourceCache = ts.createModuleResolutionCache(
    root,
    canonicalPath,
    compilerOptions,
  );
  const fallbackCache = ts.createModuleResolutionCache(
    root,
    canonicalPath,
    compilerOptions,
  );

  for (const path of selected.values()) {
    const absolutePath = resolve(root, path);
    const text = readFileSync(absolutePath, "utf8");
    graph.files.push({ path, lines: countLines(text) });
    const sourceFile = ts.createSourceFile(
      absolutePath,
      text,
      {
        languageVersion: ts.ScriptTarget.Latest,
        impliedNodeFormat: ts.getImpliedNodeFormatForFile(
          absolutePath,
          sourceCache,
          sourceHost,
          compilerOptions,
        ),
      },
      true,
    );
    const dependencies = new Set<string>();

    function recordArgument(argument: ts.Node): void {
      const line =
        sourceFile.getLineAndCharacterOfPosition(argument.getStart(sourceFile))
          .line + 1;
      if (!ts.isStringLiteralLike(argument)) {
        graph.issues.push({
          importer: path,
          line,
          specifier: argument.getText(sourceFile),
          reason: "computed",
        });
        return;
      }
      const specifier = argument.text;
      if (isBuiltin(specifier)) return;

      const mode = ts.getModeForUsageLocation(
        sourceFile,
        argument,
        compilerOptions,
      );
      const result =
        ts.resolveModuleName(
          specifier,
          absolutePath,
          compilerOptions,
          sourceHost,
          sourceCache,
          undefined,
          mode,
        ).resolvedModule ??
        ts.resolveModuleName(
          specifier,
          absolutePath,
          compilerOptions,
          ts.sys,
          fallbackCache,
          undefined,
          mode,
        ).resolvedModule;
      if (!result) {
        graph.issues.push({
          importer: path,
          line,
          specifier,
          reason: "unresolved",
        });
        return;
      }

      const dependency = selected.get(fileKey(result.resolvedFileName));
      if (dependency !== undefined) {
        dependencies.add(dependency);
        return;
      }
      const resolvedPath = portableRelative(root, result.resolvedFileName);
      if (resolvedPath.split("/").includes("node_modules")) return;
      if (
        !result.isExternalLibraryImport ||
        isInside(root, result.resolvedFileName)
      ) {
        graph.issues.push({
          importer: path,
          line,
          specifier,
          reason: "outside-scope",
          resolvedPath,
        });
      }
    }

    function visit(node: ts.Node): void {
      const argument = moduleArgument(node);
      if (argument) recordArgument(argument);
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
    for (const dependency of [...dependencies].sort()) {
      graph.edges.push({ importer: path, dependency });
    }
  }
  return graph;
}

function selectSourceFiles(
  root: string,
  options: GraphOptions,
  outDir: string | undefined,
): Map<string, string> {
  const selected = new Map<string, string>();
  if (options.include?.length === 0) return selected;

  const exclude = [...defaultExcludes, ...(options.exclude ?? [])];
  if (outDir && relative(root, outDir) && isInside(root, outDir)) {
    exclude.push(portableRelative(root, outDir));
  }
  const paths = ts.sys
    .readDirectory(root, extensions, exclude, options.include ?? ["**/*"])
    .filter((path) => !declarations.test(path))
    .map((path) => portableRelative(root, path))
    .sort();
  for (const path of paths) {
    const key = fileKey(resolve(root, path));
    if (!selected.has(key)) selected.set(key, path);
  }
  return selected;
}

function readCompilerOptions(
  root: string,
  configPath: string | undefined,
): ts.CompilerOptions {
  const configFile =
    configPath === undefined
      ? ["tsconfig.json", "jsconfig.json"]
          .map((path) => resolve(root, path))
          .find(ts.sys.fileExists)
      : resolve(root, configPath);
  if (!configFile) {
    return { allowJs: true, module: ts.ModuleKind.NodeNext };
  }
  const loaded = ts.getParsedCommandLineOfConfigFile(
    configFile,
    { allowJs: true },
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: throwDiagnostic,
    },
  );
  const error = loaded?.errors.find(
    (diagnostic) =>
      diagnostic.category === ts.DiagnosticCategory.Error &&
      // Файлы для графа выбираются через include/exclude библиотеки.
      diagnostic.code !== 18002 &&
      diagnostic.code !== 18003,
  );
  if (error) throwDiagnostic(error);
  return { ...loaded?.options, traceResolution: false };
}

function throwDiagnostic(diagnostic: ts.Diagnostic): never {
  throw new Error(
    ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
  );
}

function moduleArgument(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier;
  }
  if (ts.isExternalModuleReference(node)) {
    return node.expression;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return node.argument.literal;
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (
      callee.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(callee) && callee.text === "require")
    ) {
      return node.arguments[0];
    }
  }
  return undefined;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const breaks = text.match(/\r\n|[\r\n\u2028\u2029]/g)?.length ?? 0;
  return breaks + (/[\r\n\u2028\u2029]$/.test(text) ? 0 : 1);
}

function canonicalPath(path: string): string {
  return ts.sys.useCaseSensitiveFileNames ? path : path.toLowerCase();
}

function fileKey(path: string): string {
  const absolute = resolve(path);
  return canonicalPath(ts.sys.realpath?.(absolute) ?? absolute);
}

function portableRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return (
    !isAbsolute(fromRoot) &&
    fromRoot !== ".." &&
    !fromRoot.startsWith(`..${sep}`)
  );
}
