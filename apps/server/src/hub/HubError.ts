// T3-CUSTOM(expbkt3): what the hub tells a person when it cannot do something.
import * as Schema from "effect/Schema";

export class HubError extends Schema.TaggedError<HubError>()("HubError", {
  reason: Schema.Literals([
    "unreachable",
    "not_found",
    "forbidden",
    "invalid",
    "no_project",
    "code",
    "failed",
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const isHubError = Schema.is(HubError);

const STATUS = {
  unreachable: 502,
  not_found: 404,
  forbidden: 403,
  invalid: 400,
  no_project: 409,
  code: 422,
  failed: 500,
} as const satisfies Record<HubError["reason"], number>;

export const hubErrorStatus = (error: HubError) => STATUS[error.reason];

/** Wraps an internal failure in the sentence a person reads; the cause stays for the log. */
export const hubFailure =
  (message: string, reason: HubError["reason"] = "failed") =>
  (cause: unknown) =>
    new HubError({ reason, message, cause });
