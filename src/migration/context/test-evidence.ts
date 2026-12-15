import { relative } from "node:path";
import ts from "typescript";

interface Fragment {
  file: string;
  start: number;
  end: number;
  parent?: Fragment;
  setup: boolean;
  inputs: Set<Fragment>;
  consumers: Set<Fragment>;
}

interface TestFile {
  text: string;
  parts: Fragment[];
}

function importOnly(node: ts.Node) {
  if (ts.isImportDeclaration(node)) return Boolean(node.importClause);
  if (!ts.isVariableStatement(node)) return false;
  return node.declarationList.declarations.every(
    ({ initializer }) =>
      initializer &&
      ts.isCallExpression(initializer) &&
      ts.isIdentifier(initializer.expression) &&
      initializer.expression.text === "require",
  );
}

// Внутри сценария отделяем независимые инструкции. Тело callback самого
// проверяемого API оставляем как часть вызова, включая return и проверки.
function isRegistration(call: ts.Expression) {
  if (!ts.isCallExpression(call)) return false;
  let name = call.expression;
  while (ts.isCallExpression(name) || ts.isPropertyAccessExpression(name)) {
    if (ts.isPropertyAccessExpression(name) && name.name.text === "test")
      return true; // tape: t.test()
    name = name.expression;
  }
  return (
    ts.isIdentifier(name) &&
    /^(describe|suite|context|it|specify|test|before|after|beforeEach|afterEach|beforeAll|afterAll)$/.test(
      name.text,
    )
  );
}

function testBody(block: ts.Block) {
  const fn = block.parent;
  if (
    (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
    ts.isCallExpression(fn.parent) &&
    isRegistration(fn.parent)
  )
    return true;
  // В цикле или forEach могут регистрироваться несколько разных тестов.
  return block.statements.some(
    (s) => ts.isExpressionStatement(s) && isRegistration(s.expression),
  );
}

function isWrite(node: ts.Node) {
  while (
    (ts.isPropertyAccessExpression(node.parent) ||
      ts.isElementAccessExpression(node.parent)) &&
    node.parent.expression === node
  )
    node = node.parent;
  const parent = node.parent;
  if (ts.isBinaryExpression(parent))
    return (
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      parent.left === node
    );
  return (
    ts.isCallExpression(parent) &&
    parent.arguments[0] === node &&
    ts.isPropertyAccessExpression(parent.expression) &&
    ts.isIdentifier(parent.expression.expression) &&
    parent.expression.expression.text === "Object" &&
    ["assign", "defineProperty", "defineProperties"].includes(
      parent.expression.name.text,
    )
  );
}

export function indexTestEvidence(
  root: string,
  program: ts.Program,
  tests: string[],
  files: Set<string>,
) {
  const checker = program.getTypeChecker();
  const documents = new Map<string, TestFile>();
  const byModule = new Map<string, Set<Fragment>>();
  const statements = new Map<ts.Node, Fragment>();
  const variables = new Map<
    ts.VariableDeclaration,
    { writes: Set<Fragment>; reads: Set<Fragment> }
  >();

  // Сначала регистрируем границы, чтобы видеть также функции, объявленные
  // ниже сценария, и общие данные из соседних тестовых файлов.
  for (const path of tests) {
    const source = program.getSourceFile(path)!;
    const file = relative(root, path);
    const parts: Fragment[] = [];
    documents.set(file, { text: source.text, parts });
    function split(node: ts.Node, parent?: Fragment) {
      if (ts.isSourceFile(node) || (ts.isBlock(node) && testBody(node))) {
        for (const statement of node.statements) {
          const part: Fragment = {
            file,
            start: statement.getFullStart(),
            end: statement.end,
            parent,
            setup:
              ts.isExpressionStatement(statement) &&
              ts.isCallExpression(statement.expression) &&
              ts.isIdentifier(statement.expression.expression) &&
              /^(before|beforeEach|beforeAll)$/.test(
                statement.expression.expression.text,
              ),
            inputs: new Set(),
            consumers: new Set(),
          };
          parts.push(part);
          statements.set(statement, part);
          ts.forEachChild(statement, (child) => split(child, part));
        }
      } else ts.forEachChild(node, (child) => split(child, parent));
    }
    split(source);
  }

  function reference(
    part: Fragment,
    decl: ts.Declaration | undefined,
    write = false,
  ) {
    if (!decl) return;
    const path = decl.getSourceFile().fileName;
    if (files.has(path)) {
      const file = relative(root, path);
      const matches = byModule.get(file) ?? new Set();
      matches.add(part);
      byModule.set(file, matches);
      return;
    }
    const owner = ts.findAncestor(decl, (n) => statements.has(n));
    if (!owner) return;
    const input = statements.get(owner)!;
    if (input === part) return;
    part.inputs.add(input);
    input.consumers.add(part);
    if (ts.isVariableDeclaration(decl)) {
      const refs = variables.get(decl) ?? {
        writes: new Set<Fragment>(),
        reads: new Set<Fragment>(),
      };
      (write ? refs.writes : refs.reads).add(part);
      variables.set(decl, refs);
    }
  }

  for (const [statement, part] of statements) {
    function visit(node: ts.Node) {
      if (node !== statement && ts.isStatement(node) && statements.has(node))
        return;
      if (ts.isCallExpression(node) || ts.isNewExpression(node))
        reference(part, checker.getResolvedSignature(node)?.declaration);
      if (ts.isImportDeclaration(node)) {
        // У реэкспорта учитываем конкретное имя там, где его используют.
        visit(node.moduleSpecifier);
        return;
      }
      if (
        ts.isIdentifier(node) ||
        (ts.isStringLiteral(node) &&
          (ts.isImportDeclaration(node.parent) ||
            ts.isCallExpression(node.parent)))
      ) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent)
          : checker.getSymbolAtLocation(node);
        const write = isWrite(node);
        for (const decl of symbol?.declarations ?? [])
          reference(part, decl, write);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias)
          for (const decl of checker.getAliasedSymbol(symbol).declarations ??
            [])
            reference(part, decl);
      }
      ts.forEachChild(node, visit);
    }
    visit(statement);
  }

  // Присваивание внутри it() видят только проверки этого сценария.
  // Для beforeEach область видимости охватывает всю группу тестов.
  for (const { writes, reads } of variables.values()) {
    for (const write of writes) {
      const scope = write.parent?.setup ? write.parent.parent : write.parent;
      for (const read of reads) {
        if (read === write) continue;
        let current = read.parent;
        while (current && current !== scope) current = current.parent;
        if (current !== scope) continue;
        read.inputs.add(write);
        write.consumers.add(read);
      }
    }
  }

  // Один импорт без обращений к его значениям ничего не говорит о типах.
  const unused = new Set<Fragment>();
  for (const [statement, part] of statements)
    if (!part.consumers.size && importOnly(statement)) unused.add(part);
  for (const parts of byModule.values())
    for (const part of parts) if (unused.has(part)) parts.delete(part);

  // Не удерживаем AST тестов на протяжении всей миграции.
  return selectEvidence.bind(null, byModule, documents);
}

function selectEvidence(
  byModule: Map<string, Set<Fragment>>,
  documents: Map<string, TestFile>,
  own: ReadonlySet<string>,
) {
  const selected = new Set<Fragment>();
  const index: string[] = [];
  for (const file of own) {
    const related = new Set(byModule.get(file));
    // Сначала прослеживаем результат вплоть до проверок, затем добираем
    // только их входы. Другие пользователи тех же данных сюда не попадают.
    for (const part of related)
      for (const user of part.consumers) related.add(user);
    const paths = new Set<string>();
    for (const part of related) {
      selected.add(part);
      paths.add(part.file);
      if (part.parent) related.add(part.parent);
      for (const input of part.inputs) related.add(input);
    }
    if (paths.size)
      index.push(
        file,
        ...[...paths].sort().map((path) => "  " + path + ".txt"),
      );
  }
  const result = new Map<string, string>();
  if (index.length)
    result.set("test-context/index.txt", index.join("\n") + "\n");
  for (const path of new Set([...selected].map((part) => part.file))) {
    const { text, parts } = documents.get(path)!;
    let offset = 0;
    const chunks: string[] = [];
    for (const part of parts) {
      if (selected.has(part) || part.start < offset) continue;
      chunks.push(text.slice(offset, part.start));
      offset = part.end;
    }
    chunks.push(text.slice(offset));
    result.set("test-context/" + path + ".txt", chunks.join("").trim() + "\n");
  }
  return result;
}
