import { dirname, join, relative } from "node:path";
import ts from "typescript";
import type { Sources } from "../orchestrator.js";
import {
  compilerOptions,
  declarationPath,
  tsPath,
} from "../validation/types.js";
import {
  incompatibleValues,
  linkPrivateSymbols,
  sameDeclaration,
  typeExportErrors,
} from "./exports.js";
import {
  edgeKey,
  explicitExports,
  type Agreement,
  type Requirement,
} from "./validation.js";

function specifier(from: string, to: string) {
  return "./" + relative(dirname(from), to).replaceAll("\\", "/");
}

// Проверки исполняет только компилятор. Файлы соседствуют с потребителями,
// поэтому NodeNext сохраняет формат модуля и разрешение относительных путей.
function probes(requirements: Requirement[]) {
  return requirements.map((example, i) => {
    const { importer, dependency, code } = example;
    return {
      path: tsPath(importer).replace(/(\.[cm]?ts)$/, `.usage-${i}$1`),
      text: `declare const dependency: typeof import(${JSON.stringify(specifier(importer, dependency))});\n${code}\n`,
      example,
    };
  });
}

// Проверки могут импортировать типы из модуля, которого нет в графе
// JS-импортов потребителя. При замене исходной .d.ts покажем их автору.
export function typeProbes(files: string[], requirements: Requirement[]) {
  return probes(requirements).filter(({ path, text }) =>
    ts
      .preProcessFile(text, true, true)
      .importedFiles.some(
        ({ fileName }) =>
          fileName.startsWith(".") &&
          files.includes(join(dirname(path), fileName)),
      ),
  );
}

function checkProgram(
  root: string,
  virtual: Map<string, string>,
  roots: string[],
  implementation = false,
) {
  const { options } = ts.convertCompilerOptionsFromJson(
    compilerOptions(undefined, implementation),
    root,
  );
  options.skipLibCheck = implementation;
  // Ошибка в виртуальной проверке не должна мешать выпуску .d.ts в память.
  // Сама реализация уже прошла строгую сборку в runtime.
  if (implementation) options.noEmitOnError = false;
  options.allowJs = false;
  const host = ts.createCompilerHost(options);
  host.fileExists = (path) => virtual.has(path) || ts.sys.fileExists(path);
  host.readFile = (path) => virtual.get(path) ?? ts.sys.readFile(path);
  host.getCurrentDirectory = () => root;
  const program = ts.createProgram(roots, options, host);
  const errors = new Map<string, string>();
  const invalidExamples = new Set<string>();
  for (const path of roots) {
    const file = program.getSourceFile(path);
    if (!file) throw new Error(`Не найден файл контракта ${path}`);
    const syntax = program.getSyntacticDiagnostics(file);
    const diagnostics = [...syntax, ...program.getSemanticDiagnostics(file)];
    // Ошибка синтаксиса, неизвестное имя или отсутствующий импорт в самом
    // примере исправляются у потребителя, а не расширением чужого API.
    if (
      syntax.length ||
      diagnostics.some((d) => [2304, 2307, 2451, 2552, 7016].includes(d.code))
    )
      invalidExamples.add(path);
    if (diagnostics.length)
      errors.set(path, ts.formatDiagnostics(diagnostics, host));
  }
  return { errors, program, host, invalidExamples };
}

export function conflicts(
  root: string,
  agreement: Agreement,
  owners: Map<string, string>,
  inputs?: ReadonlyMap<string, string>,
  dispute?: (example: Requirement, deferred: boolean) => string | undefined,
  reviewed?: ReadonlyMap<string, string>,
) {
  const virtual = new Map<string, string>();
  // Импорты разрешаются по проверенным декларациям. Диагностику собираем
  // только для новых деклараций и примеров, включая импорты внутри цикла.
  if (inputs) {
    for (const [file, text] of inputs)
      virtual.set(
        join(root, declarationPath(file)),
        explicitExports(file, text),
      );
  }
  const routes = new Map<
    string,
    { batch: string; label: string; example?: Requirement }
  >();
  for (const [file, text] of agreement.declarations) {
    const path = join(root, declarationPath(file));
    virtual.set(path, explicitExports(file, text));
    routes.set(path, { batch: owners.get(file)!, label: file });
  }
  for (const probe of probes(agreement.requirements)) {
    const path = join(root, probe.path);
    virtual.set(path, probe.text);
    routes.set(path, {
      batch: owners.get(probe.example.dependency)!,
      label: edgeKey(probe.example),
      example: probe.example,
    });
  }
  const { errors, invalidExamples } = checkProgram(root, virtual, [
    ...routes.keys(),
  ]);
  const repair = new Map<string, string[]>();
  const feedback = new Map<string, string>();
  // Пример может выводить аргумент или callback из собственного контракта.
  // Если смена только этого контракта сломала вызов, исправлять его должен
  // потребитель. Пример и декларация зависимости при этом остаются прежними.
  if (reviewed && errors.size) {
    const byImporter = new Map<string, string[]>();
    for (const key of errors.keys()) {
      const { example } = routes.get(key)!;
      if (!example || invalidExamples.has(key)) continue;
      const { importer } = example;
      if (
        !agreement.declarations.has(importer) ||
        !reviewed.has(importer) ||
        reviewed.get(importer) === agreement.declarations.get(importer)
      )
        continue;
      byImporter.set(importer, [...(byImporter.get(importer) ?? []), key]);
    }
    for (const [file, keys] of byImporter) {
      const original = new Map(virtual);
      const previous = reviewed.get(file)!;
      original.set(
        join(root, declarationPath(file)),
        explicitExports(file, previous),
      );
      const prior = checkProgram(root, original, keys);
      const batch = owners.get(file)!;
      for (const key of keys) {
        if (prior.errors.has(key)) continue;
        const { label, example } = routes.get(key)!;
        feedback.set(
          batch,
          (feedback.get(batch) ?? "") +
            `${label} — проверка проходит с прежним контрактом потребителя ${file}. Сохрани проверку и исправь собственную декларацию.\n` +
            previous +
            "\n" +
            example!.code +
            "\n" +
            errors.get(key),
        );
        errors.delete(key);
      }
    }
  }
  // В конце прохода новая точка входа может перекрыть исходную .d.ts,
  // с которой уже согласованы другие модули. Изолируем замену и возвращаем
  // её автору только те ошибки, которые исчезли с исходной декларацией.
  if (!inputs && errors.size) {
    for (const file of agreement.declarations.keys()) {
      const path = join(root, declarationPath(file));
      if (!ts.sys.fileExists(path)) continue;
      const other = [...errors.keys()].filter((key) => key !== path);
      if (!other.length) continue;
      const original = new Map(virtual);
      original.delete(path);
      const prior = checkProgram(root, original, other);
      const batch = owners.get(file)!;
      for (const key of other) {
        if (prior.errors.has(key)) continue;
        const { label, example } = routes.get(key)!;
        feedback.set(
          batch,
          (feedback.get(batch) ?? "") +
            `После замены ${declarationPath(file)} нарушен согласованный контракт ${label}. С исходной декларацией проверка проходит.\n` +
            (example ? example.code + "\n" : "") +
            errors.get(key),
        );
        errors.delete(key);
      }
    }
  }
  for (const [path, message] of errors) {
    const { batch: owner, label, example } = routes.get(path)!;
    let batch = owner;
    // При восстановлении примера может ещё не быть типов второго импорта.
    // Проверим его у автора, когда будут доступны все его зависимости.
    const invalid = invalidExamples.has(path);
    const deferred = !!(
      example &&
      invalid &&
      inputs &&
      !agreement.declarations.has(example.importer)
    );
    const reason =
      example && (!invalid || deferred)
        ? dispute?.(example, deferred)
        : undefined;
    if (deferred && !reason) continue;
    if (example && (invalid || reason)) {
      batch = owners.get(example.importer)!;
      repair.set(batch, [...(repair.get(batch) ?? []), label]);
    }
    feedback.set(
      batch,
      (feedback.get(batch) ?? "") +
        label +
        "\n" +
        (deferred ? "" : message) +
        (reason ?? ""),
    );
  }
  return { feedback, repair };
}

// Помимо примеров использования проверяем, что реализация совместима
// со всей согласованной поверхностью экспорта.
export function checkImplementation(
  root: string,
  files: Sources,
  agreement: Agreement,
) {
  const virtual = new Map<string, string>();
  const roots: string[] = [];
  const modules = [];
  for (const [file, declaration] of agreement.declarations) {
    const text = explicitExports(file, declaration);
    if (!files.has(file)) {
      virtual.set(join(root, declarationPath(file)), text);
      continue;
    }
    const expectedFile = file.replace(/(\.[cm]?js)$/, ".expected$1");
    virtual.set(
      join(root, declarationPath(expectedFile)),
      linkPrivateSymbols(virtual, join(root, file), text, files.get(file)!),
    );
    const path = join(root, tsPath(file).replace(/(\.[cm]?ts)$/, ".check$1"));
    modules.push({ file, expectedFile, path, text });
    virtual.set(
      path,
      `type Check<T extends typeof import(${JSON.stringify(specifier(file, expectedFile))})> = T;
type Result = Check<typeof import(${JSON.stringify(specifier(file, file))})>;`,
    );
    roots.push(path);
  }
  for (const probe of probes(agreement.requirements)) {
    if (!files.has(probe.example.dependency)) continue;
    const path = join(root, probe.path);
    virtual.set(path, probe.text);
    roots.push(path);
  }
  const { errors, program, host } = checkProgram(root, virtual, roots, true);
  const typeErrors = typeExportErrors(program, host, virtual, modules);
  const issues: string[] = [];
  for (const { file, expectedFile, path, text } of modules) {
    if (!errors.has(path) && !typeErrors.has(file)) continue;
    if (sameDeclaration(program, join(root, file), text)) {
      // Проверки потребителей остаются обязательными даже при совпадении .d.ts.
      errors.delete(path);
      continue;
    }
    if (errors.has(path)) {
      const values = incompatibleValues(
        program,
        join(root, expectedFile),
        join(root, file),
      );
      if (values.length > 1)
        issues.push(...values.map((msg) => `${file}: ${msg}.`));
    }
    issues.push(...(typeErrors.get(file) ?? []));
  }
  issues.unshift(...errors.values());
  for (const file of files.keys())
    if (!agreement.declarations.has(file))
      issues.push(`${file}: нет согласованного контракта.`);
  if (issues.length)
    throw new Error(
      "Реализация нарушает согласованный контракт.\n" + issues.join("\n"),
    );
}
