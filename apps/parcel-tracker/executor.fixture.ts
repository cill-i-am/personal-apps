import assert from "node:assert/strict";
import { session } from "./host.ts";
import { build } from "./app/index.ts";
import type { Parcel } from "./app/domain.ts";
import type { Rules } from "./app/mail.ts";

type Hook = (sql: Parameters<Parameters<typeof build>[1]>[0]["sql"]) => void;
export const mailSession = (rows: Parcel[], before?: Hook, during?: Hook) => {
  const rules: Rules = new Map([["demo@example.invalid", "IKEA"]]);
  return session(
    rows,
    build(rules, ({ sql }) => {
      before?.(sql);
      return async () => {
        during?.(sql);
        return await Promise.resolve({ messages: [] });
      };
    }),
  );
};

export const assertFailure = (
  result: Awaited<ReturnType<ReturnType<typeof session>>>,
  message: string,
) => {
  assert.equal(result.ok, false);
  assert.equal(result.error._tag, "HostOperationFailed");
  assert.equal(result.error.message, message);
};

export const setup = (p: Parcel) => {
  const dispatch = session([p]);

  const run = async (tool: string, input: object) => {
    const result = await dispatch(tool, input, true);
    assert.ok(result.ok, JSON.stringify(result));
    assert.ok(result.value.parcel);
    return result.value.parcel;
  };
  return { dispatch, run, read: async () => await run("get_parcel", { id: p.id }) };
};

export const unchanged = (all: Parcel[], action: () => unknown, error: RegExp) => {
  const before = structuredClone(all);
  const refs = all.map((p) => [p, p.events, ...p.events]);
  assert.throws(action, error);
  assert.deepEqual(all, before);
  for (const [i, p] of all.entries()) {
    const original = refs[i];
    assert.ok(original);
    for (const [j, value] of [p, p.events, ...p.events].entries()) {
      assert.equal(value, original[j]);
    }
  }
};
