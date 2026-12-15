import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { declarationPath, tsPath } from "../validation/types.js";
import { explicitExports } from "./validation.js";

function privateSymbols(file: string, text: string) {
  const result = new Map<string, ts.TypeNode>();
  if (!text.includes("unique")) return result;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const) ||
      statement.modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.ExportKeyword,
      ) ||
      (!source.isDeclarationFile &&
        !statement.modifiers?.some(
          (m) => m.kind === ts.SyntaxKind.DeclareKeyword,
        ))
    )
      continue;
    for (const { name, type, initializer } of statement.declarationList
      .declarations)
      if (
        ts.isIdentifier(name) &&
        !initializer &&
        type &&
        ts.isTypeOperatorNode(type) &&
        type.operator === ts.SyntaxKind.UniqueKeyword &&
        type.type.kind === ts.SyntaxKind.SymbolKeyword
      )
        result.set(name.text, type);
  }
  return result;
}

// Для компилятора .expected.d.ts и .ts — разные модули. Только при
// сравнении их одноимённые локальные declare const получают общий маркер.
export function linkPrivateSymbols(
  virtual: Map<string, string>,
  file: string,
  expected: string,
  actual: string,
) {
  const left = privateSymbols(declarationPath(file), expected);
  if (!left.size) return expected;
  const right = privateSymbols(tsPath(file), actual);
  const shared = [...left.keys()].filter((name) => right.has(name));
  if (!shared.length) return expected;
  const markers = file + ".markers.d.ts";
  virtual.set(
    markers,
    shared.map((name) => `export const ${name}: unique symbol;`).join("\n"),
  );
  const path = JSON.stringify(
    "./" + relative(dirname(file), markers).replace(/\.d\.ts$/, ".js"),
  );
  function link(text: string, nodes: Map<string, ts.TypeNode>) {
    const edits = shared.map((name) => ({ name, node: nodes.get(name)! }));
    for (const { name, node } of edits.sort((a, b) => b.node.pos - a.node.pos))
      text =
        text.slice(0, node.getStart()) +
        `typeof import(${path}).${name}` +
        text.slice(node.end);
    return text;
  }
  virtual.set(tsPath(file), link(actual, right));
  return link(expected, left);
}

function declarationApi(file: string, text: string) {
  const source = ts.createSourceFile(
    declarationPath(file),
    explicitExports(file, text),
    ts.ScriptTarget.Latest,
    true,
  );
  const printer = ts.createPrinter({ removeComments: true });
  return source.statements
    .map((s) => {
      // Для верхнеуровневых объявлений в .d.ts модификатор declare избыточен.
      const modifiers = ts.canHaveModifiers(s) && ts.getModifiers(s);
      const node =
        modifiers &&
        modifiers.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)
          ? ts.factory.replaceModifiers(
              s,
              modifiers.filter((m) => m.kind !== ts.SyntaxKind.DeclareKeyword),
            )
          : s;
      return printer.printNode(ts.EmitHint.Unspecified, node, source);
    })
    .join("\n");
}

// В двух модулях даже одинаковые unique symbol и зависящие от них
// сигнатуры могут оказаться несовместимы. Сравниваем весь выпущенный
// интерфейс модуля, включая определения типов, на которые он ссылается.
export function sameDeclaration(
  program: ts.Program,
  file: string,
  expected: string,
) {
  const source = program.getSourceFile(tsPath(file));
  if (!source) return false;
  let output: string | undefined;
  const result = program.emit(
    source,
    (_, text) => {
      output = text;
    },
    undefined,
    true,
  );
  return (
    !result.emitSkipped &&
    !result.diagnostics.length &&
    output !== undefined &&
    declarationApi(file, output) === declarationApi(file, expected)
  );
}

function typeExports(program: ts.Program, path: string) {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(path);
  const symbol = source && checker.getSymbolAtLocation(source);
  const types = new Map<string, ts.Symbol>();
  if (!symbol) return types;
  for (const entry of checker.getExportsOfModule(symbol)) {
    const target =
      entry.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(entry)
        : entry;
    if (target.flags & ts.SymbolFlags.Type) types.set(entry.name, target);
  }
  return types;
}

// В диагностике typeof import(...) TypeScript обычно показывает только
// первое несовпадение. Для такого модуля перечисляем все проблемные значения.
export function incompatibleValues(
  program: ts.Program,
  expected: string,
  actual: string,
) {
  const checker = program.getTypeChecker();
  function values(path: string) {
    const file = program.getSourceFile(path);
    const symbol = file && checker.getSymbolAtLocation(file);
    return symbol && checker.getTypeOfSymbolAtLocation(symbol, file);
  }
  const contract = values(declarationPath(expected));
  const implementation = values(tsPath(actual));
  const problems: string[] = [];
  for (const entry of contract?.getProperties() ?? []) {
    const found = implementation?.getProperty(entry.name);
    if (!found) problems.push(`отсутствует экспорт ${entry.name}`);
    else {
      const required = checker.getTypeOfSymbol(entry);
      const provided = checker.getTypeOfSymbol(found);
      if (!checker.isTypeAssignableTo(provided, required))
        problems.push(
          `экспорт ${entry.name} — ожидается ${checker.typeToString(required)}, получен ${checker.typeToString(provided)}`,
        );
    }
  }
  return problems;
}

function parameters(symbol: ts.Symbol) {
  for (const node of symbol.declarations ?? []) {
    if (
      (ts.isTypeAliasDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isClassLike(node)) &&
      node.typeParameters?.length
    )
      return node.typeParameters;
  }
}

interface Probe {
  file: string;
  label: string;
  end: number;
}

// У двух независимых объявлений Box<T> разные символы T. Дадим им
// один и тот же аргумент в области видимости ограничений контракта.
function genericProbe(
  source: ts.SourceFile,
  expected: string,
  actual: string,
  name: string,
  params: readonly ts.TypeParameterDeclaration[],
  index: number,
) {
  const prefix = "__Migration" + index;
  const ref = (path: string) =>
    JSON.stringify(
      "./" + relative(dirname(source.fileName), path).replaceAll("\\", "/"),
    );
  const exported = JSON.stringify(name);
  const lines = [
    `import type { ${exported} as ${prefix}Expected } from ${ref(expected)};`,
    `import type { ${exported} as ${prefix}Actual } from ${ref(actual)};`,
    `type ${prefix}Check<A, B extends A> = B;`,
  ];
  // Проверяем и явные аргументы, и все допустимые пропуски значений по умолчанию.
  for (let count = params.length; ; count--) {
    const supplied = params.slice(0, count);
    const scope = supplied.map(
      (p) =>
        p.name.text +
        (p.constraint ? " extends " + p.constraint.getText() : ""),
    );
    const args = count
      ? "<" + supplied.map((p) => p.name.text).join(", ") + ">"
      : "";
    const left = prefix + "Expected" + args;
    const right = prefix + "Actual" + args;
    lines.push(
      `type ${prefix}Test${count}${count ? "<" + scope.join(", ") + ">" : ""} = [${prefix}Check<${left}, ${right}>, ${prefix}Check<${right}, ${left}>];`,
    );
    if (!count || !params[count - 1].default) break;
  }
  return "\n" + lines.join("\n") + "\n";
}

export function typeExportErrors(
  program: ts.Program,
  host: ts.CompilerHost,
  virtual: Map<string, string>,
  modules: readonly { file: string; expectedFile: string }[],
) {
  const root = host.getCurrentDirectory();
  const checker = program.getTypeChecker();
  const errors = new Map<string, Set<string>>();
  function report(file: string, message: string) {
    const issues = errors.get(file) ?? new Set<string>();
    issues.add(message);
    errors.set(file, issues);
  }
  const probes = new Map<ts.SourceFile, Probe[]>();
  for (const { file, expectedFile } of modules) {
    const expected = typeExports(
      program,
      join(root, declarationPath(expectedFile)),
    );
    const actual = typeExports(program, join(root, tsPath(file)));
    for (const [name, symbol] of expected) {
      const found = actual.get(name);
      if (!found) {
        report(file, `${file}: отсутствует экспорт типа ${name}.`);
        continue;
      }
      if (symbol === found) continue;
      const label = `${file}: несовместим экспорт типа ${name}.`;
      const params = parameters(symbol);
      if (!params && !parameters(found)) {
        const a = checker.getDeclaredTypeOfSymbol(symbol);
        const b = checker.getDeclaredTypeOfSymbol(found);
        if (
          !checker.isTypeAssignableTo(a, b) ||
          !checker.isTypeAssignableTo(b, a)
        )
          report(file, label);
        continue;
      }
      const source =
        params?.[0].getSourceFile() ??
        program.getSourceFile(join(root, declarationPath(expectedFile)))!;
      const list = probes.get(source) ?? [];
      const code = genericProbe(
        source,
        join(root, expectedFile),
        join(root, file),
        name,
        params ?? [],
        list.length,
      );
      const text = (virtual.get(source.fileName) ?? source.text) + code;
      virtual.set(source.fileName, text);
      list.push({ file, label, end: text.length });
      probes.set(source, list);
    }
  }

  if (!probes.size) return errors;
  // Дополнительные проверки существуют только в памяти компилятора.
  const checks = ts.createProgram(
    [...probes.keys()].map((s) => s.fileName),
    { ...program.getCompilerOptions(), skipLibCheck: false },
    host,
  );
  for (const [source, list] of probes) {
    const file = checks.getSourceFile(source.fileName)!;
    for (const d of [
      ...checks.getSyntacticDiagnostics(file),
      ...checks.getSemanticDiagnostics(file),
    ]) {
      const pos = d.start ?? 0;
      if (pos < source.text.length) continue;
      const probe = list.find(({ end }) => pos < end) ?? list[list.length - 1];
      report(
        probe.file,
        `${probe.label} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`,
      );
    }
  }
  return errors;
}
