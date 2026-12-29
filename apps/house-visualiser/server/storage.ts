import type { R2Bucket } from "@cloudflare/workers-types";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as S from "effect/Schema";

import { validate } from "../src/scene";
import type { RevisionStorage } from "./tenancy";

export class StorageProblem extends Data.TaggedError("StorageProblem")<{
  readonly code: "InvalidDocument" | "FileUnavailable";
}> {}
const isId = S.is(S.String.check(S.isUUID(4)));

const objectKey = function objectKey([workspace, design, revision]: Parameters<
  RevisionStorage["get"]
>[0]) {
  if (!isId(workspace) || !isId(design) || !isId(revision)) {
    throw new StorageProblem({ code: "FileUnavailable" });
  }
  return `workspaces/${workspace}/designs/${design}/revisions/${revision}.json`;
};

const checkedDocument = function checkedDocument(input: unknown) {
  const result = Effect.runSync(Effect.option(validate(input)));
  if (result._tag === "None") {
    throw new StorageProblem({ code: "InvalidDocument" });
  }
  return result.value;
};

/** Object paths are derived only from an authorized DB scope. No public object or listing route. */
export const revisionStorage: (files: R2Bucket) => RevisionStorage = function revisionStorage(
  files,
) {
  return {
    async put(path, data) {
      const content = JSON.stringify(checkedDocument(data));
      if (new TextEncoder().encode(content).length > 512_000) {
        throw new StorageProblem({ code: "InvalidDocument" });
      }
      const saved = await files.put(objectKey(path), content, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: "application/json", cacheControl: "private, no-store" },
      });
      if (!saved) {
        throw new StorageProblem({ code: "FileUnavailable" });
      }
    },
    async get(path) {
      const file = await files.get(objectKey(path));
      if (!file || file.size > 512_000) {
        throw new StorageProblem({ code: "FileUnavailable" });
      }
      return checkedDocument(await file.json());
    },
    async remove(path) {
      await files.delete(objectKey(path));
    },
  };
};
