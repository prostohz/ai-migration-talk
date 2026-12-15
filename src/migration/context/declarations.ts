import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import type { Sources } from "../orchestrator.js";
import {
  compilerOptions,
  declarationPath,
  tsPath,
} from "../validation/types.js";

// На первом проходе используем готовые декларации зависимостей. Для ещё
// не спроектированных участников цикла выводим подсказки из JS.
export function declarations(
  root: string,
  entries: Iterable<string>,
  contracts: ReadonlyMap<string, string> = new Map(),
  own: ReadonlySet<string> = new Set(),
  hints?: string[],
) {
  const { options } = ts.convertCompilerOptionsFromJson(
    compilerOptions(undefined, true),
    root,
  );
  // Ошибки выпуска деклараций проверяем у запрошенных модулей отдельно.
  options.noEmitOnError = false;
  const host = ts.createCompilerHost(options);
  const overlay = new Map<string, string>();
  for (const [file, text] of contracts) {
    // При перепроектировании оставляем на месте исходные декларации партии.
    if (hints && own.has(file)) continue;
    overlay.set(join(root, declarationPath(file)), text);
  }
  host.fileExists = (path) => overlay.has(path) || ts.sys.fileExists(path);
  host.readFile = (path) => overlay.get(path) ?? ts.sys.readFile(path);

  const needed = new Set<string>();
  function add(path: string) {
    const file = relative(root, path);
    if (
      file.split(sep).some((part) => part === ".." || part === "node_modules")
    )
      return;
    if (own.has(file)) return;
    needed.add(contracts.has(file) ? join(root, declarationPath(file)) : path);
  }
  function references(path: string, text: string) {
    const refs = ts.preProcessFile(text, true, true);
    const mode = ts.getImpliedNodeFormatForFile(path, undefined, host, options);
    for (const ref of refs.importedFiles) {
      const module = ts.resolveModuleName(
        ref.fileName,
        path,
        options,
        host,
        undefined,
        undefined,
        mode,
      ).resolvedModule;
      if (module) add(module.resolvedFileName);
      // Проверка цикла вернёт ошибку импорта автору черновика.
      else if (hints && overlay.has(path)) continue;
      else if (ts.isExternalModuleNameRelative(ref.fileName))
        throw new Error(
          `В декларации ${relative(root, path)} не найдена зависимость ${ref.fileName}`,
        );
    }
    for (const ref of refs.referencedFiles)
      add(resolve(dirname(path), ref.fileName));
  }
  for (const file of entries) add(resolve(root, file));

  const result = new Map<string, string>();
  if (!needed.size) return result;
  let program: ts.Program | undefined;
  // В очередь попадают только ссылки из выпускаемой декларации.
  // Импорты, нужные лишь телу функции, здесь уже отсутствуют.
  for (const path of needed) {
    const file = relative(root, path);
    if (file.endsWith(".json")) {
      result.set(file, readFileSync(path, "utf8"));
      continue;
    }
    const fixed = overlay.get(path);
    if (fixed !== undefined) {
      result.set(file, fixed);
      references(path, fixed);
      continue;
    }
    program ??= ts.createProgram([...needed], options, host);
    const source = program.getSourceFile(path);
    if (!source) throw new Error(`Не найден исходник контракта ${file}`);
    let text: string | undefined;
    if (source.isDeclarationFile) text = source.text;
    else {
      const emit = program.emit(
        source,
        (_, output) => {
          text = output;
        },
        undefined,
        true,
      );
      if (
        text === undefined ||
        emit.emitSkipped ||
        emit.diagnostics.some((d) => d.category === ts.DiagnosticCategory.Error)
      ) {
        if (hints && /\.[cm]?js$/.test(file)) {
          const checker = program.getTypeChecker();
          const symbol = checker.getSymbolAtLocation(source);
          const names = symbol
            ? checker.getExportsOfModule(symbol).map((s) => s.name)
            : [];
          hints.push(
            `${file} — ${names.join(", ") || "экспорты не определены"}`,
          );
          continue;
        }
        throw new Error(
          `Не удалось получить декларацию ${file}.\n${ts.formatDiagnostics(emit.diagnostics, host)}`,
        );
      }
    }
    const name = source.isDeclarationFile ? file : declarationPath(file);
    result.set(name, text);
    references(join(root, name), text);
  }
  return result;
}

// Проверяем на стороне производителя даже в кейсах без публикации .d.ts.
export function contractCheck(exported: ReadonlySet<string>) {
  return (runtime: string, files: Sources) => {
    const entries = [...exported].filter((file) => files.has(file)).map(tsPath);
    if (entries.length) declarations(runtime, entries);
  };
}
