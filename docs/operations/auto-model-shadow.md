# Auto model: shadow mode (step 1)

TEC-2233 adds an "Auto" model option that picks the model and provider account from the limits left. Step 1, built here, is shadow mode only: the server works out what Auto would pick and writes it to a log with the reason. It changes no real pick, no setting, no UI and no session.

Code: `apps/server/src/autoModel/` (`autoModelRules.ts` is the pure rule table, `AutoModelShadow.ts` the listener). It is registered with one marked line in `layerForkApplication` in `apps/server/src/server.ts`.

## What it logs

One JSON line per record in `<stateDir>/auto-model-shadow.ndjson`. On bkt3 that is `/home/ubuntu/.t3/nextbkt3-dev/userdata/auto-model-shadow.ndjson`; on expbkt3, `/home/ubuntu/.t3/expbkt3-dev/userdata/auto-model-shadow.ndjson`.

`pick`, on each new thread (`thread.created`). Provider-native subagent threads (a Claude Task child, for example) are skipped, because no person picked their model.

```json
{
  "type": "pick",
  "at": "2026-12-17T10:00:00.000Z",
  "threadId": "…",
  "actual": { "instanceId": "claudeAgent", "model": "claude-opus-5-5" },
  "pick": {
    "ruleId": "gemini-headroom",
    "instanceId": "antigravity",
    "model": "gemini-4-neon",
    "account": null,
    "reason": "2 of 7 Claude accounts eligible (needs 3); Gemini readable, highest window 31% used; picked Gemini 4 Neon"
  },
  "tier": "major",
  "geminiReadingPresent": true,
  "inputs": { "claude": { … }, "gemini": { … }, "codex": { … } }
}
```

`limit_stop`, on each run that a provider usage limit stopped: the failed `error` turn item of class `usage_limit` that `ProviderEventIngestor` writes for a failed `turn.terminal`. These lines are the comparison data for the shadow week: did the threads Auto would have moved hit a limit?

```json
{
  "type": "limit_stop",
  "at": "…",
  "threadId": "…",
  "instanceId": "codex",
  "model": "gpt-6.3-astra",
  "detail": { "runId": "…", "message": "…", "code": "…", "resetAt": "…" }
}
```

Each record also goes to the server log with the annotation `scope: auto-model.shadow`:

```bash
journalctl -u t3-nextbkt3.service | grep auto-model
```

## Inputs (cached state only)

- **Claude seats**: `ClaudeAccountsService.snapshot()`, the `claude-autoswitch --status` result it already polls every 15 s. It counts subscription seats only; the API-credit seat is left out. The best seat is the eligible one with the lowest place rank. Unreadable while account profiles are off, the switcher is down, or its first answer has not come.
- **Gemini**: the cached `usageLimits` of provider instance `antigravity`, only the windows whose label starts with `Gemini` (Antigravity also meters "Claude & GPT (shared)"). Unreadable with no `usageLimits`, or after a failed probe that kept no windows.
- **OpenAI**: the cached `usageLimits` of provider instance `codex`. Unreadable with no `usageLimits`, or after a failed probe that kept no windows. `reached` (a window at 100%) is logged only: in shadow week 1 the `Weekly` window showed 100% from 23 Dec while Codex runs still completed.
- **Usage-limit stops**: the listener remembers the last usage-limit stop per provider instance until its `resetAt`, or for one hour when it has none. An active stop on `antigravity` or `codex` sets `stoppedUntil` on that input. A stop on `claudeAgent` blocks nothing: it hits one account, and the account switcher moves the thread (21 Dec: 221 Claude runs completed after the first stop). The stops live in memory only: a server restart forgets them, because the listener starts empty and reads events from the current head.

No subprocess and no network call per event. A limit stop on a run that started before the server did costs one indexed read of that run, to find its model.

## Rule table

`DEFAULT_AUTO_MODEL_RULES` in `autoModelRules.ts`. First match wins, in the order Claude, Gemini, OpenAI.

1. `claude-headroom`: Claude is readable and 3 or more seats are eligible. Picks `claudeAgent` with `claude-opus-5-5` (major) or `claude-sonnet-5-5` (routine), on the best seat.
2. `gemini-headroom`: Gemini is readable, has no active stop, has at least one window, and every window is under 90% used. Picks `antigravity` with `gemini-4-neon`.
3. `codex-headroom`: OpenAI is readable and has no active stop. Picks `codex` with `gpt-6.3-astra`.
4. `last-resort`: nothing above matched. Picks `claude-credits` (API credits) with `claude-opus-5-5`. The reason lists each provider's state.

Shadow mode always passes the `major` tier.

## Kill switch and file size

- Set `T3_AUTO_MODEL_SHADOW=0` (or `false`, `off`) in the service environment and restart to turn it off. It is on by default.
- When the file is larger than 20 MB, the next append first renames it to `auto-model-shadow.ndjson.1`, which replaces the earlier backup.
- Every failure inside the shadow is caught and logged under `scope: auto-model.shadow`. The listener only queues work, and a background worker does the reads and the write, so it never fails or delays thread creation.

## Not built yet (step 2)

Acting on the pick, an "Auto" entry in the model picker, and settings for the rule table are not built. Shadow week 1 (17 to 24 Dec 2026) changed the OpenAI rule and model; shadow week 2 checks the new rules before step 2.
