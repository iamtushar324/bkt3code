/**
 * T3-CUSTOM(expbkt3): "Auto" model shadow mode. Logs what Auto would pick on each new thread,
 * and each run a usage limit stopped, to `<stateDir>/auto-model-shadow.ndjson`. Reads cached
 * state only and changes nothing; see docs/operations/auto-model-shadow.md.
 */
import {
  type ClaudeAccountsSnapshot,
  isProviderNativeSubagentThread,
  type OrchestrationV2DomainEvent,
  type RunId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ClaudeAccountsService } from "../claudeAccounts/ClaudeAccountsService.ts";
import { ServerConfig } from "../config.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import {
  type AutoModelClaudeInput,
  type AutoModelCodexInput,
  type AutoModelGeminiInput,
  type AutoModelInputs,
  type AutoModelPick,
  type AutoModelTier,
  type AutoModelUsageWindow,
  DEFAULT_AUTO_MODEL_RULES,
  pickAutoModel,
} from "./autoModelRules.ts";

export const AUTO_MODEL_SHADOW_FILE = "auto-model-shadow.ndjson";
export const AUTO_MODEL_SHADOW_MAX_BYTES = 20 * 1024 * 1024;
export const AUTO_MODEL_SHADOW_LOG_SCOPE = "auto-model.shadow";

/** Run models remembered for limit stops; older runs fall back to one indexed read. */
const MAX_REMEMBERED_RUNS = 4_096;
/** Usage-limit turn items already logged, so a rewrite of the same item logs once. */
const MAX_REMEMBERED_LIMIT_ITEMS = 1_024;
/** Records waiting for the file; past this a stalled writer drops new records, never queues. */
export const MAX_QUEUED_SHADOW_RECORDS = 256;
/** How long a usage-limit stop with no reset time blocks its provider instance. */
export const STOP_WITHOUT_RESET_MS = 60 * 60 * 1000;

/** Provider instance id -> ISO time until which its last usage-limit stop blocks it. */
export type ActiveStops = ReadonlyMap<string, string>;

/** The time a stop lasts until: its reset time, else one hour after it. */
export function stopUntil(at: string, resetAt: string | null): string {
  if (resetAt !== null) return resetAt;
  const later = DateTime.add(DateTime.makeUnsafe(at), { milliseconds: STOP_WITHOUT_RESET_MS });
  return DateTime.formatIso(later);
}

function activeStopUntil(stops: ActiveStops, instanceId: string, now: string): string | undefined {
  const until = stops.get(instanceId);
  if (until === undefined) return undefined;
  const ms = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));
  return ms(until) > ms(now) ? until : undefined;
}

export interface AutoModelShadowPickRecord {
  readonly type: "pick";
  readonly at: string;
  readonly threadId: string;
  readonly actual: { readonly instanceId: string; readonly model: string };
  readonly pick: {
    readonly ruleId: AutoModelPick["ruleId"];
    readonly instanceId: string;
    readonly model: string;
    readonly account: string | null;
    readonly reason: string;
  };
  readonly tier: AutoModelTier;
  readonly geminiReadingPresent: boolean;
  readonly inputs: AutoModelInputs;
}

export interface AutoModelShadowLimitStopRecord {
  readonly type: "limit_stop";
  readonly at: string;
  readonly threadId: string;
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly detail: {
    readonly runId: string | null;
    readonly message: string;
    readonly code: string | null;
    readonly resetAt: string | null;
  };
}

export type AutoModelShadowRecord = AutoModelShadowPickRecord | AutoModelShadowLimitStopRecord;

export function autoModelShadowEnabled(
  configured: string | undefined = process.env.T3_AUTO_MODEL_SHADOW,
): boolean {
  return (
    configured === undefined || !["0", "false", "off"].includes(configured.trim().toLowerCase())
  );
}

const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Appends one record, first moving a file above `maxBytes` to `<file>.1`. */
export const appendShadowRecord = Effect.fn("AutoModelShadow.appendShadowRecord")(function* (
  filePath: string,
  record: AutoModelShadowRecord,
  maxBytes: number = AUTO_MODEL_SHADOW_MAX_BYTES,
) {
  const fs = yield* FileSystem.FileSystem;
  const size = yield* fs.stat(filePath).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => 0),
  );
  if (size > maxBytes) yield* fs.rename(filePath, `${filePath}.1`);
  const line = yield* encodeRecord(record);
  yield* fs.writeFileString(filePath, `${line}\n`, { flag: "a" });
});

/**
 * Undefined while account profiles are off, the switcher is unreadable or has not answered
 * yet. The API-credit fallback (the seat with `credits`) is not a subscription seat.
 */
export function claudeInputFromSnapshot(
  snapshot: ClaudeAccountsSnapshot,
): AutoModelClaudeInput | undefined {
  if (!snapshot.enabled || !snapshot.available) return undefined;
  const seats = snapshot.profiles.filter((profile) => profile.credits === undefined);
  if (seats.length === 0) return undefined;
  const eligible = seats.filter((profile) => profile.eligible);
  const order = (profile: (typeof seats)[number]) =>
    profile.placeRank ?? profile.rank ?? Number.MAX_SAFE_INTEGER;
  let best: (typeof seats)[number] | undefined;
  for (const profile of eligible) {
    if (best === undefined || order(profile) < order(best)) best = profile;
  }
  return {
    eligibleProfiles: eligible.length,
    totalProfiles: seats.length,
    ...(best === undefined ? {} : { bestProfile: best.name }),
    ...(best?.fiveHour === undefined ? {} : { bestFiveHourUsedPct: best.fiveHour.usedPercent }),
    ...(best?.weekly === undefined ? {} : { bestWeeklyUsedPct: best.weekly.usedPercent }),
    ...(best?.ageSec === undefined ? {} : { ageSec: best.ageSec }),
  };
}

interface UsageWindowsReading {
  readonly windows: ReadonlyArray<AutoModelUsageWindow>;
  readonly checkedAt: string;
}

function usageWindows(
  provider: ServerProvider | undefined,
  keep: (label: string) => boolean,
): UsageWindowsReading | undefined {
  const limits = provider?.usageLimits;
  if (limits === undefined) return undefined;
  const windows: AutoModelUsageWindow[] = [];
  for (const window of limits.windows) {
    if (window === undefined || !keep(window.label)) continue;
    windows.push({
      label: window.label,
      usedPct: window.usedPercent,
      ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
    });
  }
  // A failed probe keeps its last good windows; with none left there is nothing to read.
  if (limits.unavailable !== undefined && windows.length === 0) return undefined;
  return { windows, checkedAt: limits.checkedAt };
}

/** Antigravity also meters Claude and GPT ("Claude & GPT (shared)"); only Gemini windows count. */
export function geminiInputFromProvider(
  provider: ServerProvider | undefined,
): AutoModelGeminiInput | undefined {
  return usageWindows(provider, (label) => label.startsWith("Gemini"));
}

/** Codex reports no "reached" flag; a window at 100% is its limit. */
export function codexInputFromProvider(
  provider: ServerProvider | undefined,
): AutoModelCodexInput | undefined {
  const read = usageWindows(provider, () => true);
  if (read === undefined) return undefined;
  return { ...read, reached: read.windows.some((window) => window.usedPct >= 100) };
}

/**
 * `stops` blocks Gemini and OpenAI while a stop is active at `now`. Claude is not blocked by a
 * stop: one account's limit does not stop Claude, because the account switcher moves the thread.
 */
export function inputsFrom(
  snapshot: ClaudeAccountsSnapshot,
  providers: ReadonlyArray<ServerProvider>,
  stops: ActiveStops,
  now: string,
): AutoModelInputs {
  const byInstance = (instanceId: string) =>
    providers.find((provider) => provider.instanceId === instanceId);
  const withStop = <A extends object>(input: A | undefined, instanceId: string) => {
    if (input === undefined) return undefined;
    const until = activeStopUntil(stops, instanceId, now);
    return until === undefined ? input : { ...input, stoppedUntil: until };
  };
  const { gemini, codex } = DEFAULT_AUTO_MODEL_RULES;
  return {
    claude: claudeInputFromSnapshot(snapshot),
    gemini: withStop(geminiInputFromProvider(byInstance(gemini.instanceId)), gemini.instanceId),
    codex: withStop(codexInputFromProvider(byInstance(codex.instanceId)), codex.instanceId),
  };
}

export function pickRecord(
  event: Extract<OrchestrationV2DomainEvent, { type: "thread.created" }>,
  inputs: AutoModelInputs,
  tier: AutoModelTier = "major",
): AutoModelShadowPickRecord {
  const pick = pickAutoModel(inputs, tier);
  return {
    type: "pick",
    at: DateTime.formatIso(event.occurredAt),
    threadId: event.threadId,
    actual: {
      instanceId: event.payload.modelSelection.instanceId,
      model: event.payload.modelSelection.model,
    },
    pick: {
      ruleId: pick.ruleId,
      instanceId: pick.instanceId,
      model: pick.model,
      account: pick.account ?? null,
      reason: pick.reason,
    },
    tier,
    geminiReadingPresent: inputs.gemini !== undefined,
    inputs,
  };
}

/** The provider instance and model a run was sent to. */
export interface RunModel {
  readonly instanceId: string;
  readonly model: string;
}

type UsageLimitTurnItemEvent = Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>;
type UsageLimitErrorItem = Extract<UsageLimitTurnItemEvent["payload"], { type: "error" }>;

/** The failed `usage_limit` error item a stopped run leaves, or null for any other event. */
export function usageLimitStopItem(event: OrchestrationV2DomainEvent): UsageLimitErrorItem | null {
  if (event.type !== "turn-item.updated") return null;
  const item = event.payload;
  if (item.type !== "error" || item.status !== "failed") return null;
  return item.failure.class === "usage_limit" ? item : null;
}

export function limitStopRecord(
  event: OrchestrationV2DomainEvent,
  item: UsageLimitErrorItem,
  run: RunModel | undefined,
): AutoModelShadowLimitStopRecord {
  return {
    type: "limit_stop",
    at: DateTime.formatIso(event.occurredAt),
    threadId: event.threadId,
    instanceId: run?.instanceId ?? event.providerInstanceId ?? null,
    model: run?.model ?? null,
    detail: {
      runId: item.runId,
      message: item.failure.message,
      code: item.failure.code,
      resetAt: item.failure.resetAt ?? null,
    },
  };
}

export interface ShadowQueue<A> {
  /** False when the queue is full: the item is dropped, and the drop is counted. */
  readonly offer: (item: A) => Effect.Effect<boolean>;
  readonly dropped: () => number;
}

/** A dropping queue with one worker: a stalled `process` holds at most `capacity` items. */
export const makeShadowQueue = Effect.fn("AutoModelShadow.makeShadowQueue")(function* <A>(
  capacity: number,
  process: (item: A) => Effect.Effect<void>,
): Effect.fn.Return<ShadowQueue<A>, never, Scope.Scope> {
  const queue = yield* Queue.dropping<A>(capacity);
  yield* Effect.forkScoped(Effect.forever(Queue.take(queue).pipe(Effect.flatMap(process))));
  let dropped = 0;
  const offer = (item: A) =>
    Queue.offer(queue, item).pipe(
      Effect.tap((accepted) =>
        Effect.sync(() => {
          if (!accepted) dropped += 1;
        }),
      ),
    );
  return { offer, dropped: () => dropped };
});

type ShadowRequest =
  | {
      readonly kind: "pick";
      readonly event: Extract<OrchestrationV2DomainEvent, { type: "thread.created" }>;
      readonly record: AutoModelShadowPickRecord;
    }
  | {
      readonly kind: "limit_stop";
      readonly event: OrchestrationV2DomainEvent;
      readonly item: UsageLimitErrorItem;
      readonly run: RunModel | undefined;
    };

const annotate = Effect.annotateLogs({ scope: AUTO_MODEL_SHADOW_LOG_SCOPE });

/** Bounded insertion-order memory: the oldest entry goes first. */
function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!autoModelShadowEnabled()) {
      yield* Effect.logInfo("auto-model shadow disabled by T3_AUTO_MODEL_SHADOW").pipe(annotate);
      return;
    }

    const eventSink = yield* EventSinkV2;
    const projections = yield* ProjectionStoreV2;
    const providers = yield* ProviderRegistry;
    const claudeAccounts = yield* ClaudeAccountsService;
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(config.stateDir, AUTO_MODEL_SHADOW_FILE);

    const write = (record: AutoModelShadowRecord) =>
      Effect.provideService(appendShadowRecord(filePath, record), FileSystem.FileSystem, fs);

    /** A run this stream did not see start (it began before the server did): one indexed read. */
    const readRunModel = (threadId: ThreadId, runId: RunId) =>
      projections.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
        Effect.map(({ runs }): RunModel | undefined => {
          const run = runs[0];
          if (run === undefined) return undefined;
          return { instanceId: run.providerInstanceId, model: run.modelSelection.model };
        }),
        Effect.orElseSucceed(() => undefined),
      );

    const handle = Effect.fn("AutoModelShadow.handle")(function* (request: ShadowRequest) {
      if (request.kind === "pick") {
        const { record } = request;
        yield* write(record);
        yield* Effect.logInfo("auto-model shadow pick", {
          threadId: record.threadId,
          actual: record.actual,
          pick: record.pick,
          tier: record.tier,
          geminiReadingPresent: record.geminiReadingPresent,
        }).pipe(annotate);
        return;
      }
      const { event, item } = request;
      let run = request.run;
      if (run === undefined && item.runId !== null) {
        run = yield* readRunModel(event.threadId, item.runId);
      }
      const record = limitStopRecord(event, item, run);
      yield* write(record);
      yield* Effect.logInfo("auto-model shadow limit stop", {
        threadId: record.threadId,
        instanceId: record.instanceId,
        model: record.model,
        code: record.detail.code,
      }).pipe(annotate);
    });

    const processRequest = (request: ShadowRequest) =>
      handle(request).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("auto-model shadow record failed", {
            kind: request.kind,
            threadId: request.event.threadId,
            cause: Cause.pretty(cause),
          }).pipe(annotate),
        ),
      );
    const queue = yield* makeShadowQueue(MAX_QUEUED_SHADOW_RECORDS, processRequest);
    const enqueue = (request: ShadowRequest): Effect.Effect<void> =>
      queue.offer(request).pipe(
        Effect.flatMap((accepted) => {
          const dropped = queue.dropped();
          return accepted || (dropped !== 1 && dropped % 100 !== 0)
            ? Effect.void
            : Effect.logWarning("auto-model shadow queue full; record dropped", {
                kind: request.kind,
                dropped,
              }).pipe(annotate);
        }),
      );

    const runs = new Map<string, RunModel>();
    const loggedLimitItems = new Map<string, true>();
    const stops = new Map<string, string>();

    /** Only in-memory work here: the stream carries every domain event. */
    const onEvent = (event: OrchestrationV2DomainEvent): Effect.Effect<void> => {
      switch (event.type) {
        case "thread.created":
          if (isProviderNativeSubagentThread(event.payload)) return Effect.void;
          // Inputs are read now, at creation, so a slow writer cannot age them.
          return Effect.gen(function* () {
            const snapshot = yield* claudeAccounts.snapshot();
            const cached = yield* providers.getProviders;
            const now = DateTime.formatIso(event.occurredAt);
            const record = pickRecord(event, inputsFrom(snapshot, cached, stops, now));
            yield* enqueue({ kind: "pick", event, record });
          });
        case "run.created":
        case "run.updated":
          remember(
            runs,
            event.payload.id,
            {
              instanceId: event.payload.providerInstanceId,
              model: event.payload.modelSelection.model,
            },
            MAX_REMEMBERED_RUNS,
          );
          return Effect.void;
        case "turn-item.updated": {
          const item = usageLimitStopItem(event);
          if (item === null || loggedLimitItems.has(item.id)) return Effect.void;
          remember(loggedLimitItems, item.id, true, MAX_REMEMBERED_LIMIT_ITEMS);
          const run = item.runId === null ? undefined : runs.get(item.runId);
          const instanceId = run?.instanceId ?? event.providerInstanceId;
          if (instanceId !== undefined && instanceId !== null) {
            const at = DateTime.formatIso(event.occurredAt);
            stops.set(instanceId, stopUntil(at, item.failure.resetAt ?? null));
          }
          return enqueue({ kind: "limit_stop", event, item, run });
        }
        default:
          return Effect.void;
      }
    };

    // Subscribe from the current head: only threads created from now on are logged.
    const afterSequence = yield* eventSink.latestSequence().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("auto-model shadow could not read the event head", {
          cause: Cause.pretty(cause),
        }).pipe(annotate, Effect.as(undefined)),
      ),
    );
    if (afterSequence === undefined) return;

    yield* forkParked(
      eventSink.stream({ afterSequence }).pipe(
        Stream.runForEach((stored) =>
          onEvent(stored.event).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("auto-model shadow event failed", {
                type: stored.event.type,
                cause: Cause.pretty(cause),
              }).pipe(annotate),
            ),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("auto-model shadow event stream failed", {
            cause: Cause.pretty(cause),
          }).pipe(annotate),
        ),
      ),
    );
    yield* Effect.logInfo("auto-model shadow on", { file: filePath }).pipe(annotate);
  }),
);
