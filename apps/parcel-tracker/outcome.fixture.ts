import type { Capture } from "@personal-apps/outcomes/http";
import { operation, installPending } from "@personal-apps/outcomes";
import type { Diagnostic } from "@personal-apps/outcomes";
import { DatabaseSync } from "node:sqlite";
import { begin } from "./app/mail.ts";
import type { Get, State } from "./app/mail.ts";

export const journal = (file: string) => {
  const database = new DatabaseSync(file);
  database.exec(
    "CREATE TABLE IF NOT EXISTS windows(win INTEGER PRIMARY KEY,id TEXT UNIQUE,attempt INTEGER);CREATE TABLE IF NOT EXISTS received(id TEXT PRIMARY KEY,body TEXT)",
  );
  installPending(database);
  return database;
};
export const captureSync = (
  sync: (get: Get, at: number) => Promise<{ flagged: number }>,
  read: () => Promise<{ rows: unknown[]; state: State }>,
  file: string,
) => {
  const logs: Diagnostic[] = [];
  const attempt = async (get: Get, at: number) => {
    let before;
    let database;
    try {
      before = await read();
      database = journal(file);
    } catch {
      await sync(get, at);
      return;
    }
    try {
      const observe = operation({
        app: "parcel",
        journal: { database, windowEnd: begin({ ...before.state }, at).end },
        diagnostic: (entry) => {
          logs.push(entry);
        },
      });
      await observe(
        "sync",
        async () => {
          const result = await sync(get, at);
          const after = await read().catch(() => null);
          if (!after) {
            return null;
          }
          return {
            review: result.flagged > 0,
            changed: JSON.stringify(before.rows) !== JSON.stringify(after.rows),
          };
        },
        (observation) => {
          if (!observation) {
            return "unknown";
          }
          const { changed, review } = observation;
          if (changed) {
            return review ? "applied_with_review" : "applied";
          }
          return review ? "review" : "noop";
        },
      );
    } finally {
      database.close();
    }
  };
  return { attempt, logs };
};

export const failingCronSink = () => {
  const seen: Extract<Parameters<Capture>[0], { app: string; status: number }>[] = [];
  const sink: Capture = async (entry) => {
    if (entry.hop === "cron") {
      seen.push(entry);
    }
    await Promise.reject(new Error("offline"));
  };
  return { seen, sink };
};
