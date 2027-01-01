// T3-CUSTOM(expbkt3): the files of a saved session: its branch and its uncommitted changes,
// packed on one runner and checked out on another.
import type { HubBundle } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import { HubError, hubFailure } from "./HubError.ts";

const codeError = (error: { readonly message: string }) =>
  new HubError({ reason: "code", message: error.message });

/** Writes the work in `cwd` to `outPath`. The refs inside carry the returned `packId`. */
export const packFiles = Effect.fn("hub.packFiles")(function* (cwd: string, outPath: string) {
  const git = yield* HandoffGit.HandoffGit;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const outDir = yield* fileSystem
    .makeTempDirectoryScoped({ prefix: "t3-hub-" })
    .pipe(Effect.mapError(hubFailure("There is no temp space for the files.")));
  const packId = yield* random.uuidV4();
  const packed = yield* git
    .pack({ cwd, handoffId: packId, outDir })
    .pipe(Effect.mapError(codeError));
  yield* fileSystem
    .copyFile(packed.bundlePath, outPath)
    .pipe(Effect.mapError(hubFailure("The files could not be saved.")));
  return {
    packId,
    branch: packed.branch,
    tip: packed.tip,
    snapshot: packed.snapshot,
  } satisfies HubBundle;
}, Effect.scoped);

/** Checks the saved work out in a new worktree. A move has its own id, which git never sees. */
export const applyFiles = Effect.fn("hub.applyFiles")(function* (
  code: HubBundle,
  target: Pick<
    Parameters<HandoffGit.HandoffGit["Service"]["apply"]>[0],
    "repoRoot" | "worktreePath" | "bundlePath" | "submodules"
  >,
) {
  const git = yield* HandoffGit.HandoffGit;
  return yield* git
    .apply({
      ...target,
      handoffId: code.packId,
      branch: code.branch,
      tip: code.tip,
      snapshot: code.snapshot,
    })
    .pipe(Effect.mapError(codeError));
});
