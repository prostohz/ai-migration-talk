import { basename, relative } from "node:path";
import ts from "typescript";
import type { Requirement } from "./validation.js";

// Строим проверку по потоку данных в исходном JS, до генерации примеров.
// Поддерживаем коллекции экземпляра и очереди, наполненные через forEach.
export function callbackChains(
  root: string,
  source: ts.SourceFile,
  checker: ts.TypeChecker,
) {
  const result: Requirement[] = [];
  const importer = relative(root, source.fileName);
  const module = checker.getSymbolAtLocation(source);
  if (!module) return result;
  const exports = checker.getExportsOfModule(module);
  for (const cls of source.statements.filter(ts.isClassDeclaration)) {
    const exported = exports.find((symbol) => {
      const target =
        symbol.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(symbol)
          : symbol;
      return target.valueDeclaration === cls;
    });
    if (!exported) continue;
    const instance = `InstanceType<typeof import(${JSON.stringify("./" + basename(importer))}).${exported.name}>`;
    for (const method of cls.members) {
      if (!ts.isMethodDeclaration(method) || !method.body) continue;
      const queues = new Map<
        ts.Symbol,
        { dependency: string; collection: string; property: string }
      >();
      const callbacks = new Map<
        ts.Symbol,
        { dependency: string; collection: string; property: string }
      >();
      function visit(node: ts.Node) {
        // this.registry.forEach(item => queue.push(item.fn, ...))
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "forEach"
        ) {
          const collection = node.expression.expression.getText(source);
          const target = checker
            .getResolvedSignature(node)
            ?.declaration?.getSourceFile();
          const callback = node.arguments[0];
          if (
            !/^this(\.[$\w]+)+$/.test(collection) ||
            !target ||
            !callback ||
            !(ts.isFunctionExpression(callback) || ts.isArrowFunction(callback))
          )
            return;
          const param = callback.parameters[0]?.name;
          if (!param || !ts.isIdentifier(param)) return;
          function writes(child: ts.Node) {
            if (ts.isFunctionLike(child)) return;
            if (
              ts.isCallExpression(child) &&
              ts.isPropertyAccessExpression(child.expression) &&
              ["push", "unshift"].includes(child.expression.name.text)
            ) {
              const first = child.arguments[0];
              const queue = checker.getSymbolAtLocation(
                child.expression.expression,
              );
              if (
                queue &&
                first &&
                ts.isPropertyAccessExpression(first) &&
                checker.getSymbolAtLocation(first.expression) ===
                  checker.getSymbolAtLocation(param)
              ) {
                queues.set(queue, {
                  collection,
                  property: first.name.text,
                  dependency: relative(root, target!.fileName),
                });
              }
            }
            ts.forEachChild(child, writes);
          }
          writes(callback.body);
        }
        if (ts.isFunctionLike(node)) return;
        if (ts.isIterationStatement(node, false)) {
          if (
            ts.isForOfStatement(node) &&
            ts.isVariableDeclarationList(node.initializer)
          ) {
            const name = checker.getSymbolAtLocation(
              node.initializer.declarations[0].name,
            );
            const collection = node.expression.getText(source);
            if (name && /^this(\.[$\w]+)+$/.test(collection))
              callbacks.set(name, {
                collection,
                property: "",
                dependency: importer,
              });
          }
          // const fn = queue[i++]; result = fn(result)
          const positions = new Map<ts.Symbol, number>();
          const locals = new Set<ts.Symbol>();
          function scan(child: ts.Node) {
            if (
              ts.isFunctionLike(child) ||
              ts.isIterationStatement(child, false)
            )
              return;
            if (ts.isVariableDeclaration(child)) {
              const name = checker.getSymbolAtLocation(child.name);
              if (name) locals.add(name);
              const init = child.initializer;
              if (name && init && ts.isElementAccessExpression(init)) {
                const queue = checker.getSymbolAtLocation(init.expression);
                if (queue && queues.has(queue)) {
                  const position = positions.get(queue) ?? 0;
                  if (!position) callbacks.set(name, queues.get(queue)!);
                  positions.set(queue, position + 1);
                }
              }
            }
            if (
              ts.isBinaryExpression(child) &&
              child.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isIdentifier(child.left)
            ) {
              const value = checker.getSymbolAtLocation(child.left);
              const rhs = child.right;
              for (const call of ts.isConditionalExpression(rhs)
                ? [rhs.whenTrue, rhs.whenFalse]
                : [rhs]) {
                if (
                  !value ||
                  locals.has(value) ||
                  !ts.isCallExpression(call) ||
                  call.arguments.length !== 1 ||
                  checker.getSymbolAtLocation(call.arguments[0]) !== value
                )
                  continue;
                const fn = checker.getSymbolAtLocation(call.expression);
                const entry = fn && callbacks.get(fn);
                if (!entry) continue;
                const { collection, property, dependency } = entry;
                const line =
                  source.getLineAndCharacterOfPosition(call.getStart(source))
                    .line + 1;
                const receiver = "instance" + collection.slice(4);
                const check =
                  "const twice = (input: Parameters<typeof next>[0]) => next(next(input));";
                const body = property
                  ? `${receiver}.forEach(item => { const next = item?.${property}; if (next) { ${check} } });`
                  : `for (const next of ${receiver}) { ${check} }`;
                result.push({
                  importer,
                  dependency,
                  code: `// ${importer}:${line} — ${child.getText(source).replace(/\s+/g, " ")}\ndeclare const instance: ${instance};\n${body}`,
                });
              }
            }
            ts.forEachChild(child, scan);
          }
          scan(node.statement);
        }
        ts.forEachChild(node, visit);
      }
      visit(method.body);
    }
  }
  return result;
}
