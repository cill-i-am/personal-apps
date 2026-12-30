import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "router-typescript";

if (ts.version !== "5.9.3") {
  throw new Error("Router compiler API pin changed");
}
export interface Diagnostic {
  message: string;
  filename: string;
  code: string;
  severity: string;
  labels: { span: { offset: number; length: number; line: number; column: number } }[];
}
const must = <T,>(v: T | undefined) => {
  if (v === undefined) {
    throw new Error("Missing symbol");
  }
  return v;
};
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const comments = "landmines-style(no-comments)";
const getter = "eslint(class-methods-use-this)";
const isExport = (n: ts.Statement) =>
  ts.canHaveModifiers(n) &&
  n.modifiers?.length === 1 &&
  n.modifiers[0]?.kind === ts.SyntaxKind.ExportKeyword;
const named = (n: ts.Node | undefined, name: string | undefined) =>
  n !== undefined && ts.isIdentifier(n) && n.getText() === name;
const documented = (n: ts.Node, internal: boolean) => {
  const [doc, ...others] = ts.getJSDocCommentsAndTags(n).filter(ts.isJSDoc);
  if (!doc || others.length || typeof doc.comment !== "string" || !doc.comment.trim()) {
    return null;
  }
  const gap = n.getSourceFile().text.slice(doc.end, n.getStart());
  if (!/^\s*$/u.test(gap) || gap.trim() || gap.split("\n").length > 2) {
    return null;
  }
  const tags = doc.tags ?? [];
  if (internal) {
    if (
      tags.length !== 1 ||
      !named(tags[0]?.tagName, "internal") ||
      tags[0]?.comment !== undefined ||
      !/^\s*\*\s+@internal\s*$/mu.test(doc.getText())
    ) {
      return null;
    }
  } else if (tags.length || doc.comment.includes("@")) {
    return null;
  }
  return doc;
};
const invalidTagClass = (cls: ts.ClassDeclaration) =>
  cls.heritageClauses?.[0]?.getText() !== "extends Error" ||
  !named(cls.name, "RouteConfigurationError") ||
  cls.members.some((m) => m.name && ts.isComputedPropertyName(m.name));
const literalClass = (node: ts.Expression, cls: ts.ClassDeclaration) =>
  ts.isStringLiteral(node) && node.text === cls.name?.text;
const literalTag = (cls: ts.ClassDeclaration) => {
  if (invalidTagClass(cls)) {
    return null;
  }
  const tags = cls.members.filter(
    (m) =>
      m.name !== undefined &&
      ts.isPropertyName(m.name) &&
      !ts.isComputedPropertyName(m.name) &&
      m.name.text === "_tag",
  );
  const [m] = tags;
  if (
    tags.length !== 1 ||
    !m ||
    !ts.isGetAccessor(m) ||
    m.type ||
    m.modifiers !== undefined ||
    !named(m.name, "_tag") ||
    m.body?.statements.length !== 1
  ) {
    return null;
  }
  const [s] = m.body.statements;
  if (!s || !ts.isReturnStatement(s) || !s.expression) {
    return null;
  }
  const v = s.expression;
  if (ts.isAsExpression(v) && v.type.getText() === "const" && literalClass(v.expression, cls)) {
    return m.name;
  }
  return null;
};
const factoryMethod = (fn: ts.Node) =>
  fn !== undefined &&
  ts.isArrowFunction(fn) &&
  fn.modifiers === undefined &&
  (fn.typeParameters?.length ?? 0) > 0 &&
  fn.parameters.length === 3 &&
  fn.parameters.every((v, i) => named(v.name, ["parent", "id", "definition"][i]));
const projection = (file: ts.SourceFile) => {
  const declarations = file.statements
    .filter(ts.isVariableStatement)
    .flatMap((s) => [...s.declarationList.declarations])
    .filter((d) => named(d.name, "projected"));
  const fn = declarations[0]?.initializer;
  return (
    declarations.length === 1 &&
    fn !== undefined &&
    ts.isArrowFunction(fn) &&
    fn.modifiers === undefined &&
    !fn.parameters.length &&
    factoryMethod(fn.body)
  );
};
export const recognize = (
  file: ts.SourceFile,
  visibility: (name: string) => string | undefined,
) => {
  const spans = new Map<string, string>();
  const add = (code: string, n: ts.Node | null, label: string) => {
    if (!n) {
      return;
    }
    const offset = Buffer.byteLength(file.text.slice(0, n.getStart(file)));
    const loc = file.getLineAndCharacterOfPosition(n.getStart(file));
    spans.set(
      [code, offset, Buffer.byteLength(n.getText(file)), loc.line + 1, loc.character + 1].join("/"),
      label,
    );
  };
  const properties = (obj: ts.ObjectLiteralExpression) => {
    for (const p of obj.properties) {
      if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) {
        continue;
      }
      const name = p.name.getText();
      if (
        obj.properties.filter(
          (x) => x.name !== undefined && !ts.isComputedPropertyName(x.name) && x.name.text === name,
        ).length !== 1
      ) {
        continue;
      }
      const value = p.initializer;
      if (
        name === "fromDeps"
          ? ts.isCallExpression(value) &&
            named(value.expression, "projected") &&
            value.arguments.length === 0 &&
            projection(file)
          : ["provide", "independent"].includes(name) && factoryMethod(value)
      ) {
        add(comments, documented(p, false), name);
      }
    }
  };

  const factory = (d: ts.VariableDeclaration, fn: ts.ArrowFunction) => {
    if (
      !named(d.name, "define") ||
      visibility("define") !== "public" ||
      fn.parameters.length ||
      d.type ||
      fn.type ||
      fn.modifiers !== undefined ||
      !ts.isParenthesizedExpression(fn.body)
    ) {
      return;
    }
    const obj = fn.body.expression;
    if (
      !ts.isObjectLiteralExpression(obj) ||
      obj.properties.some((p) => !p.name || ts.isComputedPropertyName(p.name))
    ) {
      return;
    }
    properties(obj);
  };
  const retired = (d: ts.VariableDeclaration, fn: ts.ArrowFunction) =>
    named(d.name, "closeRetiredScope") &&
    fn.parameters.length === 2 &&
    named(fn.parameters[0]?.name, "scope") &&
    named(fn.parameters[1]?.name, "exit") &&
    fn.typeParameters?.length === 2 &&
    fn.modifiers === undefined &&
    ts.isCallExpression(fn.body) &&
    fn.body.expression.getText() === "Scope.close(scope, exit).pipe" &&
    visibility("closeRetiredScope") === "internal";
  for (const s of file.statements) {
    if (!isExport(s)) {
      continue;
    }
    if (ts.isClassDeclaration(s) && visibility("RouteConfigurationError") === "public") {
      add(getter, literalTag(s), "literal discriminant");
    }
    if (
      !ts.isVariableStatement(s) ||
      s.declarationList.getFirstToken()?.kind !== ts.SyntaxKind.ConstKeyword ||
      s.declarationList.declarations.length !== 1
    ) {
      continue;
    }
    const [d] = s.declarationList.declarations;
    const fn = d?.initializer;
    if (!d || !fn || !ts.isArrowFunction(fn)) {
      continue;
    }
    if (retired(d, fn)) {
      add(comments, documented(s, true), "internal export");
    }
    factory(d, fn);
  }
  return (diagnostic: Diagnostic) => {
    if (diagnostic.labels?.length !== 1 || diagnostic.severity !== "error") {
      return null;
    }
    if (
      diagnostic.message !==
      (diagnostic.code === getter
        ? "Expected method `_tag` to have this."
        : "Remove this comment; express meaning in code and rationale in the PR. Keep functional directives, single-line WARNING: comments for dangerous recurring footguns, or TSDoc on exported public API symbols.")
    ) {
      return null;
    }
    const { offset, length, line, column } = must(diagnostic.labels[0]).span;
    return spans.get([diagnostic.code, offset, length, line, column].join("/")) ?? null;
  };
};
const dynamic = (n: ts.Node) =>
  n.kind === ts.SyntaxKind.ImportKeyword ||
  (ts.isCallExpression(n) && named(n.expression, "require"));
export const inspect = (root: string) => {
  const read = (p: string) => {
    const parsed: unknown = JSON.parse(readFileSync(path.resolve(root, p), "utf-8"));
    return parsed;
  };
  const pkg = read("package.json");
  if (
    !record(pkg) ||
    !record(pkg.exports) ||
    pkg.name !== "effect-ui-route-tree" ||
    pkg.private !== true
  ) {
    throw new Error("Unexpected package");
  }
  const manifest = pkg.exports;
  const config = must(
    ts.getParsedCommandLineOfConfigFile(
      path.resolve(root, "tsconfig.json"),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: () => {
          throw new Error("Bad config");
        },
      },
    ),
  );
  const program = ts.createProgram(config.fileNames, config.options);
  const checker = program.getTypeChecker();
  const source = (name: string) =>
    must(program.getSourceFile(path.resolve(root, "src", `${name}.ts`)));
  const core = source("core");
  if (config.errors.length || program.getSyntacticDiagnostics().length) {
    throw new Error("Invalid source");
  }
  const exportsOf = (f: ts.SourceFile) =>
    checker.getExportsOfModule(must(checker.getSymbolAtLocation(f)));
  const unwrap = (s: ts.Symbol) =>
    s.declarations?.some((x) => ts.isExportSpecifier(x) || ts.isImportSpecifier(x)) === true
      ? checker.getAliasedSymbol(s)
      : s;
  const symbols = exportsOf(core);
  const helper = symbols.find((s) => s.name === "closeRetiredScope");
  let escapes = false;
  const coreSymbol = must(checker.getSymbolAtLocation(core));
  const checkUse = (n: ts.Node) => {
    if (dynamic(n)) {
      escapes = true;
    }
    if (ts.isImportSpecifier(n) && n.propertyName?.text === "closeRetiredScope") {
      escapes = true;
    }
    if (
      ts.isNamespaceImport(n) &&
      checker.getSymbolAtLocation(n.parent.parent.moduleSpecifier) === coreSymbol
    ) {
      escapes = true;
    }
    if (named(n, "closeRetiredScope") && helper) {
      const p = n.parent;
      const ref = ts.isShorthandPropertyAssignment(p)
        ? checker.getShorthandAssignmentValueSymbol(p)
        : checker.getSymbolAtLocation(n);
      if (
        ref &&
        unwrap(ref) === helper &&
        !(ts.isVariableDeclaration(p) && p === helper.valueDeclaration && p.name === n) &&
        !(ts.isImportSpecifier(p) && !p.propertyName && p.getSourceFile() === source("server")) &&
        !(ts.isCallExpression(p) && p.expression === n)
      ) {
        escapes = true;
      }
    }
    ts.forEachChild(n, checkUse);
  };
  for (const f of config.fileNames) {
    checkUse(must(program.getSourceFile(f)));
  }
  const keys = [".", "./effect-ui", "./intent", "./deferred", "./server", "./panes", "./present"];
  if (
    Object.keys(pkg.exports).length !== keys.length ||
    keys.some((k) => !Object.hasOwn(manifest, k))
  ) {
    throw new Error("Changed public entries");
  }
  const entries = Object.entries(pkg.exports).map(([key, value]) => {
    const stem = key === "." ? "index" : key.slice(2);
    if (
      !/^[a-z-]+$/u.test(stem) ||
      !record(value) ||
      value.types !== `./dist/${stem}.d.ts` ||
      value.import !== `./dist/${stem}.js` ||
      value.require !== value.import ||
      Object.keys(value).length !== 3
    ) {
      throw new Error("Unsupported entry");
    }
    const file = source(stem);
    if (program.getSemanticDiagnostics(file).length > 0) {
      throw new Error(`Unresolved entry ${stem}`);
    }
    return exportsOf(file).map(unwrap);
  });
  if (
    !entries.length ||
    entries
      .flat()
      .some(
        (s) =>
          s.declarations?.some(
            (d) =>
              ts.isNamespaceExport(d) ||
              ts.isNamespaceImport(d) ||
              ts.isSourceFile(d) ||
              ts.isModuleDeclaration(d),
          ) === true || (s.declarations?.length ?? 0) === 0,
      )
  ) {
    throw new Error("Unknown export surface");
  }
  const usesGlobalError = core.statements.some((s) => {
    if (!ts.isClassDeclaration(s) || !named(s.name, "RouteConfigurationError")) {
      return false;
    }
    const base = s.heritageClauses?.[0]?.types[0]?.expression;
    const binding =
      base === undefined ? undefined : checker.getSymbolAtLocation(base)?.valueDeclaration;
    return binding !== undefined && program.isSourceFileDefaultLibrary(binding.getSourceFile());
  });
  const scopeImported = core.statements.some((s) => {
    if (!ts.isImportDeclaration(s) || s.moduleSpecifier.getText().slice(1, -1) !== "effect") {
      return false;
    }
    const bindings = s.importClause?.namedBindings;
    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some((e) => named(e.name, "Scope") && !e.propertyName && !e.isTypeOnly)
    );
  });
  return recognize(core, (name) => {
    if (
      (name === "RouteConfigurationError" && !usesGlobalError) ||
      (name === "closeRetiredScope" && !scopeImported)
    ) {
      return "unknown";
    }
    const symbol = symbols.find((s) => s.name === name);
    if (!symbol) {
      return "unknown";
    }
    if (!entries.flat().includes(symbol) && !escapes) {
      return "internal";
    }
    if (
      exportsOf(source("index")).some(
        (s) =>
          s.name === name &&
          s.declarations?.some(
            (x) =>
              ts.isExportSpecifier(x) &&
              !x.isTypeOnly &&
              !x.parent.parent.isTypeOnly &&
              x.parent.parent.moduleSpecifier?.getText().slice(1, -1) === "./core.js",
          ) === true &&
          unwrap(s) === symbol,
      )
    ) {
      return "public";
    }
    return "unknown";
  });
};
export { default as ts } from "router-typescript";
