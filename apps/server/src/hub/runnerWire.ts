// T3-CUSTOM(expbkt3): how the hub and a runner put code bundles on the wire.
import { HubAdoptInput, HubBundle } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { HubError } from "./HubError.ts";

/** Carries the bundle's branch and commits beside its raw bytes. */
export const BUNDLE_HEADER = "x-t3-hub-bundle";
/** A 50 MiB bundle and its chat. */
export const MAX_ADOPT_BYTES = 64 * 1024 * 1024;

const BundleHeader = Schema.fromJsonString(HubBundle);
const decodeBundle = Schema.decodeUnknownEffect(BundleHeader);
const encodeBundle = Schema.encodeEffect(BundleHeader);
const AdoptJson = Schema.fromJsonString(Schema.toCodecJson(HubAdoptInput));
const decodeAdopt = Schema.decodeUnknownEffect(AdoptJson);
const encodeAdopt = Schema.encodeEffect(AdoptJson);

const unreadable = (cause: unknown) =>
  new HubError({ reason: "invalid", message: "The other server sent unreadable data.", cause });

/** Encoded, because a branch name can hold characters a header cannot. */
export const bundleToHeader = (bundle: HubBundle) =>
  encodeBundle(bundle).pipe(Effect.map(encodeURIComponent), Effect.mapError(unreadable));

export const bundleFromHeader = (header: string | undefined) =>
  Effect.try({ try: () => decodeURIComponent(header ?? ""), catch: unreadable }).pipe(
    Effect.flatMap(decodeBundle),
    Effect.mapError(unreadable),
  );

/** One body: the JSON's length in four bytes, the JSON, then the bundle. */
export const packAdopt = Effect.fn("hub.packAdopt")(function* (
  input: HubAdoptInput,
  bundle: Uint8Array | null,
) {
  const json = Buffer.from(yield* encodeAdopt(input).pipe(Effect.mapError(unreadable)));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.byteLength);
  return new Uint8Array(Buffer.concat([length, json, bundle ?? new Uint8Array()]));
});

export const unpackAdopt = Effect.fn("hub.unpackAdopt")(function* (body: Uint8Array) {
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const length = bytes.byteLength < 4 ? 0 : bytes.readUInt32BE(0);
  if (length === 0 || 4 + length > bytes.byteLength) return yield* unreadable("short body");
  const input = yield* decodeAdopt(bytes.subarray(4, 4 + length).toString("utf8")).pipe(
    Effect.mapError(unreadable),
  );
  const bundle = bytes.subarray(4 + length);
  return { input, bundle: bundle.byteLength === 0 ? null : bundle };
});
