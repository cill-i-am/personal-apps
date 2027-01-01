import type { DatabaseSync } from "node:sqlite";

const outcomes = [
  "unknown",
  "noop",
  "applied",
  "review",
  "applied_with_review",
  "denied",
  "served",
  "failed",
] as const;
type Outcome = (typeof outcomes)[number];
export interface Diagnostic {
  app: "board" | "parcel";
  hop: "mcp" | "sync";
  outcome: Outcome;
  operation: string;
  attempt: number;
  durationMs: number;
  revision: "local";
}
interface Journal {
  database: DatabaseSync;
  windowEnd: number;
}
const isolate = <T>(emit: () => T) => {
  try {
    return emit();
  } catch {
    return null;
  }
};
const issue = ({ database, windowEnd }: Journal) => {
  const row = database
    .prepare(
      "INSERT INTO windows(win,id,attempt) VALUES(?,?,1) ON CONFLICT(win) DO UPDATE SET attempt=attempt+1 RETURNING id,attempt",
    )
    .get(windowEnd, crypto.randomUUID());
  if (typeof row?.id !== "string" || typeof row.attempt !== "number") {
    throw new TypeError("Missing local receipt");
  }
  return { id: row.id, attempt: row.attempt };
};
type Capture = (entry: Diagnostic) => undefined;
interface Options {
  app: Diagnostic["app"];
  diagnostic: Capture;
  journal?: Journal;
}
export const operation =
  ({ app, diagnostic, journal }: Options) =>
  async <T>(hop: Diagnostic["hop"], run: () => Promise<T>, classify: (value: T) => Outcome) => {
    const started = performance.now();
    const { id, attempt } =
      journal && app === "parcel"
        ? (isolate(() => issue(journal)) ?? { id: crypto.randomUUID(), attempt: 1 })
        : { id: crypto.randomUUID(), attempt: 1 };
    let outcome: Outcome = "failed";
    try {
      const value = await run();
      outcome = isolate(() => classify(value)) ?? "failed";
      return value;
    } finally {
      const durationMs = Math.round(performance.now() - started);
      if (
        ((app === "board" && hop === "mcp") || (app === "parcel" && hop === "sync")) &&
        outcomes.includes(outcome)
      ) {
        if (durationMs >= 1000 || outcome !== "served" || id.startsWith("0")) {
          isolate(() => {
            diagnostic({
              app,
              hop,
              operation: id,
              attempt,
              outcome,
              durationMs,
              revision: "local",
            });
          });
        }
        if (
          journal &&
          app === "parcel" &&
          (outcome === "applied" || outcome === "applied_with_review")
        ) {
          isolate(() => {
            journal.database.prepare("INSERT OR IGNORE INTO pending(id) VALUES(?)").run(id);
          });
        }
      }
    }
  };
const envelope = (id: string, timestamp: string) =>
  ({
    uuid: id,
    timestamp,
    event: "parcel_sync_applied",
    properties: {
      distinct_id: id,
      $process_person_profile: false,
      $geoip_disable: true,
      operation: id,
    },
  }) as const;
export const installPending = (database: DatabaseSync) => {
  database.function("freeze_outcome", (id) => {
    if (typeof id !== "string") {
      throw new TypeError("Missing operation");
    }
    return JSON.stringify(envelope(id, new Date(Date.now()).toISOString()));
  });
  database.exec(
    "CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY,accepted INTEGER DEFAULT 0, claim TEXT,expires INTEGER DEFAULT 0,tries INTEGER DEFAULT 0,body TEXT);CREATE TRIGGER IF NOT EXISTS freeze_pending AFTER INSERT ON pending BEGIN UPDATE pending SET body=freeze_outcome(NEW.id) WHERE id=NEW.id; END;",
  );
};
const restore = (id: string, body: unknown) => {
  if (typeof body !== "string") {
    throw new TypeError("Missing envelope");
  }
  const parsed: unknown = JSON.parse(body);
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    !("timestamp" in parsed) ||
    typeof parsed.timestamp !== "string"
  ) {
    throw new TypeError("Missing timestamp");
  }
  const value = envelope(id, new Date(parsed.timestamp).toISOString());
  if (JSON.stringify(value) !== body) {
    throw new TypeError("Invalid envelope");
  }
  return value;
};
export const deliver = async (
  database: DatabaseSync,
  send: (event: ReturnType<typeof envelope>, signal: AbortSignal) => Promise<void>,
) => {
  const claim = crypto.randomUUID();
  const row = database
    .prepare(
      "UPDATE pending SET claim=?, expires=? ,tries=tries+1 WHERE rowid=(SELECT rowid FROM pending WHERE accepted=0 AND tries<3 AND claim IS NULL ORDER BY rowid LIMIT 1) RETURNING id,body",
    )
    .get(claim, Date.now() + 2000);
  if (typeof row?.id !== "string") {
    const held = database
      .prepare(
        "SELECT 1 FROM pending WHERE accepted=0 AND claim IS NOT NULL AND expires<=? LIMIT 1",
      )
      .get(Date.now());
    const exhausted = database
      .prepare("SELECT 1 FROM pending WHERE accepted=0 AND claim IS NULL AND tries>=3 LIMIT 1")
      .get();
    if (held) {
      return exhausted ? "uncertain_and_exhausted" : "uncertain";
    }
    return exhausted ? "exhausted" : "idle";
  }
  const { id } = row;
  const signal = AbortSignal.timeout(250);
  try {
    const { promise: timeout, reject } = Promise.withResolvers<never>();
    signal.addEventListener(
      "abort",
      () => {
        reject(new Error("Receiver timeout"));
      },
      { once: true },
    );
    await Promise.race([timeout, send(restore(id, row.body), signal)]);
    const accepted = database
      .prepare("UPDATE pending SET accepted=1 WHERE id=? AND claim=?")
      .run(id, claim);
    if (accepted.changes !== 1) {
      return "pending";
    }
    return "accepted";
  } catch {
    if (signal.aborted) {
      database.prepare("UPDATE pending SET expires=0 WHERE id=? AND claim=?").run(id, claim);
      return "uncertain";
    }
    isolate(() =>
      database
        .prepare("UPDATE pending SET expires=0,claim=NULL WHERE id=? AND claim=?")
        .run(id, claim),
    );
    return "pending";
  }
};
