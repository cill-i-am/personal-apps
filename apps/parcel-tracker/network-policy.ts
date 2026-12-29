import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import path from "node:path";
import ts from "typescript";

export const denyNetwork = (t: TestContext) => {
  const network = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Network denied");
  });
  t.after(() => {
    assert.equal(network.mock.callCount(), 0);
  });
};
const checkRequest = (access: ts.Node) => {
  const call = access.parent;
  assert.ok(ts.isPropertyAccessExpression(access) && access.getText() === "ctx.fetch");
  assert.ok(ts.isCallExpression(call) && call.expression === access);
  const [, options] = call.arguments;
  assert.ok(options && ts.isObjectLiteralExpression(options));
  const values = new Map<string, string>();
  for (const prop of options.properties) {
    assert.ok(ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name));
    values.set(prop.name.text, prop.initializer.getText());
  }
  assert.equal(values.get("method"), '"GET"');
  assert.equal(values.get("redirect"), '"error"');
};

const localModule = (file: string, specifier: string) => {
  const local = path.join(path.dirname(file), specifier);
  return /^\.{1,2}\//u.test(specifier) && !local.startsWith("..") && local.endsWith(".ts");
};

export const checkSource = (file: string, source: string) => {
  const entry = file === "index.ts";
  if (!entry) {
    assert.doesNotMatch(
      source,
      /\bfetch\s*\(|process\.env|\baccounts\b|\bAuthorization\b|\bBearer\b|node:/u,
    );
  }
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let calls = 0;

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const moduleName = node.moduleSpecifier;
      assert.ok(!moduleName || ts.isStringLiteral(moduleName));
      const specifier = moduleName?.text;
      if (specifier !== undefined) {
        const framework = ["apps", "apps/operations/approval"].includes(specifier);
        assert.ok(
          (entry && framework) ||
            (file === "domain.ts" &&
              node.getText() === 'import type { TaggedEnum } from "effect/Data";') ||
            (file === "persisted.ts" &&
              ['import { z } from "zod";', 'import { Data } from "effect";'].includes(
                node.getText(),
              )) ||
            (file === "mail.ts" && node.getText() === 'import type { Data } from "effect";') ||
            (file === "mail.ts" && node.getText() === 'import { Predicate } from "effect";') ||
            localModule(file, specifier),
          `${file} imports ${specifier}`,
        );
      }
    }
    assert.ok(!ts.isImportEqualsDeclaration(node));
    assert.notEqual(node.kind, ts.SyntaxKind.ImportKeyword);
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      assert.notEqual(node.text, "require");
      if (node.text === "fetch") {
        assert.ok(entry, file);
        checkRequest(node.parent);
        calls += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.equal(calls, entry ? 1 : 0);
};
