import { Effect, Redacted } from "effect";
import { expect } from "vitest";

import type { ProviderRead } from "../provider-read.js";

export const home = { stationId: 12_345, timeZoneName: "Europe/London" };
type ProviderFixture = Readonly<Record<string, unknown>>;

export const backupFixture =
  <Client>(makeClient: (read: ProviderRead) => Client, response: ProviderFixture) =>
  (data: ProviderFixture = response, station: ProviderFixture = home) => {
    const paths: string[] = [];
    const client = makeClient((path, access, version) => {
      expect(Redacted.value(access)).toBe("fixture");
      expect(version).toBe(path.includes("/backup-event?") ? "4.1.0" : undefined);
      paths.push(path);
      return Effect.succeed(path.includes("/owner/station/home") ? station : data);
    });
    return { client, paths };
  };
