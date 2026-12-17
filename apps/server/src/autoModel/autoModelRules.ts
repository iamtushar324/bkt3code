/**
 * T3-CUSTOM(expbkt3): the "Auto" model rules. Pure: from the limits left, pick the model,
 * instance and Claude account in the order Claude, Gemini, OpenAI, then API credits, with a
 * reason that carries the numbers. Step 2 can move `DEFAULT_AUTO_MODEL_RULES` into settings.
 */

export type AutoModelTier = "major" | "routine";

export interface AutoModelUsageWindow {
  readonly label: string;
  /** Percent of the window used, 0-100. */
  readonly usedPct: number;
  readonly resetsAt?: string;
}

/** The Claude subscription seats, from the cached `claude-autoswitch` status. */
export interface AutoModelClaudeInput {
  /** Seats Auto placement would put a new session on now. */
  readonly eligibleProfiles: number;
  /** Subscription seats; the API-credit fallback is not counted. */
  readonly totalProfiles: number;
  readonly bestProfile?: string;
  readonly bestFiveHourUsedPct?: number;
  readonly bestWeeklyUsedPct?: number;
  /** Age of the switcher's usage figures for the best seat, in seconds. */
  readonly ageSec?: number;
}

/** The Antigravity (Gemini) provider instance's usage windows. */
export interface AutoModelGeminiInput {
  readonly windows: ReadonlyArray<AutoModelUsageWindow>;
  readonly checkedAt?: string;
}

/** The Codex (OpenAI) provider instance's usage windows. */
export interface AutoModelCodexInput {
  readonly windows: ReadonlyArray<AutoModelUsageWindow>;
  /** A window is at its limit. */
  readonly reached: boolean;
  readonly checkedAt?: string;
}

/** Each field is undefined when its reading is missing or unreadable. */
export interface AutoModelInputs {
  readonly claude?: AutoModelClaudeInput | undefined;
  readonly gemini?: AutoModelGeminiInput | undefined;
  readonly codex?: AutoModelCodexInput | undefined;
}

export type AutoModelRuleId =
  | "claude-headroom"
  | "gemini-headroom"
  | "codex-headroom"
  | "last-resort";

export interface AutoModelPick {
  readonly ruleId: AutoModelRuleId;
  readonly instanceId: string;
  readonly model: string;
  readonly account?: string;
  readonly reason: string;
}

export interface AutoModelRules {
  readonly claude: {
    readonly instanceId: string;
    /** Claude is picked only while at least this many seats are eligible. */
    readonly minEligibleProfiles: number;
    readonly models: { readonly major: string; readonly routine: string };
    readonly labels: { readonly major: string; readonly routine: string };
  };
  readonly gemini: {
    readonly instanceId: string;
    readonly model: string;
    readonly label: string;
    /** Every window must be below this percent used. */
    readonly maxWindowUsedPct: number;
  };
  readonly codex: {
    readonly instanceId: string;
    readonly model: string;
    readonly label: string;
    /** Every window must be below this percent used. */
    readonly maxWindowUsedPct: number;
  };
  readonly lastResort: {
    readonly instanceId: string;
    readonly model: string;
    readonly label: string;
  };
}

export const DEFAULT_AUTO_MODEL_RULES: AutoModelRules = {
  claude: {
    instanceId: "claudeAgent",
    minEligibleProfiles: 3,
    models: { major: "claude-opus-5-5", routine: "claude-sonnet-5-5" },
    labels: { major: "Claude Opus 5.5", routine: "Claude Sonnet 5.5" },
  },
  gemini: {
    instanceId: "antigravity",
    model: "gemini-4-neon",
    label: "Gemini 4 Neon",
    maxWindowUsedPct: 90,
  },
  codex: {
    instanceId: "codex",
    model: "gpt-6.1-sol",
    label: "GPT-6.1 Sol",
    maxWindowUsedPct: 90,
  },
  lastResort: {
    instanceId: "claude-credits",
    model: "claude-opus-5-5",
    label: "Claude Opus 5.5 on API credits",
  },
};

const pct = (value: number): string => `${Math.round(value)}%`;

function highestWindow(
  windows: ReadonlyArray<AutoModelUsageWindow>,
): AutoModelUsageWindow | undefined {
  let highest: AutoModelUsageWindow | undefined;
  for (const window of windows) {
    if (highest === undefined || window.usedPct > highest.usedPct) highest = window;
  }
  return highest;
}

function claudeClause(claude: AutoModelClaudeInput | undefined, rules: AutoModelRules): string {
  if (claude === undefined) return "Claude accounts unreadable";
  const counts = `${claude.eligibleProfiles} of ${claude.totalProfiles}`;
  return `${counts} Claude accounts eligible (needs ${rules.claude.minEligibleProfiles})`;
}

function claudeBestClause(claude: AutoModelClaudeInput): string | undefined {
  if (claude.bestProfile === undefined) return undefined;
  const parts: string[] = [];
  if (claude.bestFiveHourUsedPct !== undefined) {
    parts.push(`5-hour ${pct(claude.bestFiveHourUsedPct)} used`);
  }
  if (claude.bestWeeklyUsedPct !== undefined) {
    parts.push(`weekly ${pct(claude.bestWeeklyUsedPct)} used`);
  }
  return parts.length === 0
    ? `best account ${claude.bestProfile}`
    : `best account ${claude.bestProfile} at ${parts.join(", ")}`;
}

function windowsClause(
  name: string,
  input: { readonly windows: ReadonlyArray<AutoModelUsageWindow> } | undefined,
  maxWindowUsedPct: number,
): string {
  if (input === undefined) return `${name} usage unreadable`;
  const highest = highestWindow(input.windows);
  if (highest === undefined) return `${name} readable but reports no usage windows`;
  const clause = `${name} readable, highest window ${pct(highest.usedPct)} used`;
  return highest.usedPct < maxWindowUsedPct
    ? clause
    : `${clause} (${highest.label}; needs under ${pct(maxWindowUsedPct)})`;
}

function codexClause(codex: AutoModelCodexInput | undefined, rules: AutoModelRules): string {
  if (codex?.reached === true) {
    const highest = highestWindow(codex.windows);
    return highest === undefined
      ? "OpenAI limit reached"
      : `OpenAI limit reached (${highest.label} ${pct(highest.usedPct)} used)`;
  }
  return windowsClause("OpenAI", codex, rules.codex.maxWindowUsedPct);
}

function windowsHaveHeadroom(
  windows: ReadonlyArray<AutoModelUsageWindow>,
  maxWindowUsedPct: number,
): boolean {
  return windows.length > 0 && windows.every((window) => window.usedPct < maxWindowUsedPct);
}

/**
 * What Auto would pick for the next session of `tier`; the first rule that matches wins.
 * A provider that reports no usage windows has no headroom to prove, so its rule does not match.
 */
export function pickAutoModel(
  inputs: AutoModelInputs,
  tier: AutoModelTier,
  rules: AutoModelRules = DEFAULT_AUTO_MODEL_RULES,
): AutoModelPick {
  const { claude, gemini, codex } = inputs;
  const clauses: string[] = [claudeClause(claude, rules)];

  if (claude !== undefined && claude.eligibleProfiles >= rules.claude.minEligibleProfiles) {
    const best = claudeBestClause(claude);
    if (best !== undefined) clauses.push(best);
    const label = rules.claude.labels[tier];
    const target = claude.bestProfile === undefined ? label : `${label} on ${claude.bestProfile}`;
    clauses.push(`picked ${target}`);
    return {
      ruleId: "claude-headroom",
      instanceId: rules.claude.instanceId,
      model: rules.claude.models[tier],
      ...(claude.bestProfile === undefined ? {} : { account: claude.bestProfile }),
      reason: clauses.join("; "),
    };
  }

  clauses.push(windowsClause("Gemini", gemini, rules.gemini.maxWindowUsedPct));
  if (gemini !== undefined && windowsHaveHeadroom(gemini.windows, rules.gemini.maxWindowUsedPct)) {
    clauses.push(`picked ${rules.gemini.label}`);
    return {
      ruleId: "gemini-headroom",
      instanceId: rules.gemini.instanceId,
      model: rules.gemini.model,
      reason: clauses.join("; "),
    };
  }

  clauses.push(codexClause(codex, rules));
  if (
    codex !== undefined &&
    !codex.reached &&
    windowsHaveHeadroom(codex.windows, rules.codex.maxWindowUsedPct)
  ) {
    clauses.push(`picked ${rules.codex.label}`);
    return {
      ruleId: "codex-headroom",
      instanceId: rules.codex.instanceId,
      model: rules.codex.model,
      reason: clauses.join("; "),
    };
  }

  clauses.push(`picked ${rules.lastResort.label}`);
  return {
    ruleId: "last-resort",
    instanceId: rules.lastResort.instanceId,
    model: rules.lastResort.model,
    reason: `Every provider is low or unreadable: ${clauses.join("; ")}`,
  };
}
