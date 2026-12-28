import assert from "node:assert/strict";
import { z } from "zod";
import { database } from "./fixture-db.ts";
import { empty } from "./app/mail.ts";
import { message, now, rules, single } from "./mail.fixture.ts";
import { newRows, reconcileWindow } from "./worker.fixture.ts";
import { Store } from "./store.ts";

const end = Math.floor(now / 1000) + 60;
/**
 * @param {import("node:test").TestContext} t - Owns the isolated SQLite connection for this case.
 * @param {import("./app/domain.ts").Parcel[]} [rows] - Seeded normalized parcels.
 */
export const ledger = (t, rows = newRows()) => {
  const fixture = database(t);
  const store = new Store(fixture, "fixture");
  const seed = { rows, state: empty(), outbox: [], dismissed: [] };
  fixture.db.prepare("INSERT INTO ledger VALUES ('fixture',1,?)").run(JSON.stringify(seed));
  const read = async () => {
    const { book } = await store.load();
    return book;
  };
  return { read, sync: reconcileWindow(store, rules, end) };
};
/**
 * @param {import("node:test").TestContext} t - Owns the isolated SQLite connection for this case.
 * @param {import("./app/mail.ts").Get} get - First transport with injected malformed data.
 * @param {RegExp} error - Expected transport failure.
 */
export const verifyRetry = async (t, get, error) => {
  const { read, sync } = ledger(t);
  await assert.rejects(sync(get), error);
  const readResult = await read();
  assert.deepEqual(readResult.state, { ...empty(), end });
  const readResult2 = await read();
  assert.deepEqual(readResult2.rows, []);
  const readResult3 = await read();
  assert.deepEqual(readResult3.outbox, []);
  const valid = single(message("retry", 0, "Order confirmed"));
  const result = await sync(valid, end + 100);
  assert.equal(result.through, end);
  assert.equal(result.processed, 1);
  const syncResult = await sync(valid, end + 100);
  assert.equal(syncResult.processed, 0);
  const readResult4 = await read();
  assert.equal(readResult4.rows.length, 1);
  const readResult5 = await read();
  assert.equal(readResult5.rows[0].events.length, 1);
  const readResult6 = await read();
  assert.equal(readResult6.outbox.length, 1);
};
/**
 * @param {import("node:test").TestContext} t - Owns the isolated SQLite connection for this case.
 * @param {typeof import("./web.ts").web} web - Isolated Worker route handler.
 */
export const memberLedger = (t, web) => {
  const fixture = database(t);
  fixture.db.exec("INSERT INTO members VALUES ('member','home','reader')");
  const mail = async () => {
    const response = await web(fixture, "/data/mail", "member");
    return boardSchema.parse(await response.json());
  };
  return { ...fixture, mail };
};
export const boardSchema = z.looseObject({
  through: z.number().nullable(),
  parcels: z.array(z.looseObject({ merchant: z.string(), events: z.array(z.unknown()) })),
});
