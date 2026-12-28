import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate, versions, name, inspect, files, schemaEntry } from "./schema.mjs";

await test("reject invalid readback and preserve literal whitespace", () => {
  assert.throws(() => schemaEntry({ name: "ledger", sql: null }));
  assert.throws(() => schemaEntry({ sql: "SELECT 1" }));
  assert.deepEqual(schemaEntry({ name: "ledger", sql: "SELECT  'a  b'" }), [
    "ledger",
    "SELECT 'a  b'",
  ]);
});
const fixture = () => {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    query: (sql) => {
      assert.ok(typeof sql === "string");
      if (sql === inspect) {
        return db.prepare(sql).all();
      }
      db.exec(sql);
      return [];
    },
  };
};
await test("clean and replay", async () => {
  const { query } = fixture();
  assert.equal(await migrate(name, query), 3);
  const replay = [];
  assert.equal(
    await migrate(name, (sql) => {
      replay.push(sql);
      return query(sql);
    }),
    0,
  );
  assert.deepEqual(replay, [inspect]);
});
await Promise.all(
  Array.from([1, 2], async (prefix) => {
    await test(`upgrade from prefix ${prefix} preserves rows`, async () => {
      const { db, query } = fixture();
      db.exec(versions.slice(0, prefix).join("\n"));
      db.exec("INSERT INTO ledger VALUES ('fixture',1,'{}')");
      const writes = [];
      assert.equal(
        await migrate(name, (sql) => {
          if (sql !== inspect) {
            writes.push(sql);
          }
          return query(sql);
        }),
        3 - prefix,
      );
      assert.deepEqual(writes, versions.slice(prefix));
      const rows = db.prepare("SELECT tenant, version, body FROM ledger");
      rows.setReturnArrays(true);
      assert.deepEqual(rows.all(), [["fixture", 1, "{}"]]);
    });
  }),
);
await test("wrong target never touches D1", async () => {
  let calls = 0;
  await assert.rejects(
    migrate("other", () => {
      calls += 1;
    }),
    /Wrong database/u,
  );
  assert.equal(calls, 0);
});
await test("failure stops and replay resumes from complete prefix", async () => {
  const { query } = fixture();
  await assert.rejects(
    migrate(name, (sql) => {
      if (sql === versions[1]) {
        throw new Error("offline");
      }
      return query(sql);
    }),
    /offline/u,
  );
  assert.equal(await migrate(name, query), 2);
});
await test("partial schema blocks deploy", async () => {
  const { db, query } = fixture();
  db.exec(versions[0].split(";")[0]);
  await assert.rejects(migrate(name, query), /Unknown schema/u);
});

await test("reject a non-breaking space inside a SQLite identifier", async () => {
  const { db, query } = fixture();
  db.exec(versions[0].replace("tenant TEXT", "tenant\u00A0TEXT"));
  assert.equal(db.prepare("PRAGMA table_info(ledger)").get().name, "tenant\u00A0TEXT");
  const calls = [];
  await assert.rejects(
    migrate(name, (sql) => {
      calls.push(sql);
      return query(sql);
    }),
    /Unknown schema/u,
  );
  assert.deepEqual(calls, [inspect]);
});

await Promise.all(
  Array.from(["missing", "empty", "extra", "changed"], async (mode) => {
    await test(`reject migration files before D1: ${mode}`, (t) => {
      const root = fs.mkdtempSync(path.join(tmpdir(), "parcel-prefix-"));
      t.after(() => {
        fs.rmSync(root, { recursive: true, force: true });
      });
      const target = path.join(root, "ci", "schema.mjs");
      fs.mkdirSync(path.join(root, "ci"));
      fs.mkdirSync(path.join(root, "migrations"));
      fs.copyFileSync(new URL("schema.mjs", import.meta.url), target);
      const count = mode === "empty" ? 0 : files.length - Number(mode === "missing");
      for (const [index, file] of files.slice(0, count).entries()) {
        const sql = mode === "changed" && index === 0 ? "SELECT 1;" : versions[index];
        fs.writeFileSync(path.join(root, "migrations", file), sql);
      }
      if (mode === "extra") {
        fs.writeFileSync(path.join(root, "migrations", "0004.sql"), "SELECT 1;");
      }
      const result = spawnSync(process.execPath, [target], {
        cwd: root,
        encoding: "utf-8",
        env: {},
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Review and pin each new migration/u);
    });
  }),
);

await test("accept SQLite whitespace between tokens", async () => {
  const { db, query } = fixture();
  db.exec(versions[0].replace("tenant TEXT", "tenant\n  TEXT"));
  assert.equal(await migrate(name, query), 2);
});
