import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { forEach as traverse, promise, runPromise } from "effect/Effect";
import { buildWorker, start } from "./local.ts";

const script = await buildWorker();
const trace = gen.array(
  gen.constantFrom("restore", "replay", "invalid", "offline", "duplicate", "empty"),
  { minLength: 1, maxLength: 5 },
);

const envelope = (records: readonly unknown[]) =>
  JSON.stringify({ scope: "personal", version: 1, records });
propTest(
  "failed restores leave no rows; retry and replay preserve the exact archive",
  { seed: 271_829, maxRuns: 12, failureDir: "none" },
  property(gen.tuple(gen.constantFrom(1, 33, 34, 67), trace), async ([size, actions], cx) => {
    const server = await start(false, script);
    try {
      const db = await server.getD1Database("DB");
      const rows = Array.from({ length: size }, (_, i) => ({
        project: "synthetic",
        id: String(i).padStart(2, "0"),
        kind: "decision",
        text: "Test",
        sources: ["https://example.invalid/test"],
      }));
      const novel = { ...rows[0], id: "novel" };
      let saved = false;
      const restore = async (records: readonly unknown[], status: number) => {
        const response = await server.dispatchFetch("http://localhost/restore", {
          method: "POST",
          body: envelope(records),
        });
        assert.equal(response.status, status);
        assert.equal(
          await response.text(),
          status === 200 ? JSON.stringify({ restored: records.length }) : "",
        );
      };
      const verify = async () => {
        const response = await server.dispatchFetch("http://localhost/export");
        assert.equal(response.status, 200);
        assert.equal(await response.text(), envelope(saved ? rows : []));
      };
      await runPromise(
        traverse(actions, (action) =>
          promise(async () => {
            cx.collect(action);
            switch (action) {
              case "empty": {
                await restore([], 200);
                break;
              }
              case "offline": {
                await db.exec("ALTER TABLE records RENAME TO unavailable");
                await restore([novel], 500);
                await db.exec("ALTER TABLE unavailable RENAME TO records");
                break;
              }
              case "invalid": {
                await restore([novel, ...rows, {}], 400);
                break;
              }
              case "duplicate": {
                await restore([novel, ...rows, novel], 409);
                break;
              }
              case "restore":
              case "replay": {
                await restore(rows, saved ? 409 : 200);
                saved = true;
                if (action === "replay") {
                  await restore([novel, ...rows], 409);
                }
                break;
              }
              default: {
                assert.fail(action);
              }
            }
            await verify();
          }),
        ),
      );
      if (!saved) {
        await restore(rows, 200);
        saved = true;
        await verify();
      }
      await restore(rows, 409);
      await verify();
    } finally {
      await server.dispose();
    }
  }),
);
