import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import filePath from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, expect, it } from "vitest";

const config = JSON.stringify({
  operatorToken: "a".repeat(64),
  origin: "https://sigen-api.fixture.workers.dev",
  stationId: "12345",
});
let directory: string;
let file: string;
beforeAll(async () => {
  directory = await mkdtemp(filePath.join(tmpdir(), "sigen-cli-"));
  file = filePath.join(directory, "operator.json");
  await writeFile(file, config, { mode: 0o600 });
});
afterAll(async () => {
  await rm(directory, { force: true, recursive: true });
});

const disconnect = (path: string, status = 204, body: string | Uint8Array | null = null) => {
  const transport = `
    globalThis.fetch = async (url, request) => {
      process.stderr.write(request.method + " " + new URL(url).pathname + "\\n");
      return new Response(${body instanceof Uint8Array ? `Uint8Array.of(${body.join(",")})` : JSON.stringify(body)}, { status: ${status} });
    };
  `;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      `data:text/javascript,${encodeURIComponent(transport)}`,
      fileURLToPath(new URL("sigen-session.ts", import.meta.url)),
      path,
      "disconnect",
    ],
    {
      encoding: "utf-8",
      env: { TSX_DISABLE_CACHE: "1" },
      killSignal: "SIGKILL",
      timeout: 5000,
    },
  );
  expect(result.error).toBeUndefined();
  return result;
};

it("reports a completed disconnect only after a 204", () => {
  const result = disconnect(file);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("DELETE /admin/session\n");
  expect(result.stdout).toContain("Disconnected.");
});

it.each([
  [200, "<html>unexpected</html>"],
  [202, null],
  [403, JSON.stringify({ error: "PermissionDenied", detail: "private" })],
] as const)("rejects an unconfirmed disconnect with HTTP %i", (status, body) => {
  const result = disconnect(file, status, body);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("DELETE /admin/session\n");
  expect(result.stderr).toContain("Sigen operator request failed");
  expect(result.stderr).not.toMatch(/unexpected|private|a{64}/u);
  expect(result.stdout).toBe("");
  if (status === 403) {
    expect(result.stderr).toContain("PermissionDenied");
  }
});

it("rejects malformed UTF-8 before interpreting an operator error", () => {
  const body = new TextEncoder().encode(JSON.stringify({ error: "PermissionDenied", detail: "!" }));
  body[body.indexOf(33)] = 0xff;
  const result = disconnect(file, 403, body);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("DELETE /admin/session");
  expect(result.stderr).toContain("Sigen operator request failed");
  expect(result.stderr).not.toContain("PermissionDenied");
  expect(result.stdout).toBe("");
});

it.each(["fifo", "symlink", "readable", "oversized"])(
  "refuses a %s operator file before fetching",
  async (kind) => {
    const path = filePath.join(directory, kind);
    if (kind === "fifo") {
      execFileSync("mkfifo", [path]);
    } else if (kind === "symlink") {
      await symlink(file, path);
    } else {
      await writeFile(path, kind === "oversized" ? config.padEnd(65_537) : config, {
        mode: 0o600,
      });
      if (kind === "readable") {
        await chmod(path, 0o644);
      }
    }
    const result = disconnect(path);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Sigen operator request failed");
    expect(result.stderr).not.toContain("DELETE");
    expect(result.stdout).toBe("");
  },
);
