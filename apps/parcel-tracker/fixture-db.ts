import type { Book, Store } from "./store.ts";
import type { Parcel } from "./app/domain.ts";
import { empty } from "./app/mail.ts";
import assert from "node:assert/strict";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";

export const database = (t: TestContext) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
  });
  db.exec(readFileSync(new URL("migrations/0001.sql", import.meta.url), "utf-8"));
  let reads = 0;
  const DB = {
    prepare: (sql: string) => {
      const stmt = db.prepare(sql);
      return {
        bind: (...args: SQLInputValue[]) => ({
          first: async () => await Promise.resolve(stmt.get(...args)),
          raw: async () => {
            reads += 1;
            return await Promise.resolve(stmt.all(...args).map(Object.values));
          },
          run: async () => await Promise.resolve({ meta: stmt.run(...args) }),
        }),
      };
    },
  };
  return { db, DB, reads: () => reads };
};
const executorValue = (value: SQLOutputValue) => {
  if (typeof value === "bigint") {
    throw new TypeError("Unsupported SQLite bigint");
  }
  return value instanceof Uint8Array ? Uint8Array.from(value).buffer : value;
};
export const executorStorage = (db: DatabaseSync) => {
  const changes = db.prepare("SELECT total_changes() AS count");
  const count = () => {
    const n = changes.get()?.count;
    if (typeof n !== "number") {
      throw new TypeError("Missing total_changes");
    }
    return n;
  };
  return {
    sql: {
      exec(q: string, ...args: (SQLInputValue | ArrayBuffer)[]) {
        const s = db.prepare(q);
        const before = count();
        const rows = s.all(
          ...args.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)),
        );
        return {
          columnNames: s.columns().map((c) => c.name),
          rowsRead: rows.length,
          rowsWritten: count() - before,
          toArray: () =>
            rows.map((row) =>
              Object.fromEntries(
                Object.entries(row).map(([key, value]) => [key, executorValue(value)]),
              ),
            ),
        };
      },
    },

    transactionSync<T>(fn: () => T) {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
};

type Change = (saved: Parcel[], input: Parcel[]) => void;
export const drift: Record<string, Change> = {
  altered: ([row]) => {
    assert.ok(row);
    row.merchant = "Changed";
  },
  missing: ([row]) => {
    assert.ok(row);
    delete row.dataset;
  },
  mutation: ([row], [input]) => {
    assert.ok(row && input);
    row.merchant = "Changed";
    input.merchant = "Changed";
  },
};
export const destination = (change: Change) => {
  let book: Book | undefined;
  const store: Pick<Store, "load" | "save"> = {
    load: async () =>
      await Promise.resolve({
        book: book ?? { rows: [], state: empty(), outbox: [], dismissed: [] },
        version: book ? 1 : 0,
      }),
    save: async (input, version) => {
      assert.equal(version, 0);
      book = await Promise.resolve(structuredClone(input));
      change(book.rows, input.rows);
      return version + 1;
    },
  };
  return store;
};
