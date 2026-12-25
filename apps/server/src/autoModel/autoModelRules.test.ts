/**
 * T3-CUSTOM(expbkt3): the "Auto" model rule table, first match wins.
 */
import { assert, describe, it } from "@effect/vitest";

import {
  type AutoModelClaudeInput,
  type AutoModelInputs,
  DEFAULT_AUTO_MODEL_RULES,
  pickAutoModel,
} from "./autoModelRules.ts";

const claude = (eligibleProfiles: number, totalProfiles = 7): AutoModelClaudeInput => ({
  eligibleProfiles,
  totalProfiles,
  bestProfile: "tushar",
  bestFiveHourUsedPct: 12.4,
  bestWeeklyUsedPct: 40,
});

const usage = (label: string, usedPct: number) => ({ label, usedPct });

const lowGemini = { windows: [usage("Gemini · 5-hour", 31), usage("Gemini · Weekly", 12)] };

const low: AutoModelInputs = {
  claude: claude(2),
  gemini: lowGemini,
  codex: { windows: [usage("Session", 20), usage("Weekly", 30)], reached: false },
};

describe("pickAutoModel", () => {
  it("picks Claude Opus on the best account while 3 or more seats are eligible", () => {
    const { reason, ...choice } = pickAutoModel({ ...low, claude: claude(3) }, "major");
    assert.deepStrictEqual(choice, {
      ruleId: "claude-headroom",
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      account: "tushar",
    });
    assert.strictEqual(
      reason,
      "3 of 7 Claude accounts eligible (needs 3); best account tushar at 5-hour 12% used, weekly 40% used; picked Claude Opus 5.5 on tushar",
    );
  });

  it("picks Claude Sonnet for a routine session", () => {
    const pick = pickAutoModel({ ...low, claude: claude(5) }, "routine");
    assert.strictEqual(pick.model, "claude-sonnet-5-5");
    assert.include(pick.reason, "picked Claude Sonnet 5.5 on tushar");
  });

  it("falls to Gemini when too few Claude seats are eligible", () => {
    const pick = pickAutoModel(low, "major");
    assert.strictEqual(pick.ruleId, "gemini-headroom");
    assert.strictEqual(pick.instanceId, "antigravity");
    assert.strictEqual(pick.model, "gemini-4-neon");
    assert.strictEqual(pick.account, undefined);
    assert.strictEqual(
      pick.reason,
      "2 of 7 Claude accounts eligible (needs 3); Gemini readable, highest window 31% used; picked Gemini 4 Neon",
    );
  });

  it("skips Gemini when its reading is absent, empty or one window is at 90%", () => {
    const cases: ReadonlyArray<[AutoModelInputs["gemini"], string]> = [
      [undefined, "Gemini usage unreadable"],
      [{ windows: [] }, "Gemini readable but reports no usage windows"],
      [
        { windows: [usage("Gemini · 5-hour", 10), usage("Gemini · Weekly", 90)] },
        "Gemini readable, highest window 90% used (Gemini · Weekly; needs under 90%)",
      ],
    ];
    for (const [gemini, clause] of cases) {
      const pick = pickAutoModel({ ...low, gemini }, "major");
      assert.strictEqual(pick.ruleId, "codex-headroom");
      assert.strictEqual(pick.instanceId, "codex");
      assert.strictEqual(pick.model, "gpt-6.3-astra");
      assert.include(pick.reason, clause);
      assert.include(
        pick.reason,
        "OpenAI readable, no usage-limit stop (highest window 30% used); picked GPT-6.3 Astra",
      );
    }
  });

  it("skips Gemini while a usage-limit stop on it is active", () => {
    const pick = pickAutoModel(
      { ...low, gemini: { ...lowGemini, stoppedUntil: "2026-12-26T00:00:00.000Z" } },
      "major",
    );
    assert.strictEqual(pick.ruleId, "codex-headroom");
    assert.include(pick.reason, "Gemini stopped by a usage limit until 2026-12-26T00:00:00.000Z");
  });

  it("keeps OpenAI when a window shows 100% but no usage-limit stop is active", () => {
    const pick = pickAutoModel(
      { ...low, gemini: undefined, codex: { windows: [usage("Weekly", 100)], reached: true } },
      "major",
    );
    assert.strictEqual(pick.ruleId, "codex-headroom");
    assert.include(pick.reason, "OpenAI readable, no usage-limit stop (highest window 100% used)");
  });

  it("goes to the API-credit last resort when OpenAI is stopped too", () => {
    const pick = pickAutoModel(
      {
        claude: undefined,
        gemini: undefined,
        codex: {
          windows: [usage("Weekly", 100)],
          reached: true,
          stoppedUntil: "2026-12-26T21:54:43.000Z",
        },
      },
      "major",
    );
    assert.strictEqual(pick.ruleId, "last-resort");
    assert.strictEqual(pick.instanceId, "claude-credits");
    assert.strictEqual(pick.model, "claude-opus-5-5");
    assert.strictEqual(
      pick.reason,
      "Every provider is low or unreadable: Claude accounts unreadable; Gemini usage unreadable; OpenAI stopped by a usage limit until 2026-12-26T21:54:43.000Z; picked Claude Opus 5.5 on API credits",
    );
  });

  it("goes to the last resort when OpenAI has no reading", () => {
    const pick = pickAutoModel({ ...low, gemini: undefined, codex: undefined }, "major");
    assert.strictEqual(pick.ruleId, "last-resort");
    assert.include(pick.reason, "OpenAI usage unreadable");
  });

  it("reads its thresholds from the rule table it is given", () => {
    const rules = {
      ...DEFAULT_AUTO_MODEL_RULES,
      claude: { ...DEFAULT_AUTO_MODEL_RULES.claude, minEligibleProfiles: 2 },
    };
    assert.strictEqual(pickAutoModel(low, "major", rules).ruleId, "claude-headroom");
  });
});
