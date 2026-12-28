import { makeEffectVirtualEntry } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import { expect, it } from "vitest";

it("keeps native Worker exports unique across the generated module", () => {
  const stack = { name: "Synthetic", stage: "test" };
  const entry = makeEffectVirtualEntry({}, stack, ["Foo", "Bar"]);
  expect(entry("fixture")).toContain("export { Foo, Bar }");
  expect(() => makeEffectVirtualEntry({}, stack, ["Foo", "Foo"])).toThrow(
    /duplicate native Worker export/u,
  );
});
