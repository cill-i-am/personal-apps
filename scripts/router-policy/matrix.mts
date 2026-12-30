import assert from "node:assert/strict";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  cpSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";
import { inspect, recognize, ts } from "./recognize.mts";
import { assess, decode, lint } from "./gate.mts";

const method = "<P>(parent:P,id:string,definition:object)=>parent";
const doc = "/** Return a public method. */";
const factory = (v: string, head = "export const define = <L>()") =>
  `${head} => ({\n${doc}\n${v}\n})`;
const base = `const projected=<L>()=>${method};\n`;
const internal = "/** Retire only this route.\n * @internal\n */\n";
const helper =
  "export const closeRetiredScope = <A,E>(scope:A,exit:E)=>Scope.close(scope, exit).pipe()";
const cls = (body: string) => `export class RouteConfigurationError extends Error { ${body} }`;
const tag = 'get _tag(){return "RouteConfigurationError" as const}';
const tests: readonly (readonly [string, string, string?])[] = [
  ["fromDeps", base + factory("fromDeps: projected<L>()"), "fromDeps"],
  ["provide", factory(`provide:${method}`), "provide"],
  ["independent", factory(`independent:${method}`), "independent"],
  ["internal", internal + helper, "internal export"],
  ["getter", cls(tag), "literal discriminant"],
  ["nested", factory(`run:()=>({\n${doc}\nprovide:${method}})`).replace(doc, "")],
  ["private", factory(`provide:${method}`, "const define = <L>()")],
  ["other", factory(`other:${method}`)],
  ["async", factory(`provide: async ${method}`)],
  ["shadow", factory("fromDeps:projected()", "export const define=(projected:()=>number)")],
  ["noncallable", `const projected=()=>42;\n${factory("fromDeps:projected()")}`],
  ["detached", factory(`provide:${method}`).replace(doc, `${doc}\n`)],
  ["privateDoc", factory(`provide:${method}`).replace(doc, internal)],
  ["wrongHelper", `${internal}export const closeRetiredScope=()=>42`],
  ["unattached", `${internal}\n${helper}`],
  ["unexported", internal + helper.replace("export ", "")],
  ["extraTag", internal.replace("@internal", "@internal\n * @private") + helper],
  ["prose", internal.replace("@internal", "mention @internal here") + helper],
  ["chained", `${internal}${helper}.toString()`],
  ["plainString", cls(tag.replace(" as const", ""))],
  ["ordinary", cls(tag.replace("get ", ""))],
  ["computed", cls(tag.replace("_tag", '["_tag"]'))],
  ["mutable", cls(`${tag} set _tag(value:string){}`)],
  ["wrongValue", cls(tag.replace("RouteConfigurationError", "Other"))],
  ["wrongClass", cls(tag).replace(" extends Error", "")],
  ["widened", cls(tag.replace("()", "():string"))],
  ["variable", cls("get _tag(){return mutable}")],
  ["otherGetter", cls(tag.replace("_tag", "other"))],
];
const read = (p: string) => readFileSync(p, "utf-8");
await test("pinned diagnostics and public export exposure", (t) => {
  const dir = mkdtempSync("fixtures-");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [name, text] of tests) {
    writeFileSync(path.join(dir, `${name}.ts`), text);
  }
  const raw = lint(process.cwd(), [dir]);
  for (const [name, text, want] of tests) {
    const filename = path.join(dir, `${name}.ts`);
    const f = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);
    const check = recognize(f, (n: string) => (n === "closeRetiredScope" ? "internal" : "public"));
    const diagnostics = raw.diagnostics.filter(
      (d) =>
        d.filename === filename &&
        ["landmines-style(no-comments)", "eslint(class-methods-use-this)"].includes(d.code),
    );
    const actual = diagnostics.map(check).filter(Boolean);
    console.log(name, diagnostics.length, actual);
    assert.deepEqual(actual, want === undefined ? [] : [want], name);
    assert.ok(diagnostics.length > 0, `no pinned finding ${name}`);
  }
  const root = path.resolve(dir, "package");
  const accepted = path.resolve("packages/effect-ui-route-tree");
  mkdirSync(root);
  for (const file of ["src", "package.json", "tsconfig.json"]) {
    cpSync(path.join(accepted, file), path.join(root, file), { recursive: true });
  }
  symlinkSync(`${accepted}/node_modules`, `${root}/node_modules`);
  const index = `${root}/src/index.ts`;
  const original = read(index);
  const core = `${root}/src/core.ts`;
  const source = read(core);
  const rawCore = lint(process.cwd(), [path.relative(process.cwd(), core)]).diagnostics.filter(
    (d) => d.filename === path.relative(process.cwd(), core),
  );
  const verdict = () => rawCore.map(inspect(root)).filter(Boolean);
  assert.equal(verdict().length, 5);
  for (const extra of [
    'export const exposed=()=>import("./core.js");',
    "export const dynamic=(id:string)=>import(id);",
    'import * as api from "./core.js";export const exposed=()=>api;',
    'export {closeRetiredScope} from "./core.js";',
    'export {closeRetiredScope as leak} from "./core.js";',
    'export * from "./core.js";',
    'import {closeRetiredScope} from "./core.js";export const leaked=closeRetiredScope;',
  ]) {
    writeFileSync(index, `${original}\n${extra}`);
    assert.ok(!verdict().includes("internal export"));
  }
  writeFileSync(index, original.replace("export { define,", "export type { define,"));
  assert.deepEqual(verdict(), ["internal export"]);
  writeFileSync(index, `${original}\nexport * as exposed from "./core.js";`);
  assert.throws(verdict);
  writeFileSync(index, original);
  writeFileSync(core, `${source}\nexport const escaped={closeRetiredScope};`);
  assert.ok(!verdict().includes("internal export"));
  writeFileSync(core, `${source}\nclass Error extends globalThis.Error {}`);
  assert.ok(!verdict().includes("literal discriminant"));
  writeFileSync(
    core,
    `${source.replace("  Scope,", "  Scope as OriginalScope,")}\nconst Scope=OriginalScope;`,
  );
  assert.ok(!verdict().includes("internal export"));
  writeFileSync(core, source);
  const pkg: unknown = JSON.parse(read(`${root}/package.json`));
  assert.ok(typeof pkg === "object" && pkg !== null && "exports" in pkg);
  assert.ok(typeof pkg.exports === "object" && pkg.exports !== null && !Array.isArray(pkg.exports));
  const wildcard = { ...pkg, exports: { ...pkg.exports, "./*": "./dist/*.js" } };
  writeFileSync(`${root}/package.json`, JSON.stringify(wildcard));
  assert.throws(verdict);
  console.log("13 exposure negatives passed");
});

await test("recognition requires an exact complete report and leaves independent failures intact", () => {
  const root = "packages/effect-ui-route-tree";
  const raw = lint(process.cwd(), [`${root}/src/core.ts`]);
  const check = inspect(path.resolve(root));
  const result = assess(raw, check);
  assert.equal(result.remaining.length, 0);
  const [first, ...rest] = raw.diagnostics;
  assert.ok(first);
  const [label] = first.labels;
  assert.ok(label);
  const { span } = label;
  const changed = [
    { ...first, filename: "other/src/core.ts" },
    { ...first, message: "unrelated diagnostic" },
    { ...first, code: "typescript(no-unsafe-assignment)" },
    { ...first, severity: "warning" },
    { ...first, labels: [label, label] },
    ...(["length", "offset", "line", "column"] as const).map((field) => ({
      ...first,
      labels: [{ span: { ...span, [field]: span[field] + 1 } }],
    })),
  ];
  for (const d of changed) {
    assert.throws(
      () => assess({ ...raw, diagnostics: [d, ...rest] }, check),
      /Ambiguous correction/u,
    );
    assert.deepEqual(assess({ ...raw, diagnostics: [d, ...raw.diagnostics] }, check).remaining, [
      d,
    ]);
  }
  assert.throws(
    () => assess({ ...raw, diagnostics: [first, ...raw.diagnostics] }, check),
    /Ambiguous correction/u,
  );
  assert.throws(() => assess({ ...raw, diagnostics: rest }, check), /Ambiguous correction/u);
  assert.throws(() => decode("{", 1), SyntaxError);
  for (const bad of [
    { ...raw, number_of_rules: 0 },
    { ...raw, number_of_files: 0 },
    { ...raw, diagnostics: [] },
    { ...raw, diagnostics: [{ ...first, labels: [] }] },
  ]) {
    assert.throws(() => decode(JSON.stringify(bad), 1), /Incomplete lint/u);
  }
  for (const code of [0, 2]) {
    assert.throws(() => decode(JSON.stringify(raw), code), /Incomplete lint/u);
  }
});
