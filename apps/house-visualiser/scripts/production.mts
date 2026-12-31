import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Data } from "effect";

export class ReleaseBlocked extends Data.TaggedError("ReleaseBlocked")<{ reason: string }> {}
export const requireCheck: (ok: unknown, reason: string) => asserts ok = (ok, reason) => {
  const valid = Boolean(ok);
  if (!valid) {
    throw new ReleaseBlocked({ reason });
  }
};

export const history = [
  ["0001_auth.sql", "b8548b4944ce4f2d56127a7d43231b1983b9d1dbe5246f6a8747b4ac6e7d61da"],
  ["0002_workspace.sql", "bea4196df241739f067ca363c5eb3e29775a89f8aeabdadcb0e0fb874d6a1c5d"],
  ["0003_passkeys.sql", "e02a08545fc3fc170080a7716c2e97f2d27ddf8d03c491a2df4bf22c93d29ef7"],
] as const;

export const verifiedMigrations = async function verifiedMigrations(directory = "migrations") {
  const files = await readdir(directory, { withFileTypes: true });
  requireCheck(
    files.length === history.length &&
      files.every((f) => f.isFile() && history.some(([name]) => name === f.name)),
    "Unreviewed migration entries.",
  );
  return await Promise.all(
    history.map(async ([name, expected]) => {
      const sql = await readFile(`${directory}/${name}`);
      requireCheck(
        createHash("sha256").update(sql).digest("hex") === expected,
        "Migration checksum mismatch.",
      );
      return sql.toString("utf-8");
    }),
  );
};

export const checkFiles = async function checkFiles(directory = "migrations") {
  await verifiedMigrations(directory);
};
