import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { coldConsumer, assertCompiles } from "./cold-consumer.mts";
import { fileURLToPath } from "node:url";
import { Route, Router } from "@effect/ui";
import { Context, Effect, Exit, Layer, Option, Queue, Schema, Scope, Stream } from "effect";
import { atRoute, data, define, matchFrame, notFound, unavailable } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";
import type { SectionOutcome, SectionSession } from "effect-ui-route-tree/effect-ui";
import { withRouteResult } from "effect-ui-route-tree/server";

const root = fileURLToPath(new URL("../", import.meta.url));
const readme = readFileSync(nodePath.join(root, "README.md"), "utf-8");

const readOutput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const readDocuments = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.NonEmptyArray(Schema.String)),
);
const watchSection = <L,>(section: SectionSession<L>, includeFailures = false) =>
  Effect.gen(function* watch() {
    const events = yield* Queue.unbounded<SectionOutcome<L>>();
    yield* section.changes.pipe(
      Stream.filter(
        (e) =>
          e._tag === "Outside" ||
          e.snapshot.boundary._tag === "Ready" ||
          (includeFailures && e.snapshot.boundary._tag === "Failed"),
      ),
      Stream.runForEach((e) => Queue.offer(events, e)),
      Effect.forkScoped({ startImmediately: true }),
    );
    return events;
  });
const snippet = (title: string) => {
  const section = readme.split(`\n## ${title}\n`)[1]?.split("\n## ")[0];
  const code = section?.match(/\n```ts\n(?<recipe>[\s\S]*?)\n```/u)?.groups?.recipe;
  assert.ok(code !== undefined && code.length > 0, `Missing TypeScript recipe: ${title}`);
  return code;
};

const runSuccessfully = (dir: string, path: string) => {
  const result = spawnSync(process.execPath, [path], {
    cwd: dir,
    encoding: "utf-8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
};

const assertDiagnostics = (
  compile: Parameters<typeof assertCompiles>[0],
  path: string,
  ...patterns: RegExp[]
) => {
  for (const exact of [true, false]) {
    const result = compile(path, exact);
    assert.ifError(result.error);
    assert.ok(result.status !== null && result.status > 0, result.stdout + result.stderr);
    for (const pattern of patterns) {
      assert.match(result.stdout + result.stderr, pattern);
    }
  }
};

await test("the live-sections recipe refreshes only Activity under an external project owner", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Refresh one of two live sections");
    const path = file("desk", code);
    const wrong = code.replace("target.refresh(activity.id,", "target.refresh(notes.id,");
    assert.notEqual(wrong, code, "the negative must change the target ID");
    const negative = file("desk-wrong-section", wrong);
    assertCompiles(compile, path, negative);
    const result = runSuccessfully(dir, path);
    const parsed = readOutput(result.stdout);
    assert.ok(typeof parsed === "object" && parsed !== null && "events" in parsed);
    const { events: raw, ...outcome } = parsed;
    const events = Schema.decodeUnknownSync(Schema.Array(Schema.String))(raw);
    assert.deepEqual(outcome, {
      receipt: "Ready",
      denied: "Failed",
      issue: "Forbidden",
      notesValue: "Coastal survey: notes",
      notesStable: true,
      sameEntry: true,
    });
    for (const [event, count] of [
      ["guard:project", 1],
      ["open:project", 1],
      ["guard:notes", 1],
      ["open:notes", 1],
      ["close:notes", 1],
      ["guard:activity", 3],
      ["open:activity", 2],
      ["close:activity", 2],
      ["close:project", 1],
    ] as const) {
      assert.equal(events.filter((x) => x === event).length, count, event);
    }
    assert.equal(events.at(-1), "close:project");
    const rejected = spawnSync(process.execPath, [negative], {
      cwd: dir,
      encoding: "utf-8",
      timeout: 5000,
    });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /Activity refresh ended: Rejected/u);
  });
});

const assertMismatch = (
  result: { error?: Error; status: number | null; stderr: string },
  actual: unknown,
  expected: unknown,
) => {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  const details = /^Error: (?<details>\{.+\})$/mu.exec(result.stderr);
  assert.ok(details?.groups?.details !== undefined, result.stderr);
  assert.deepEqual(JSON.parse(details.groups.details), { actual, expected });
};

await test("an edition in the child filename cannot stand in for a failed route comparison", () => {
  const error = { status: 1, stderr: "Error: unrelated\n    at stale-edition.mts:1:1" };
  assert.throws(() => {
    assertMismatch(error, 9, 2);
  }, assert.AssertionError);
});

await test("parent filter deep links preserve each sibling's required child search", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = readFileSync(nodePath.join(root, "test/parent-filter-case.mts"), "utf-8");
    const path = file("parent-filter", code);
    const lost = file(
      "parent-filter-lost-edition",
      code.replace("edition: r.search.edition", "edition:1"),
    );
    assertCompiles(compile, path, lost);
    const run = (candidate: string) =>
      spawnSync(process.execPath, [candidate], { cwd: dir, encoding: "utf-8", timeout: 5000 });
    const result = run(path);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const [primary, holdout] = result.stdout.trim().split("\n");
    const values = [
      "7:open:report:9",
      "7:all:report:9",
      "7:open:review:ga",
      "7:all:review:ga",
      "7:open:review:ga",
    ];
    assert.ok(primary !== undefined && primary.length > 0);
    assert.deepEqual(JSON.parse(primary), {
      values,
      opened: ["7:open", "7:all", "7:open", "7:all", "7:open"],
      reads: values,
    });
    assert.equal(holdout, "archive link holdout passed");
    const wrong = file(
      "parent-filter-wrong-sibling",
      code.replace(/^\/\/ @ts-expect-error.*$/mu, ""),
    );
    assertDiagnostics(compile, wrong, /Review[\s\S]*Report/u);
    assertMismatch(run(lost), "/project/7/report?edition=1", "/project/7/report?edition=9");
  });
});

await test("buffered Node responses preserve tagged route errors and render independent fallbacks after cleanup", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = readFileSync(nodePath.join(root, "test/server-fallback-case.mts"), "utf-8");
    const path = file("server-fallback", code);
    assertCompiles(compile, path);
    const result = spawnSync(process.execPath, [path], { cwd: dir, encoding: "utf-8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      responses: [
        [200, "record:7"],
        [404, "report: Report missing"],
        [503, "archive: Archive unavailable"],
      ],
      events: [
        "open:7",
        "render:7",
        "close:7",
        "open:0",
        "close:0",
        "fallback+NotFound",
        "fallback-NotFound",
        "open:Été",
        "close:Été",
        "fallback+Unavailable",
        "fallback-Unavailable",
      ],
    });
    const wrong = file(
      "server-fallback-negative",
      code.replace(/^\s*\/\/ @ts-expect-error.*$/mu, ""),
    );
    assertDiagnostics(compile, wrong, /Property 'snapshot' does not exist on type 'Failure'/u);
  });
});

await test("nested dependent Layers close their service requirements after admission", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = readFileSync(nodePath.join(root, "test/dependent-layer-case.mts"), "utf-8");
    const path = file("dependent-layer", code);
    const example = readme
      .split("extend the project-source declaration above with an edition-specific provider:")[1]
      ?.match(/\n```ts\n(?<recipe>[\s\S]*?)\n```/u)?.groups?.recipe;
    assert.ok(example !== undefined && example.length > 0);
    assertCompiles(
      compile,
      path,
      file("edition-provider", `${snippet("Provide a route-owned service")}\n${example}`),
    );
    const result = spawnSync(process.execPath, [path], { cwd: dir, encoding: "utf-8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      values: [
        ["7/7:2", null],
        [null, "8:ga"],
      ],
      events: ["catalog+7", "detail+2", "detail-2", "catalog-7", "catalog+8", "catalog-8"],
    });
    const wrong = file(
      "dependent-layer-negative",
      code.replaceAll(/^\/\/ @ts-expect-error.*$/gmu, ""),
    );
    assertDiagnostics(
      compile,
      wrong,
      /Type 'External' is not assignable to type 'never'/u,
      /Type '"Team"' is not assignable to type '"Archive"'/u,
      /Type 'Detail' is not assignable to type 'never'/u,
    );
  });
});

await test("the documented independent features keep the same local segment label and exact frame ownership", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Embed independent feature sections");
    const path = file("features", code);
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(result.stdout), {
      first: [
        { tag: "Matched", own: "Team 7", other: null },
        { tag: "Outside", host: "Team" },
      ],
      second: [
        { tag: "Outside", host: "Personal" },
        { tag: "Matched", own: "Personal 7", other: null },
      ],
      third: { tag: "Matched", own: "Personal 8", other: null },
      teamInactive: true,
    });
    const wrong = code.replace("atRoute(route, teamDetail)", "atRoute(route, personalDetail)");
    assert.notEqual(wrong, code);
    for (const exact of [true, false]) {
      const error = compile(file(`wrong-owner-${exact}`, wrong), exact);
      assert.notEqual(error.status, 0);
      assert.match(error.stdout + error.stderr, /property '_tag' has conflicting types/u);
    }
  });
});

await test("holdout: two native subsets with overlapping path shapes observe only the host's literal winner", async () => {
  const host = Route.union({
    Group: Route.make("/groups/:group/notes/:note", {
      params: { group: Schema.String, note: Schema.String },
    }),
    Aggregate: Route.make("/groups/all/notes/:note", { params: { note: Schema.Int } }),
  });
  const groupRoutes = host.subset(["Group"]);
  const aggregateRoutes = host.subset(["Aggregate"]);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exerciseRoute() {
        const router = yield* Router.Router;
        const groupReads: string[] = [];
        const aggregateReads: number[] = [];
        const groupReleases: string[] = [];
        const aggregateReleases: number[] = [];
        const group = define<typeof groupRoutes.Type>().root(
          "detail",
          (r) => r.params.group,
          (r) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                groupReads.push(r.params.group);
                return r.params.group;
              }),
              (v) => Effect.sync(() => groupReleases.push(v)),
            ),
        );
        const aggregate = define<typeof aggregateRoutes.Type>().root(
          "detail",
          (r) => String(r.params.note),
          (r) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                aggregateReads.push(r.params.note);
                return r.params.note;
              }),
              (v) => Effect.sync(() => aggregateReleases.push(v)),
            ),
        );
        const a = yield* shareRefreshableSection(groupRoutes, () => group);
        const b = yield* shareRefreshableSection(aggregateRoutes, () => aggregate);
        const qa = yield* watchSection(a);
        const qb = yield* watchSection(b);
        const first = yield* Queue.take(qa);
        const outside = yield* Queue.take(qb);
        assert.equal(first._tag, "Matched");
        assert.equal(outside._tag, "Outside");
        assert.equal(data(first.snapshot, group), "east");
        assert.equal(data(first.snapshot, aggregate), undefined);
        yield* router.navigate("/groups/all/notes/7");
        const next = yield* Queue.take(qa);
        const current = yield* Queue.take(qb);
        assert.equal(next._tag, "Outside");
        assert.equal(current._tag, "Matched");
        assert.equal(next.location.route._tag, "Aggregate");
        assert.equal(data(current.snapshot, aggregate), 7);
        assert.equal(data(current.snapshot, group), undefined);
        assert.deepEqual(
          [groupReads, groupReleases, aggregateReads, aggregateReleases],
          [["east"], ["east"], [7], []],
        );
        yield* router.back;
        const returned = yield* Queue.take(qa);
        const departed = yield* Queue.take(qb);
        assert.equal(returned._tag, "Matched");
        assert.equal(departed._tag, "Outside");
        assert.equal(data(returned.snapshot, group), "east");
        assert.equal(data(returned.snapshot, aggregate), undefined);
        assert.deepEqual(
          [groupReads, groupReleases, aggregateReads, aggregateReleases],
          [["east", "east"], ["east"], [7], [7]],
        );
      }),
    ).pipe(
      Effect.provide(Router.memory({ routes: host, url: "/groups/east/notes/7" })),
      Effect.timeout("3 seconds"),
    ),
  );
});

await test("nested rest routes retain their owner, honor literal siblings and use canonical suffixes", () => {
  coldConsumer(({ file, compile, dir }) => {
    const path = file(
      "splat",
      readFileSync(nodePath.join(root, "test", "splat-case.mts"), "utf-8"),
    );
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(
      result.stdout
        .trim()
        .split("\n")
        .map((line) => readOutput(line)),
      [
        {
          nested: false,
          root: "/project/7/files",
          canonical: "/project/7/files/%C3%89t%C3%A9/%E6%97%A5",
          reads: ["", "Été/日", "a/b", "a/b"],
          indexReads: ["7"],
          owners: ["7"],
          encodedSlash: "a/",
          terminalReprint: "/project/7/files/a",
          wrongSiblingTag: "Index",
          malformed: "None",
        },
        {
          nested: true,
          root: "/archive/west/docs",
          canonical: "/archive/west/docs/%E6%96%87%E6%9B%B8/%C3%89t%C3%A9",
          reads: ["", "文書/Été", "a/b", "a/b"],
          indexReads: ["west"],
          owners: ["west"],
          encodedSlash: "a/",
          terminalReprint: "/archive/west/docs/a",
          wrongSiblingTag: "Index",
          malformed: "None",
        },
      ],
    );
  });
});

await test("a discriminated codec-target pair prevents dynamic sibling printing mistakes", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = String.raw`
import {Route,Router} from "@effect/ui"
import {Schema} from "effect"
const context=Schema.optionalKey(Schema.Literals(["team","personal"]))
const host=Route.union({Report:Route.make("/project/:id/report",{params:{id:Schema.Int},search:{context,edition:Schema.Int}}),Audit:Route.make("/project/:id/audit",{params:{id:Schema.Int},search:{context,edition:Schema.Int}})})
const report=host.subset(["Report"]),audit=host.subset(["Audit"])
const target=report.Report({params:{id:7},search:{context:"team",edition:2}}),auditTarget=audit.Audit({params:{id:7},search:{edition:2}})
type Pair={kind:"report";codec:typeof report;target:typeof report.Type}|{kind:"audit";codec:typeof audit;target:typeof audit.Type}
const print=(pair:Pair)=>pair.kind==="report"?pair.codec.print(pair.target):pair.codec.print(pair.target)
const choose=(isAudit:boolean):Pair=>isAudit?{kind:"audit",codec:audit,target:auditTarget}:{kind:"report",codec:report,target}
const naive=<U extends Router.Routes>(codec:U,target:U["Type"])=>codec.print(target)
const codec=(isAudit:boolean)=>isAudit?audit:report
let rejected=false
try{naive(codec(true),target)}catch{rejected=true}
const library=Route.union({Entry:Route.make("/shelf/:name/entry",{params:{name:Schema.String},search:{lang:Schema.Literals(["ga","en"])}}),Summary:Route.make("/shelf/:name/summary",{params:{name:Schema.String}})})
const entry=library.subset(["Entry"]),summary=library.subset(["Summary"])
const book=entry.Entry({params:{name:"Été"},search:{lang:"ga"}}),overview=summary.Summary({params:{name:"Été"}})
type LibraryPair={kind:"entry";codec:typeof entry;target:typeof entry.Type}|{kind:"summary";codec:typeof summary;target:typeof summary.Type}
const libraryPrint=(p:LibraryPair)=>p.kind==="entry"?p.codec.print(p.target):p.codec.print(p.target)
const libraryChoose=(isSummary:boolean):LibraryPair=>isSummary?{kind:"summary",codec:summary,target:overview}:{kind:"entry",codec:entry,target:book}
const libraryCodec=(isSummary:boolean)=>isSummary?summary:entry
let holdoutRejected=false
try{naive(libraryCodec(true),book)}catch{holdoutRejected=true}
function bad(){
 // @ts-expect-error a report target cannot be paired with the audit codec
 print({kind:"audit",codec:audit,target})
 // @ts-expect-error required edition cannot be omitted
 report.Report({params:{id:7},search:{context:"team"}})
 // @ts-expect-error a shelf entry is not a summary
 libraryPrint({kind:"summary",codec:summary,target:book})
}
void bad
console.log(JSON.stringify({rejected,report:print(choose(false)),audit:print(choose(true)),holdoutRejected,entry:libraryPrint(libraryChoose(false)),summary:libraryPrint(libraryChoose(true))}))
`;
    const path = file("paired-codecs", code);
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(result.stdout), {
      rejected: true,
      report: "/project/7/report?context=team&edition=2",
      audit: "/project/7/audit?edition=2",
      holdoutRejected: true,
      entry: "/shelf/%C3%89t%C3%A9/entry?lang=ga",
      summary: "/shelf/%C3%89t%C3%A9/summary",
    });
  });
});

const anchors = (html: string) =>
  [...html.matchAll(/<a(?=\s|>)(?<attrs>[^>]*)>(?<label>[^<]*)<\/a>/gu)].map(({ groups }) => {
    const attrs = groups?.attrs;
    assert.notEqual(attrs, undefined);
    return {
      label: groups?.label,
      href: attrs?.match(/\shref="(?<href>[^"]*)"/u)?.groups?.href,
      current: attrs?.match(/\saria-current="(?<current>[^"]*)"/u)?.groups?.current ?? null,
    };
  });
const expectedLinks = (section: number, leaf: number) => [
  { label: "Project 41", href: "/projects/41", current: section === 41 ? "location" : null },
  { label: "Project 42", href: "/projects/42", current: section === 42 ? "location" : null },
  {
    label: "Edition 7",
    href: "/projects/41/report?edition=7",
    current: leaf === 7 ? "page" : null,
  },
  {
    label: "Edition 8",
    href: "/projects/41/report?edition=8",
    current: leaf === 8 ? "page" : null,
  },
];
await test("the documented native anchors distinguish exact report from containing project section", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Mark current navigation links");
    const path = file("links", code);
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    const documents = readDocuments(result.stdout);

    const checkLinks = (html: string, links: ReturnType<typeof expectedLinks>) => {
      assert.deepEqual(anchors(html), links);
      assert.match(html, /<nav(?=\s)[^>]*\saria-label="Project sections"/u);
      assert.match(html, /<nav(?=\s)[^>]*\saria-label="Report editions"/u);
      assert.equal((html.match(/<a\b/gu) ?? []).length, 4);
      assert.doesNotMatch(html, /<a\b[^>]*\b(?:onclick|role=|target=)/iu);
    };
    const states = [expectedLinks(41, 7), expectedLinks(41, 8), expectedLinks(42, 0)] as const;
    assert.equal(documents.length, states.length);
    for (const [index, links] of states.entries()) {
      const html = documents[index];
      assert.ok(html !== undefined && html.length > 0);
      checkLinks(html, links);
    }
    for (const name of ["href", "aria-current", "aria-label"]) {
      const missing = documents[0].replaceAll(` ${name}=`, ` data-${name}=`);
      assert.throws(() => {
        checkLinks(missing, states[0]);
      }, assert.AssertionError);
    }
    const wrong = code.replace(
      "routes.print(current) === routes.print(target)",
      "current._tag === target._tag",
    );
    assert.notEqual(wrong, code);
    const negative = runSuccessfully(dir, file("tag-only", wrong));
    assert.equal(
      anchors(readDocuments(negative.stdout)[0]).filter((a) => a.current === "page").length,
      2,
      "tag-only comparison must reveal two falsely current editions",
    );
  });
});

await test("the typed search retention example preserves only permitted filters and native history", () => {
  coldConsumer(({ file, compile, dir }) => {
    const documented = readme
      .split("\n### Carry selected search fields between routes\n")[1]
      ?.match(/\n```ts\n(?<recipe>[\s\S]*?)\n```/u)?.groups?.recipe;
    assert.ok(documented !== undefined && documented.length > 0);
    const excerpt = file("documented-retention", documented);
    const code = readFileSync(nodePath.join(root, "test", "search-retention-case.mts"), "utf-8");
    const path = file("retain-search", code);
    const wrong = code.replace(
      "filter: from.search.filter, edition }",
      "filter: from.search.filter, edition: from.search.edition }",
    );
    assert.notEqual(wrong, code);
    const stale = file("stale-edition", wrong);
    assertCompiles(compile, excerpt, path, stale);
    const run = (candidate: string) =>
      spawnSync(process.execPath, [candidate], { cwd: dir, encoding: "utf-8", timeout: 5000 });
    const printed = run(excerpt);
    assert.equal(printed.status, 0, printed.stdout + printed.stderr);
    assert.equal(printed.stdout.trim(), "/project/7/report/A?filter=open&edition=2");
    const result = run(path);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(
      result.stdout
        .trim()
        .split("\n")
        .map((line) => readOutput(line)),
      [
        {
          canonical: "/project/7/report/A?filter=open&edition=2",
          defaultCanonical: "/project/7/report/B?edition=3",
          back: "/project/7/list?edition=9",
          reads: ["A:2", "B:3"],
          invalid: "NotFound",
        },
        {
          holdout: "/archive/%C3%89t%C3%A9/entry/new?language=ga&revision=4",
          default: "/archive/%C3%89t%C3%A9/entry/new?revision=4",
          back: "/archive/%C3%89t%C3%A9?language=ga&draft=old",
          malformed: "NotFound",
        },
      ],
    );
    assertMismatch(
      run(stale),
      { filter: "open", edition: 9, panel: "main" },
      { filter: "open", edition: 2, panel: "main" },
    );
  });
});

await test("holdout: base-prefixed archive links compare normalized search and the decoded shelf key", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = String.raw`
import {Route} from "@effect/ui"
import {Html,HtmlServer} from "@effect/ui/html"
import {Effect,Option,Schema,SchemaGetter} from "effect"
import {atRoute,define} from "effect-ui-route-tree"
import {withRouteResult} from "effect-ui-route-tree/server"
const language=Schema.Literals(["en","EN","ga","GA"]).pipe(Schema.decodeTo(Schema.Literals(["en","ga"]),{
 decode:SchemaGetter.transform(v=>v==="en"||v==="EN"?"en":"ga"),encode:SchemaGetter.transform(v=>v)
}))
const params={shelf:Schema.String}
const routes=Route.union({Shelf:Route.make("/shelves/:shelf",{params}),Events:Route.make("/shelves/:shelf/events",{params,search:{language}})})
routes.setBase("/library/")
type Location=typeof routes.Type
const d=define<Location>(),owner=d.root("shelf",r=>r.params.shelf,()=>Effect.void)
const child=define<typeof routes.cases.Events.Type>().fromDeps(owner,"events",{deps:r=>r.search.language,load:Effect.succeed})
const select=routes.match({Shelf:r=>atRoute(r,owner),Events:r=>atRoute(r,child)})
function bad(){
 // @ts-expect-error a link is constructed from decoded search, not its raw alias
 return routes.Events({params:{shelf:"Été"},search:{language:"GA"}})
}
void bad
const Nav=Html.component({name:"ArchiveNav",props:Schema.Struct({current:routes}),model:Schema.Struct({}),message:Schema.Never}).make({init:()=>({}),update:$=>$.model,view:h=>{
 const {current}=h.props
 const link=(label:string,target:Location,section=false)=>{
  const marker=routes.print(current)===routes.print(target)?"page":section&&current.params.shelf===target.params.shelf?"location":undefined
  const a=h.a.attr("href",routes.print(target))
  return (marker?a.attr("aria-current",marker):a).children(label)
 }
 return h.div(h.nav.attr("aria-label","Shelves").children(link("Summer",routes.Shelf({params:{shelf:"Été"}}),true),link("Winter",routes.Shelf({params:{shelf:"Winter"}}),true)),
 h.nav.attr("aria-label","Event languages").children(link("Irish",routes.Events({params:{shelf:"Été"},search:{language:"ga"}})),link("English",routes.Events({params:{shelf:"Été"},search:{language:"en"}}))))
}})
const addresses=["/library/shelves/%C3%89t%C3%A9/events?language=GA","/library/shelves/Winter/events?language=ga"]
const html=await Effect.runPromise(Effect.forEach(addresses,address=>withRouteResult(Option.getOrThrow(routes.parse(address)),select,{timeout:500},r=>r._tag==="Ready"
 ?HtmlServer.renderToHtml(Nav,{current:r.snapshot.location}).pipe(Effect.map(x=>x.html)):Effect.die(new Error(r._tag)))))
console.log(JSON.stringify(html))
`;
    const path = file("archive-links", code);
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    const [summer, winter] = readDocuments(result.stdout).map(anchors);
    assert.ok(summer);
    assert.deepEqual(summer, [
      { label: "Summer", href: "/library/shelves/%C3%89t%C3%A9", current: "location" },
      { label: "Winter", href: "/library/shelves/Winter", current: null },
      {
        label: "Irish",
        href: "/library/shelves/%C3%89t%C3%A9/events?language=ga",
        current: "page",
      },
      {
        label: "English",
        href: "/library/shelves/%C3%89t%C3%A9/events?language=en",
        current: null,
      },
    ]);
    assert.deepEqual(
      winter,
      summer.map((a) => ({ ...a, current: a.label === "Winter" ? "location" : null })),
    );
  });
});

await test("the documented route-owned service is retained across child links and disposed across owner changes", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Provide a route-owned service");
    const path = file("provider", code);
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(result.stdout), {
      activity: "Project 41 edition 7",
      review: "Project 41 review ga",
      other: "Project 42 review ga",
      providerAdmitted: true,
      opened: [41, 42],
      closed: [41, 42],
    });
    const misplaced = code.replace('fromDeps(source, "review"', 'fromDeps(undefined, "review"');
    assert.notEqual(misplaced, code);
    for (const exact of [true, false]) {
      const rejected = compile(file(`misplaced-${exact}`, misplaced), exact);
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stdout + rejected.stderr, /ProjectSource/u);
    }
  });
});

await test("holdout: request-scoped providers build separately even when both requests select the same layer", async () => {
  const Source = Context.Service<number>("readme/ArchiveSource");
  let next = 0;
  const releases: number[] = [];
  const shared = Layer.effect(
    Source,
    Effect.acquireRelease(
      Effect.sync(() => {
        next += 1;
        return next;
      }),
      (id) => Effect.sync(() => releases.push(id)),
    ),
  );
  const d = define<{ readonly id: string }>();
  const owner = d.provide(undefined, "archive", { deps: (r) => r.id, layer: () => shared });
  const child = d.child(
    owner,
    "report",
    () => "report",
    () => Source.useSync((id) => id),
  );
  const request = (id: string) =>
    withRouteResult(
      { id },
      () => child,
      { timeout: 500 },
      (result) =>
        Effect.sync(() => {
          assert.equal(result._tag, "Ready");
          assert.ok(Option.isSome(matchFrame(result.snapshot, owner)));
          assert.equal(data(result.snapshot, owner), undefined);
          return Option.getOrThrow(Option.fromNullishOr(data(result.snapshot, child)));
        }),
    );
  const values = await Effect.runPromise(
    Effect.all([request("A"), request("B")], { concurrency: 2 }),
  );
  assert.deepEqual(
    values.toSorted((a, b) => a - b),
    [1, 2],
  );
  assert.deepEqual(
    releases.toSorted((a, b) => a - b),
    [1, 2],
  );
});

await test("the documented server recipe keeps a borrowed handle alive through body consumption", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Render inside a request scope");
    const path = file("server", code);
    const escaped = code
      .replace("return yield* Stream.runCollect(body)", "return body")
      .replace("streamed: yield* streamed", "streamed: yield* Stream.runCollect(yield* streamed)");
    assert.notEqual(escaped, code);
    const misuse = file("escaped", escaped);
    assertCompiles(compile, path, misuse);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(result.stdout), {
      buffered: "Report A",
      streamed: ["Report B"],
      releases: ["A", "B"],
    });
    const rejected = spawnSync(process.execPath, [misuse], {
      cwd: dir,
      encoding: "utf-8",
      timeout: 5000,
    });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /Report handle is closed/u);
  });
});

await test("the Web response body owns its route scope until cancel, EOF, producer failure or abort", () => {
  coldConsumer(({ file, compile, dir }) => {
    const path = file(
      "webstream",
      readFileSync(nodePath.join(root, "test", "webstream-case.mts"), "utf-8"),
    );
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(result.stdout), {
      opened: ["A", "B", "C", "D", "E"],
      closed: ["A", "B", "C", "D", "E"],
      chunks: ["A:1", "B:1", "B:2", "C:1", "D:1"],
      failure: "Error: producer failed",
      misuse: "Error: Closed handle",
    });
  });
});

await test("the Describe a branch recipe reloads the keyed child, retains the project and preserves admission", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Describe a branch");
    const probe = readFileSync(nodePath.join(root, "test/describe-branch-probe.txt"), "utf-8");
    const path = file("describe", `${code}\n${probe}`);
    const constant = code.replace(
      /\.fromDeps\(project, "activity", \{[\s\S]*?\n\}\)/u,
      '.child(project, "activity", () => "", (route, downloadUrl) => Effect.succeed({ line: route.params.line, downloadUrl }))',
    );
    assert.notEqual(constant, code, "the constant-key control must replace the child definition");
    const stalePath = file("describe-constant-key", `${constant}\n${probe}`);
    const holdout = file(
      "survey-holdout",
      readFileSync(nodePath.join(root, "test/describe-branch-holdout.mts"), "utf-8"),
    );
    assertCompiles(compile, path, stalePath, holdout);
    const result = runSuccessfully(dir, path);
    const observed = readOutput(result.stdout);
    assert.deepEqual(observed, {
      href: "/projects/41/activity/1",
      visited: [
        "/projects/41/activity/1",
        "/projects/41/activity/2",
        "/projects/41",
        "/projects/41/activity/2",
        "/projects/42/activity/2",
      ],
      lines: [1, 2, null, 2, 2],
      shared: true,
      downloadWhileRetained: "41",
      released: true,
      newDownload: "42",
      denial: "Forbidden",
      owner: "project",
      noParent: true,
      noChild: true,
    });
    const stale = runSuccessfully(dir, stalePath);
    assert.deepEqual(JSON.parse(stale.stdout), { ...observed, lines: [1, 1, null, 2, 2] });
    const wrongParent = code.replace(
      "load: (line, downloadUrl) =>",
      "load: (line, downloadUrl: number) =>",
    );
    assert.notEqual(wrongParent, code, "the type control must annotate the parent value");
    const wrongParentPath = file("describe-wrong-parent", wrongParent);
    assertDiagnostics(
      compile,
      wrongParentPath,
      /Type 'string' is not assignable to type 'number'/u,
    );
    const misuse = code.replace(
      /const select = routes\.match\(\{[\s\S]*?\}\)/u,
      'const select = (route: typeof routes.Type) => atRoute(route, route._tag === "Activity" ? activity : project)',
    );
    assert.notEqual(misuse, code, "the negative must replace the documented selector");
    const wrong = file("describe-uncorrelated", misuse);
    assertDiagnostics(
      compile,
      wrong,
      /TS2345/u,
      /Type '"Project"' is not assignable to type '"Activity"'/u,
    );
    const checked = runSuccessfully(dir, holdout);
    assert.deepEqual(
      Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ events: Schema.Array(Schema.String) })),
      )(checked.stdout).events,
      [
        "guard:Été",
        "open:Été",
        "read:Été:7:deep",
        "close:Été",
        "guard:closed",
        "guard:Été",
        "open:Été",
        "close:Été",
      ],
    );
  });
});

await test("the documented scoped recovery recipe runs and a RouteIssue is not a RetryTicket", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Recover a failed nested loader");
    const path = file("recover", code);
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(result.stdout), {
      failure: "Unavailable",
      owner: "activity",
      projectWhileFailed: "Project 41",
      receipt: "Ready",
      activity: "Activity for Project 41",
      parentReads: 1,
      activityReads: 2,
      stale: "Rejected",
    });
    const misuse = code.replace("section.refresh(failed.retry,", "section.refresh(failed.issue,");
    assert.notEqual(misuse, code, "the misuse must actually alter the recipe");
    const rejected = compile(file("misuse", misuse));
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stdout + rejected.stderr, /TS2345/u);
  });
});

await test("mixed leaf failures select a retry ticket for the current visit and keep independent notes loaded", () => {
  coldConsumer(({ file, compile, dir }) => {
    const path = file(
      "leaf-repair",
      readFileSync(nodePath.join(root, "test", "leaf-repair-case.mts"), "utf-8"),
    );
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    const cases = result.stdout
      .trim()
      .split("\n")
      .map((line) => readOutput(line));
    assert.equal(cases.length, 2);
    for (const [i, outcome] of cases.entries()) {
      const [id, missing, repaired] = i === 0 ? ["7", "0", "1"] : ["west", "missing", "repair"];
      assert.deepEqual(outcome, {
        nested: i === 1,
        missingView: { parent: `Owner ${id}`, record: null, retry: false },
        failedView: { parent: `Owner ${id}`, record: null, retry: true },
        repairedView: { parent: `Owner ${id}`, record: `Record ${repaired}`, retry: false },
        reads: [missing, repaired, repaired, repaired],
        parentReads: [id],
        siblingReads: [id],
        stale: "Rejected",
        idRefresh: "Ready",
      });
    }
  });
});

await test("holdout: retrying a failed ancestor admits its descendant only after recovery", async () => {
  const routes = Route.union({ Detail: Route.make("/detail") });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exerciseRoute() {
        const d = define<typeof routes.Type>();

        let childReads = 0;
        let parentReads = 0;
        const parent = d.root(
          "parent",
          () => "",
          () =>
            Effect.suspend(() =>
              (parentReads += 1) === 1
                ? Effect.fail(unavailable("Temporarily unavailable"))
                : Effect.succeed("record"),
            ),
        );
        const child = d.child(
          parent,
          "child",
          () => "",
          () =>
            Effect.sync(() => {
              childReads += 1;
              return childReads;
            }),
        );
        const section = yield* shareRefreshableSection(routes, () => child);
        const out = yield* watchSection(section, true);
        const failedEvent = yield* Queue.take(out);
        assert.equal(failedEvent._tag, "Matched");
        const failed = failedEvent.snapshot.boundary;
        assert.equal(failed._tag, "Failed");
        assert.equal(failed.segment, "parent");
        assert.deepEqual([parentReads, childReads], [1, 0]);
        assert.equal(yield* section.refresh(failed.retry, { timeout: 500 }), "Ready");
        const recovered = yield* Queue.take(out);
        assert.equal(recovered._tag, "Matched");
        assert.equal(recovered.snapshot.boundary._tag, "Ready");
        assert.deepEqual([parentReads, childReads], [2, 1]);
      }),
    ).pipe(Effect.provide(Router.memory({ routes, url: "/detail" })), Effect.timeout("2 seconds")),
  );
});

await test("the missing nested record recipe keeps its shell and routes unmatched or invalid URLs to the host", () => {
  coldConsumer(({ file, compile, dir }) => {
    const path = file("missing", snippet("Show a missing nested record"));
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(result.stdout), {
      missing: { view: "MissingReport", parent: "Project 41", retry: false, back: "/projects/41" },
      unmatched: { view: "NotFound" },
      malformed: { view: "NotFound" },
    });
  });
});

await test("holdout: a missing archive entry retains its shelf but leaves the section on a native catch-all", async () => {
  const host = Route.union({
    Shelf: Route.make("/shelf/:shelf", { params: { shelf: Schema.String } }),
    Entry: Route.make("/shelf/:shelf/entry/:entry", {
      params: { shelf: Schema.String, entry: Schema.String },
      search: { lang: Schema.Literals(["ga", "en"]) },
    }),
    NotFound: Route.make("/*"),
  });
  const feature = host.subset(["Shelf", "Entry"]);
  const reads: string[] = [];
  const shelf = define<typeof feature.Type>().fromDeps(undefined, "shelf", {
    deps: (r) => r.params.shelf,
    load: (s) => Effect.succeed(s),
  });
  const entry = define<typeof feature.cases.Entry.Type>().fromDeps(shelf, "entry", {
    deps: (r) => r.params.entry,
    load: (k) =>
      Effect.suspend(() => {
        reads.push(k);
        return k === "present" ? Effect.succeed(k) : Effect.fail(notFound("Missing entry"));
      }),
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exerciseRoute() {
        const router = yield* Router.Router;

        const section = yield* shareRefreshableSection(
          feature,
          feature.match({ Shelf: (r) => atRoute(r, shelf), Entry: (r) => atRoute(r, entry) }),
        );
        const events = yield* watchSection(section, true);
        const missing = yield* Queue.take(events);
        assert.equal(missing._tag, "Matched");
        assert.equal(missing.snapshot.boundary._tag, "Failed");
        assert.equal(missing.snapshot.boundary.segment, "entry");
        assert.equal(missing.snapshot.boundary.issue._tag, "NotFound");
        assert.equal(data(missing.snapshot, shelf), "west");
        assert.equal(data(missing.snapshot, entry), undefined);
        yield* router.navigate("/shelf/west/entry/present?lang=fr");
        const malformed = yield* Queue.take(events);
        assert.equal(malformed._tag, "Outside");
        assert.equal(malformed.location.route._tag, "NotFound");
        assert.deepEqual(reads, ["absent"]);
        yield* router.navigate("/shelf/west/entry/present?lang=ga");
        const ready = yield* Queue.take(events);
        assert.equal(ready._tag, "Matched");
        assert.equal(data(ready.snapshot, entry), "present");
        assert.deepEqual(reads, ["absent", "present"]);
      }),
    ).pipe(
      Effect.provide(Router.memory({ routes: host, url: "/shelf/west/entry/absent?lang=en" })),
      Effect.timeout("3 seconds"),
    ),
  );
});

await test("snapshot metadata follows only presentable nested frames and rejects response-driven titles", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = readFileSync(nodePath.join(root, "test", "snapshot-meta-case.mts"), "utf-8");
    const path = file("metadata", code);
    assertCompiles(compile, path);
    const run = (candidate: string) =>
      spawnSync(process.execPath, [candidate], { cwd: dir, encoding: "utf-8", timeout: 5000 });
    const result = run(path);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const decodeMetadata = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          winner: Schema.Unknown,
          missing: Schema.Unknown,
          denied: Schema.Unknown,
          negative: Schema.Unknown,
        }),
      ),
    );
    const outcomes = result.stdout
      .trim()
      .split("\n")
      .map((line) => decodeMetadata(line));

    assert.equal(outcomes.length, 2);
    for (const [i, outcome] of outcomes.entries()) {
      const owner = i === 0 ? "Owner 7" : "Owner west";
      const canonical = i === 0 ? "/project/7" : "/shelf/west";
      assert.deepEqual(outcome.winner, {
        crumbs: [owner, "winner"],
        title: `winner · ${owner}`,
        canonical,
      });
      assert.deepEqual(outcome.missing, {
        crumbs: [owner, "Missing record"],
        title: `Missing record · ${owner}`,
        canonical,
      });
      assert.deepEqual(outcome.denied, { crumbs: [] });
      assert.deepEqual(outcome.negative, ["slow"]);
    }
    const stale = code.replace("negative.push(title)", "meta.push(title)");
    assert.notEqual(stale, code);
    const bad = run(file("stale", stale));
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /slow/u);
  });
});

await test("the search correction recipe narrows before I/O and keys by record and edition", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Offer a search correction view");
    const path = file("search-correction", code);
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(result.stdout), {
      views: [
        { _tag: "Report", title: "Report 7, edition 2" },
        { _tag: "Report", title: "Report 8, edition 2" },
        { _tag: "InvalidSearch" },
        { _tag: "InvalidSearch" },
        "NotFound",
        "NotFound",
      ],
      reads: ["Report 7, edition 2", "Report 8, edition 2"],
    });
    const misuse = code.replace("readReport(id, edition)", "readReport(id, String(edition))");
    assert.notEqual(misuse, code);
    for (const exact of [true, false]) {
      const rejected = compile(file(`wrong-edition-${exact}`, misuse), exact);
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stdout + rejected.stderr, /TS2345/u);
    }
  });
});

await test("holdout: an optional enum keeps the native archive route and never reads an invalid language", async () => {
  const host = Route.union({
    Entry: Route.make("/archive/:shelf", {
      params: { shelf: Schema.String },
      search: { language: Schema.optionalKey(Schema.Literals(["ga", "en"])) },
    }),
    NotFound: Route.make("/*"),
  });
  const feature = host.subset(["Entry"]);
  const reads: string[] = [];
  const entry = define<typeof feature.Type>().fromDeps(undefined, "entry", {
    deps: (r) => ({ shelf: r.params.shelf, language: r.search.language ?? null }),
    load: ({ shelf, language }) =>
      language === null
        ? Effect.succeed("InvalidSearch")
        : Effect.sync(() => {
            reads.push(`${shelf}:${language}`);
            return `${shelf}:${language}`;
          }),
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exerciseRoute() {
        const router = yield* Router.Router;

        const section = yield* shareRefreshableSection(feature, (r) => atRoute(r, entry));
        const events = yield* watchSection(section);
        const readSelection = () =>
          Queue.take(events).pipe(
            Effect.map((e) =>
              e._tag === "Outside" ? e.location.route._tag : data(e.snapshot, entry),
            ),
          );
        assert.equal(yield* readSelection(), "west:ga");
        yield* router.navigate("/archive/west?language=fr");
        assert.equal(yield* readSelection(), "InvalidSearch");
        yield* router.navigate("/archive/west?language=en");
        assert.equal(yield* readSelection(), "west:en");
        yield* router.navigate("/archive/west?language=%ZZ");
        assert.equal(yield* readSelection(), "NotFound");
        assert.deepEqual(reads, ["west:ga", "west:en"]);
      }),
    ).pipe(
      Effect.provide(Router.memory({ routes: host, url: "/archive/west?language=ga" })),
      Effect.timeout("3 seconds"),
    ),
  );
});

await test("the documented blocked navigation recipe resumes only after confirmation, without a force option", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Resume a blocked navigation");
    const path = file("resume", code);
    assertCompiles(compile, path);
    const result = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(result.stdout), {
      blocked: "blocked",
      unchanged: true,
      whileBlocked: { editorReads: 1, editorReleases: 0, reviewReads: 0 },
      resumed: "navigated",
      newVisit: true,
      receipt: "Ready",
      editorReads: 1,
      editorReleases: 1,
      reviewReads: 1,
    });
    const misuse = code.replace(
      "router.navigate(destination)",
      "router.navigate(destination, { force: true })",
    );
    assert.notEqual(misuse, code);
    const rejected = compile(file("force", misuse));
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stdout + rejected.stderr, /TS2353/u);
    assert.match(rejected.stdout + rejected.stderr, /force/u);
    const stale = code.replace(
      "if (router.location().seq !== proposal.from",
      "editRevision++\n  if (router.location().seq !== proposal.from",
    );
    assert.notEqual(stale, code);
    const staleResult = runSuccessfully(dir, file("stale", stale));
    assert.deepEqual(JSON.parse(staleResult.stdout), {
      status: "Stale",
      editorReads: 1,
      editorReleases: 0,
      reviewReads: 0,
    });
  });
});

await test("holdout: releasing one editor block does not bypass a second owner or acknowledge the target visit", async () => {
  const routes = Route.union({ A: Route.make("/a"), B: Route.make("/b") });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exerciseRoute() {
        const router = yield* Router.Router;
        const owner = yield* Effect.scope;

        const d = define<typeof routes.Type>();
        let aReads = 0;
        let bReads = 0;
        let releases = 0;
        const a = d.root(
          "a",
          () => "",
          () =>
            Effect.acquireRelease(
              Effect.sync(() => {
                aReads += 1;
                return aReads;
              }),
              () =>
                Effect.sync(() => {
                  releases += 1;
                  return releases;
                }),
            ),
        );
        const b = d.root(
          "b",
          () => "",
          () =>
            Effect.sync(() => {
              bReads += 1;
              return bReads;
            }),
        );
        const section = yield* shareRefreshableSection(routes, (r) => (r._tag === "A" ? a : b));
        const out = yield* watchSection(section);
        const visit = Effect.gen(function* nextVisit() {
          const event = yield* Queue.take(out);
          assert.equal(event._tag, "Matched");
          return event.snapshot.location._tag;
        });
        assert.equal(yield* visit, "A");
        const editorVisit = router.location().seq;
        const left = yield* Scope.fork(owner);
        const right = yield* Scope.fork(owner);
        yield* Scope.provide(router.block("editor"), left);
        yield* Scope.provide(router.block("dialog"), right);
        assert.equal(yield* router.push(routes.B()), "blocked");
        yield* Scope.close(left, Exit.void);
        assert.equal(yield* router.push(routes.B()), "blocked");
        assert.equal(router.location().seq, editorVisit);

        assert.equal(yield* section.awaitVisit(editorVisit, { timeout: 500 }), "Ready");
        assert.deepEqual([aReads, bReads, releases], [1, 0, 0]);
        yield* Scope.close(right, Exit.void);
        assert.equal(yield* router.push(routes.B()), "navigated");
        const committed = router.location().seq;
        assert.notEqual(committed, editorVisit);
        assert.equal(yield* section.awaitVisit(committed, { timeout: 500 }), "Ready");
        assert.equal(yield* visit, "B");
        assert.deepEqual([aReads, bReads, releases], [1, 1, 1]);
      }),
    ).pipe(Effect.provide(Router.memory({ routes, url: "/a" })), Effect.timeout("2 seconds")),
  );
});

await test("the dirty editor presentation recipe preserves record identity and rejects an identity patch", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Change presentation search while an editor is dirty");
    const path = file("panel", code);
    const wider = code.replace(
      'const changed = yield* changePanel(router, initial, { panel: "notes" })',
      'const wider: Edit["search"] = {panel: "notes", edition: 2}\n  const changed = yield* changePanel(router, initial, wider)',
    );
    assert.notEqual(wider, code);
    const widened = file("wider", wider);
    assertCompiles(compile, path, widened);
    const run = (candidate: string) =>
      spawnSync(process.execPath, [candidate], { cwd: dir, encoding: "utf-8", timeout: 5000 });
    const result = run(path);
    const expected = {
      changed: "navigated",
      other: "blocked",
      panel: "notes",
      edition: 1,
      record: "7:1",
      reads: ["7:1"],
    };
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected);
    const wrong = code.replace(
      'initial, { panel: "notes" }',
      'initial, {panel: "notes", edition: 2}',
    );
    assert.notEqual(wrong, code);
    for (const exact of [true, false]) {
      const error = compile(file(`identity-patch-${exact}`, wrong), exact);
      assert.notEqual(error.status, 0);
      assert.match(error.stdout + error.stderr, /edition/u);
    }
    const safe = run(widened);
    assert.equal(safe.status, 0, safe.stdout + safe.stderr);
    assert.deepEqual(JSON.parse(safe.stdout), expected);
    const unsafe = run(
      file(
        "unsafe-forward",
        wider.replace("{ panel: patch.panel }, { history:", "patch, { history:"),
      ),
    );
    assert.equal(unsafe.status, 0, unsafe.stdout + unsafe.stderr);
    assert.equal(
      Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ edition: Schema.Number })))(
        unsafe.stdout,
      ).edition,
      2,
    );
  });
});

await test("holdout: a nested shelf editor's panel patch leaves its language identity and parent intact", async () => {
  const routes = Route.union({
    Edit: Route.make("/shelf/:shelf/edit", {
      params: { shelf: Schema.String },
      search: {
        language: Schema.Literals(["ga", "en"]),
        panel: Schema.Literals(["main", "notes"]),
      },
    }),
  });
  const reads: string[] = [];
  const owners: string[] = [];
  const d = define<typeof routes.Type>();
  const parent = d.fromDeps(undefined, "shelf", {
    deps: (r) => r.params.shelf,
    load: (shelf) => Effect.sync(() => owners.push(shelf)),
  });
  const editor = d.fromDeps(parent, "entry", {
    deps: (r) => r.search.language,
    load: (language) =>
      Effect.sync(() => {
        reads.push(language);
        return language;
      }),
  });
  const initial = routes.Edit({
    params: { shelf: "west" },
    search: { language: "ga", panel: "main" },
  });
  const history = Router.memoryHistory(routes.print(initial));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exerciseRoute() {
        const router = yield* Router.Router;

        const section = yield* shareRefreshableSection(routes, (r) => atRoute(r, editor));
        const events = yield* watchSection(section);
        const visit = Effect.gen(function* nextVisit() {
          const event = yield* Queue.take(events);
          assert.equal(event._tag, "Matched");
          return event.snapshot;
        });
        yield* visit;
        yield* router.block("shelf-draft");
        const patch = { panel: "notes", language: "en" } as const;
        assert.equal(
          yield* router.patchSearch(initial, { panel: patch.panel }, { history: "push" }),
          "navigated",
        );
        const next = yield* visit;
        assert.equal(data(next, editor), "ga");
        assert.equal(next.location.search.panel, "notes");
        assert.equal(
          yield* router.push(
            routes.Edit({ params: { shelf: "east" }, search: { language: "ga", panel: "notes" } }),
          ),
          "blocked",
        );
        history.go(-1);
        assert.equal((yield* visit).location.search.panel, "main");
        assert.deepEqual(reads, ["ga"]);
        assert.deepEqual(owners, ["west"]);
      }),
    ).pipe(Effect.provide(Router.memory({ routes, history })), Effect.timeout("3 seconds")),
  );
});

const boundaryPrimary = String.raw`
import {Route,Router} from "@effect/ui"
import {Deferred,Effect,Option,Queue,Stream} from "effect"
import {data,define,matchFrame} from "effect-ui-route-tree"
import {shareRefreshableSection} from "effect-ui-route-tree/effect-ui"
const routes=Route.union({Detail:Route.make("/projects/:id/report",{params:{id:Schema.Int}})})
const result=await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
 const ready=yield* Queue.unbounded<ObservedSnapshot<typeof routes.Type>>(),permit=yield* Deferred.make<void>()
 const d=define<typeof routes.Type>();let parentReads=0,detailReads=0
 const parent=d.fromDeps(undefined,"project",{deps:r=>r.params.id,load:id=>Effect.sync(()=>{parentReads++;return "Project "+id})})
 const permission=d.child(parent,"permission",()=>"",()=>Effect.void)
 const detail=d.child(permission,"detail",()=>"",()=>Effect.gen(function*(){
  if(++detailReads===1){yield* Deferred.await(permit);return yield* Effect.fail(RetryableRead.make({_tag:"Unavailable",reason:"ReadBusy",message:"Read unavailable"}))}
  return "Report 41"
 }))
 const section=yield* shareRefreshableSection(routes,()=>detail)
 yield* section.changes.pipe(Stream.runForEach(e=>e._tag==="Matched"?Queue.offer(ready,e.snapshot):Effect.void),Effect.forkScoped({startImmediately:true}))
 const next=(test:(s:ObservedSnapshot<typeof routes.Type>)=>boolean)=>Effect.gen(function*(){while(true){const s=yield* Queue.take(ready);if(test(s))return s}})
 const pending=yield* next(s=>s.boundary._tag==="Pending"&&s.boundary.segment===detail.id)
 const pendingView=boundaryView(pending.boundary,detail.id)
 const owner=data(pending,parent),guardAdmitted=Option.isSome(matchFrame(pending,permission))
 yield* Deferred.succeed(permit,undefined)
 const failure=yield* next(s=>s.boundary._tag==="Failed"),failedView=boundaryView(failure.boundary,detail.id)
 if(failedView._tag!=="Retryable")throw new Error("Expected detail Retry")
 const receipt=yield* section.refresh(failedView.retry,{timeout:500})
 const settled=yield* next(s=>s.boundary._tag==="Ready")
 return {pending:pendingView,owner,guardAdmitted,failed:{tag:failedView._tag,segment:failedView.segment,message:failedView.message},
  parentWhileFailed:data(failure,parent),receipt,value:data(settled,detail),parentReads,detailReads,
  stale:yield* section.refresh(failedView.retry,{timeout:500})}
})).pipe(Effect.provide(Router.memory({routes,url:"/projects/41/report"})),Effect.timeout("3 seconds")))
console.log(JSON.stringify(result))
`;

const boundaryHoldout = String.raw`
import {Route,Router} from "@effect/ui"
import {Effect,Option,Queue,Stream} from "effect"
import {data,define,matchFrame,unavailable} from "effect-ui-route-tree"
import {shareRefreshableSection} from "effect-ui-route-tree/effect-ui"
const routes=Route.union({Detail:Route.make("/archive/:shelf/:edition/events",{params:{shelf:Schema.String,edition:Schema.Int},search:{lang:Schema.Literals(["en","ga"])}})})
const result=await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
 const router=yield* Router.Router,events=yield* Queue.unbounded<ObservedSnapshot<typeof routes.Type>>()
 const d=define<typeof routes.Type>();let reads=0,parentReads=0
 const parent=d.fromDeps(undefined,"collection",{deps:r=>r.params.shelf,load:shelf=>Effect.sync(()=>{parentReads++;return shelf})})
 const permission=d.child(parent,"permission",r=>r.search.lang,()=>Effect.void,{beforeLoad:r=>r.search.lang==="en"
  ?Effect.fail(RetryableRead.make({_tag:"Unavailable",reason:"ReadBusy",message:"Check unavailable"})):Effect.void})
 const detail=d.child(permission,"event",()=>"",()=>Effect.suspend(()=>{reads++;return Effect.fail(unavailable("Unclassified failure"))}))
 const section=yield* shareRefreshableSection(routes,()=>detail)
 yield* section.changes.pipe(Stream.filter(e=>e._tag==="Matched"&&e.snapshot.boundary._tag!=="Pending"),
  Stream.runForEach(e=>e._tag==="Matched"?Queue.offer(events,e.snapshot):Effect.void),Effect.forkScoped({startImmediately:true}))
 const summary=(s:ObservedSnapshot<typeof routes.Type>)=>{
  if(s.boundary._tag!=="Failed")throw new Error("Expected problem")
  const view=boundaryView(s.boundary,detail.id)
  return {tag:view._tag,segment:s.boundary.segment,issue:s.boundary.issue._tag,owner:data(s,parent),
   permission:Option.isSome(matchFrame(s,permission)),reads}
 }
 const guardFailure=summary(yield* Queue.take(events))
 yield* router.navigate("/archive/%C3%89t%C3%A9/7/events?lang=ga")
 return {guardFailure,genericFailure:summary(yield* Queue.take(events)),parentReads}
})).pipe(Effect.provide(Router.memory({routes,url:"/archive/%C3%89t%C3%A9/7/events?lang=en"})),Effect.timeout("3 seconds")))
console.log(JSON.stringify(result))
`;

await test("before: the core Boundary type does not carry an observed Retry ticket", () => {
  coldConsumer(({ file, compile }) => {
    const baseline = file(
      "core-boundary",
      `import type {Boundary} from "effect-ui-route-tree"\nexport const help=(b:Boundary)=>b._tag==="Failed"?b.retry:undefined`,
    );
    assertDiagnostics(compile, baseline, /TS2339/u, /retry/u);
  });
});

await test("primary: documented typed boundary helper selects a pending detail and dispatches its exact Retry", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Render the owning pending or failure boundary");
    const path = file("detail-recovery", `${code}\n${boundaryPrimary}`);
    assertCompiles(compile, path);
    const run = runSuccessfully(dir, path);
    assert.deepEqual(JSON.parse(run.stdout), {
      pending: { _tag: "Pending", segment: "detail", indicator: "shown" },
      owner: "Project 41",
      guardAdmitted: true,
      failed: { tag: "Retryable", segment: "detail", message: "Read unavailable" },
      parentWhileFailed: "Project 41",
      receipt: "Ready",
      value: "Report 41",
      parentReads: 1,
      detailReads: 2,
      stale: "Rejected",
    });
  });
});

await test("holdout: an ancestor's matching reason and a generic child Unavailable do not qualify for local Retry", () => {
  coldConsumer(({ file, compile, dir }) => {
    const code = snippet("Render the owning pending or failure boundary");
    const noOwner = code.replace(
      "boundary.segment === detailId && isRetryableRead(boundary.issue)",
      "isRetryableRead(boundary.issue)",
    );
    assert.notEqual(noOwner, code);
    const tagOnly = code.replace(
      "boundary.segment === detailId && isRetryableRead(boundary.issue)",
      'boundary.segment === detailId && boundary.issue._tag === "Unavailable"',
    );
    assert.notEqual(tagOnly, code);
    const fixture = (name: string, helper: string) => file(name, `${helper}\n${boundaryHoldout}`);
    const archive = fixture("archive", code);
    const missingOwner = fixture("missing-owner", noOwner);
    const missingReason = fixture("missing-reason", tagOnly);
    assertCompiles(compile, archive, missingOwner, missingReason);
    const run = (candidate: string) => {
      const result = runSuccessfully(dir, candidate);
      return readOutput(result.stdout);
    };
    const correct = run(archive);
    assert.deepEqual(correct, {
      guardFailure: {
        tag: "Failure",
        segment: "permission",
        issue: "Unavailable",
        owner: "Été",
        permission: false,
        reads: 0,
      },
      genericFailure: {
        tag: "Failure",
        segment: "event",
        issue: "Unavailable",
        owner: "Été",
        permission: true,
        reads: 1,
      },
      parentReads: 1,
    });
    const tags = Schema.decodeUnknownSync(
      Schema.Struct({
        guardFailure: Schema.Struct({ tag: Schema.String }),
        genericFailure: Schema.Struct({ tag: Schema.String }),
      }),
    );
    assert.equal(tags(run(missingOwner)).guardFailure.tag, "Retryable");
    assert.equal(tags(run(missingReason)).genericFailure.tag, "Retryable");
  });
});
