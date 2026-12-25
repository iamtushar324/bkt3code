/**
 * T3-CUSTOM(expbkt3): the Auto model shadow log: its record file, and the inputs it reads.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  ClaudeAccountsSnapshot,
  ClaudeAccountStatus,
  OrchestrationV2DomainEvent,
  ServerProvider,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  type AutoModelShadowLimitStopRecord,
  appendShadowRecord,
  autoModelShadowEnabled,
  claudeInputFromSnapshot,
  codexInputFromProvider,
  geminiInputFromProvider,
  inputsFrom,
  makeShadowQueue,
  stopUntil,
  usageLimitStopItem,
} from "./AutoModelShadow.ts";

const record = (threadId: string): AutoModelShadowLimitStopRecord => ({
  type: "limit_stop",
  at: "2026-12-17T10:00:00.000Z",
  threadId,
  instanceId: "codex",
  model: "gpt-6.3-astra",
  detail: { runId: null, message: "Usage limit reached", code: null, resetAt: null },
});

it.layer(NodeServices.layer)("appendShadowRecord", (it) => {
  it.effect("appends one JSON line per record and keeps one backup past the size cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-model-shadow-" });
      const file = path.join(dir, "auto-model-shadow.ndjson");

      yield* appendShadowRecord(file, record("a"));
      yield* appendShadowRecord(file, record("b"));
      const lines = (yield* fs.readFileString(file)).trimEnd().split("\n");
      assert.deepStrictEqual(
        lines.map((line) => JSON.parse(line).threadId),
        ["a", "b"],
      );

      yield* appendShadowRecord(file, record("c"), 1);
      assert.strictEqual(JSON.parse(yield* fs.readFileString(file)).threadId, "c");
      const backup = (yield* fs.readFileString(`${file}.1`)).trimEnd().split("\n");
      assert.strictEqual(backup.length, 2);
    }),
  );
});

it.layer(NodeServices.layer)("makeShadowQueue", (it) => {
  it.effect("holds at most its capacity while the writer is stalled, and counts drops", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const queue = yield* makeShadowQueue(2, (_item: number) =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      assert.isTrue(yield* queue.offer(0));
      yield* Deferred.await(started);
      const accepted: boolean[] = [];
      for (let item = 1; item <= 5; item += 1) accepted.push(yield* queue.offer(item));
      assert.deepStrictEqual(accepted, [true, true, false, false, false]);
      assert.strictEqual(queue.dropped(), 3);
    }).pipe(Effect.scoped),
  );
});

describe("autoModelShadowEnabled", () => {
  it("is on unless set to 0, false or off", () => {
    assert.isTrue(autoModelShadowEnabled(undefined));
    assert.isTrue(autoModelShadowEnabled("1"));
    assert.isFalse(autoModelShadowEnabled("0"));
    assert.isFalse(autoModelShadowEnabled(" OFF "));
  });
});

const seat = (name: string, fields: Partial<ClaudeAccountStatus> = {}): ClaudeAccountStatus => ({
  name,
  shortLabel: name,
  eligible: true,
  why: "",
  elected: false,
  auth: "ok",
  sessions: 0,
  ...fields,
});

const snapshot = (profiles: ReadonlyArray<ClaudeAccountStatus>): ClaudeAccountsSnapshot => ({
  enabled: true,
  available: true,
  generatedAt: "2026-12-17T10:00:00.000Z",
  profiles,
});

describe("claudeInputFromSnapshot", () => {
  it("counts subscription seats and takes the best eligible one by place rank", () => {
    const input = claudeInputFromSnapshot(
      snapshot([
        seat("full", { eligible: false, placeRank: 1 }),
        seat("second", { placeRank: 3, fiveHour: { usedPercent: 50 } }),
        seat("first", {
          placeRank: 2,
          fiveHour: { usedPercent: 10 },
          weekly: { usedPercent: 30 },
          ageSec: 12,
        }),
        seat("credits", { credits: { state: "ok" } }),
      ]),
    );
    assert.deepStrictEqual(input, {
      eligibleProfiles: 2,
      totalProfiles: 3,
      bestProfile: "first",
      bestFiveHourUsedPct: 10,
      bestWeeklyUsedPct: 30,
      ageSec: 12,
    });
  });

  it("is unreadable while profiles are off, the switcher is down or still loading", () => {
    assert.isUndefined(claudeInputFromSnapshot({ ...snapshot([seat("a")]), enabled: false }));
    assert.isUndefined(claudeInputFromSnapshot({ ...snapshot([seat("a")]), available: false }));
    assert.isUndefined(claudeInputFromSnapshot(snapshot([])));
  });
});

const provider = (usageLimits: ServerProvider["usageLimits"]) =>
  ({ instanceId: "x", usageLimits }) as unknown as ServerProvider;

const usageWindow = (label: string, usedPercent: number) => ({
  id: label,
  kind: "other" as const,
  label,
  usedPercent,
});

describe("provider usage inputs", () => {
  it("keeps only Antigravity's Gemini windows", () => {
    const gemini = geminiInputFromProvider(
      provider({
        checkedAt: "2026-12-17T10:00:00.000Z",
        windows: [
          usageWindow("Gemini · 5-hour", 40),
          usageWindow("Claude & GPT (shared) · 5-hour", 99),
        ],
      }),
    );
    assert.deepStrictEqual(gemini?.windows, [{ label: "Gemini · 5-hour", usedPct: 40 }]);
  });

  it("reads Codex as reached when a window is at 100%", () => {
    const codex = codexInputFromProvider(
      provider({
        checkedAt: "2026-12-17T10:00:00.000Z",
        windows: [usageWindow("Session", 100), usageWindow("Weekly", 60)],
      }),
    );
    assert.isTrue(codex?.reached);
  });

  it("is unreadable with no usage limits, or a failed probe that kept no windows", () => {
    assert.isUndefined(codexInputFromProvider(undefined));
    assert.isUndefined(codexInputFromProvider(provider(undefined)));
    assert.isUndefined(
      geminiInputFromProvider(
        provider({
          checkedAt: "2026-12-17T10:00:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed" },
        }),
      ),
    );
  });
});

describe("usage-limit stops", () => {
  it("last until the reset time, else one hour", () => {
    assert.strictEqual(
      stopUntil("2026-12-21T07:15:17.061Z", "2026-12-21T21:00:00.000Z"),
      "2026-12-21T21:00:00.000Z",
    );
    assert.strictEqual(stopUntil("2026-12-21T07:15:17.061Z", null), "2026-12-21T08:15:17.061Z");
  });

  it("block Gemini and OpenAI while active, never Claude", () => {
    const limits = {
      checkedAt: "2026-12-21T07:00:00.000Z",
      windows: [usageWindow("Gemini · Weekly", 0), usageWindow("Weekly", 40)],
    };
    const cached = [
      { ...provider(limits), instanceId: "antigravity" },
      { ...provider(limits), instanceId: "codex" },
    ] as unknown as ReadonlyArray<ServerProvider>;
    const stops = new Map([
      ["codex", "2026-12-21T08:00:00.000Z"],
      ["antigravity", "2026-12-21T07:30:00.000Z"],
      ["claudeAgent", "2026-12-21T21:00:00.000Z"],
    ]);
    const before = inputsFrom(snapshot([seat("a")]), cached, stops, "2026-12-21T07:20:00.000Z");
    assert.strictEqual(before.gemini?.stoppedUntil, "2026-12-21T07:30:00.000Z");
    const inputs = inputsFrom(snapshot([seat("a")]), cached, stops, "2026-12-21T07:45:00.000Z");
    assert.strictEqual(inputs.codex?.stoppedUntil, "2026-12-21T08:00:00.000Z");
    assert.isUndefined(inputs.gemini?.stoppedUntil);
    assert.strictEqual(inputs.claude?.eligibleProfiles, 1);
    assert.notProperty(inputs.claude ?? {}, "stoppedUntil");
  });
});

describe("usageLimitStopItem", () => {
  const errorItem = (failureClass: string, status = "failed") =>
    ({
      type: "turn-item.updated",
      threadId: "thread-1",
      payload: {
        type: "error",
        id: "item-1",
        runId: "run-1",
        status,
        failure: { class: failureClass, message: "limit", code: null, retryable: false },
      },
    }) as unknown as OrchestrationV2DomainEvent;

  it("finds the failed usage_limit error item a stopped run leaves, and nothing else", () => {
    assert.strictEqual(usageLimitStopItem(errorItem("usage_limit"))?.id, "item-1");
    assert.isNull(usageLimitStopItem(errorItem("provider_error")));
    assert.isNull(usageLimitStopItem(errorItem("usage_limit", "running")));
  });
});
