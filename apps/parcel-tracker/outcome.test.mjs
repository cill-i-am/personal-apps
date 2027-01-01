import { setTimeout as delay } from "node:timers/promises";
import { database } from "./fixture-db.ts";
import { Store } from "./store.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deliver, installPending } from "@personal-apps/outcomes";
import assert from "node:assert/strict";
import test from "node:test";
import { captureSync, journal } from "./outcome.fixture.ts";
import { ledger } from "./ledger.fixture.mjs";
import { now, message, single, rules } from "./mail.fixture.ts";

const rejectSend = async () => {
  await Promise.reject(new Error("offline"));
};
const empty = async () => await Promise.resolve({ resultSizeEstimate: 0 });
await test("failed cursor resumes once and does not retry committed work on telemetry failure", async (t) => {
  const { sync, read } = ledger(t);
  const dir = mkdtempSync(path.join(tmpdir(), "outcome-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "local.sqlite");
  const marker = "PRIVATE-MARKER";
  const { attempt, logs } = captureSync(sync, read, file);
  const end = Math.floor(now / 1000) + 60;
  const valid = single(message("retry", 0, "Order confirmed"));
  await attempt(empty, end - 120);
  const before = await read();
  assert.equal(before.state.through, end - 120);
  const fault = new Error(marker);
  await assert.rejects(
    attempt(async () => await Promise.reject(fault), end),
    fault,
  );
  const failed = await read();
  assert.equal(failed.state.through, end - 120);
  assert.equal(failed.state.end, end);
  assert.deepEqual(failed.outbox, []);
  assert.equal(logs.length, 2);
  await attempt(valid, end + 100);
  const applied = await read();
  assert.equal(applied.state.through, end);
  assert.equal(applied.rows.length, 1);
  assert.equal(applied.rows[0].events.length, 1);
  assert.equal(applied.outbox.length, 1);
  await attempt(valid, end + 100);
  const replay = await read();
  assert.deepEqual(replay.rows, applied.rows);
  assert.deepEqual(replay.outbox, applied.outbox);
  assert.equal(replay.state.through, end + 100);

  assert.deepEqual(
    logs.map((x) => [x.attempt, x.outcome]),
    [
      [1, "noop"],
      [1, "failed"],
      [2, "applied"],
      [1, "noop"],
    ],
  );
  assert.equal(logs[1].operation, logs[2].operation);
  assert.equal(new Set(logs.map((x) => x.operation)).size, 3);
  const db = journal(file);
  t.after(() => {
    db.close();
  });
  assert.equal(
    await deliver(db, async () => {
      await Promise.reject(fault);
    }),
    "pending",
  );
  assert.equal(db.prepare("SELECT count(*) n FROM received").get().n, 0);
  assert.equal(
    await deliver(db, async (event) => {
      db.prepare("INSERT INTO received VALUES (?,?)").run(event.uuid, JSON.stringify(event));
      await Promise.reject(fault);
    }),
    "pending",
  );
  const reopened = journal(file);
  t.after(() => {
    reopened.close();
  });
  assert.equal(
    await deliver(reopened, async (event) => {
      await Promise.resolve(
        reopened
          .prepare("INSERT OR IGNORE INTO received VALUES (?,?)")
          .run(event.uuid, JSON.stringify(event)),
      );
    }),
    "accepted",
  );
  assert.equal(
    await deliver(reopened, async () => {
      await Promise.reject(fault);
    }),
    "idle",
  );
  const stored = db.prepare("SELECT id,body FROM received").all();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, logs[2].operation);
  assert.match(String(stored[0].body), /"\$process_person_profile":false/u);
  assert.doesNotMatch(
    JSON.stringify([logs, stored]),
    /PRIVATE-MARKER|example.invalid|DEMO-100|Order confirmed/u,
  );
  assert.deepEqual(await read(), replay);
});

await test("a review-only batch emits no product record and a mixed batch records one actual change", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "mixed-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "local.sqlite");
  const { sync, read } = ledger(t);
  const { attempt, logs } = captureSync(sync, read, file);
  const end = Math.floor(now / 1000) + 60;
  await attempt(single(message("review", 9, "Order confirmed")), end);
  const db = journal(file);
  t.after(() => {
    db.close();
  });
  assert.equal(logs[0].outcome, "review");
  assert.equal(db.prepare("SELECT count(*) n FROM pending").get().n, 0);
  const messages = [
    message("review2", 9, "Order confirmed"),
    message("accepted", 0, "Order confirmed"),
  ];
  await attempt(async (url) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/messages")) {
      return await Promise.resolve({ messages: messages.map(({ id }) => ({ id })) });
    }
    return messages.find((m) => pathname.endsWith(m.id));
  }, end + 60);
  assert.equal(logs[1].outcome, "applied_with_review");
  assert.equal(db.prepare("SELECT count(*) n FROM pending").get().n, 1);
  const book = await read();
  assert.equal(book.rows.length, 1);
  assert.equal(Object.keys(book.state.review).length, 2);
});

await test("the first delayed catch-up keeps its capped identity across a restart", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "catchup-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "windows.sqlite");
  const { sync, read } = ledger(t);
  const { attempt, logs } = captureSync(sync, read, file);
  const finish = Math.floor(now / 1000) + 60;
  const hour = 3600;
  await attempt(empty, finish - 6 * hour);
  const fault = new Error("interrupted");
  await assert.rejects(
    attempt(async () => await Promise.reject(fault), finish),
    fault,
  );
  const stopped = await read();
  assert.equal(stopped.state.end, finish - 3 * hour);
  await attempt(empty, finish);
  const resumed = await read();
  assert.equal(resumed.state.through, finish - 3 * hour);
  await attempt(empty, finish);
  const current = await read();
  assert.equal(current.state.through, finish);
  assert.equal(logs[1].operation, logs[2].operation);
  assert.notEqual(logs[2].operation, logs[3].operation);
  assert.deepEqual(
    logs.map((log) => log.attempt),
    [1, 1, 2, 1],
  );
});

await test("unavailable telemetry storage cannot block a real apply", async (t) => {
  const { sync, read } = ledger(t);
  const dir = mkdtempSync(path.join(tmpdir(), "absent-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const { attempt } = captureSync(sync, read, path.join(dir, "missing", "journal.sqlite"));
  await attempt(single(message("apply", 0, "Order confirmed")), Math.floor(now / 1000) + 60);
  const result = await read();
  assert.equal(result.rows.length, 1);
  assert.equal(result.outbox.length, 1);
});
await test("commit and simulated termination before sending keep one pending record, with bounded claims", async (t) => {
  const env = database(t);
  const { db } = env;
  installPending(db);
  db.exec(
    "CREATE TEMP TRIGGER capture AFTER UPDATE ON ledger WHEN NEW.tenant='fixture' AND json_extract(NEW.body,'$.state.through') IS NOT NULL AND json_extract(NEW.body,'$.rows') <> json_extract(OLD.body,'$.rows') BEGIN INSERT INTO pending(id) VALUES(lower(hex(randomblob(16)))); END;",
  );
  const store = new Store(env, "fixture");
  const end = Math.floor(now / 1000) + 60;
  const get = single(message("crash", 0, "Order confirmed"));
  await assert.rejects(async () => {
    await store.reconcile(get, rules, end);
    throw new Error("exit before send");
  }, /exit before send/u);
  const restarted = new Store(env, "fixture");
  const saved = await restarted.load();
  assert.equal(saved.book.state.through, end);
  assert.equal(saved.book.outbox.length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM pending").get().n, 1);
  const slow = deliver(db, async () => {
    await delay(350);
  });
  assert.equal(await deliver(db, rejectSend), "idle");
  assert.equal(await slow, "uncertain");
  assert.equal(await deliver(db, rejectSend), "uncertain");
  assert.equal(db.prepare("SELECT tries FROM pending").get().tries, 1);
  assert.deepEqual(await restarted.load(), saved);
});

await test("a lost post-commit observation is unknown, never a repeated write", async (t) => {
  const { sync, read } = ledger(t);
  const dir = mkdtempSync(path.join(tmpdir(), "read-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  let count = 0;
  const { attempt, logs } = captureSync(
    sync,
    async () => {
      count += 1;
      if (count === 2) {
        throw new Error("unavailable");
      }
      return await read();
    },
    path.join(dir, "local.sqlite"),
  );
  await attempt(single(message("apply", 0, "Order confirmed")), Math.floor(now / 1000) + 60);
  const book = await read();
  assert.equal(book.rows.length, 1);
  assert.equal(book.outbox.length, 1);
  assert.equal(logs[0].outcome, "unknown");
});

await test("permanent synthetic receiver failures surface after three attempts", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "exhausted-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const db = journal(path.join(dir, "local.sqlite"));
  t.after(() => {
    db.close();
  });
  db.prepare("INSERT INTO pending(id) VALUES(?)").run(crypto.randomUUID());
  assert.equal(await deliver(db, rejectSend), "pending");
  assert.equal(await deliver(db, rejectSend), "pending");
  assert.equal(await deliver(db, rejectSend), "pending");
  assert.equal(await deliver(db, rejectSend), "exhausted");
  assert.equal(db.prepare("SELECT tries FROM pending").get().tries, 3);
  db.prepare("INSERT INTO pending(id,claim,tries) VALUES(?,?,1)").run(
    crypto.randomUUID(),
    crypto.randomUUID(),
  );
  const before = db.prepare("SELECT * FROM pending ORDER BY rowid").all();
  assert.equal(await deliver(db, rejectSend), "uncertain_and_exhausted");
  assert.deepEqual(db.prepare("SELECT * FROM pending ORDER BY rowid").all(), before);
});

await test("lost acknowledgement across UTC midnight replays original identity and timestamp", async (t) => {
  const instant = "2026-12-31T23:59:59.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(instant) });
  const dir = mkdtempSync(path.join(tmpdir(), "rollover-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "journal.sqlite");
  const { sync, read } = ledger(t);
  const { attempt } = captureSync(sync, read, file);
  await attempt(
    single(message("rollover", 0, "Order confirmed", undefined, Date.now() - 60_000)),
    Date.now() / 1000,
  );
  const saved = await read();
  assert.equal(saved.outbox.length, 1);
  const db = journal(file);

  try {
    t.mock.timers.tick(500);
    assert.equal(
      await deliver(db, async (event) => {
        db.prepare("INSERT INTO received VALUES (?,?)").run("first", JSON.stringify(event));
        await Promise.reject(new Error("lost ack"));
      }),
      "pending",
    );
  } finally {
    db.close();
  }
  t.mock.timers.tick(1500);
  const retry = journal(file);
  try {
    const original = retry.prepare("SELECT body FROM received").get();
    assert.ok(original);
    assert.equal(
      await deliver(retry, async (event) => {
        await Promise.resolve(
          retry.prepare("INSERT INTO received VALUES (?,?)").run("second", JSON.stringify(event)),
        );
      }),
      "accepted",
    );
    const next = retry.prepare("SELECT body FROM received WHERE id='second'").get();
    assert.deepEqual(next, original);
    assert.match(String(original.body), /"timestamp":"2026-12-31T23:59:59.000Z"/u);
    assert.deepEqual(await read(), saved);
  } finally {
    retry.close();
  }
});
