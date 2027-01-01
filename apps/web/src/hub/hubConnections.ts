// T3-CUSTOM(expbkt3): connects this browser to every runner of the hub, so nobody adds a
// server by hand. Each person gets their own session on a runner, kept in this browser.
import {
  bootstrapRemoteBearerSession,
  fetchRemoteSessionState,
} from "@t3tools/client-runtime/authorization";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  type PlatformConnectionRegistration,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, type HubOverview, type HubRunner } from "@t3tools/contracts";
import { deriveWsBaseUrl } from "@t3tools/shared/advertisedEndpoint";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readTeamClerkToken } from "../state/teamIdentityToken";
import {
  hubOverviewAtom,
  isHubAtom,
  isHubRequestError,
  pairHubRunner,
  readHubOverview,
} from "./hubClient";
import { HUB_RUNNERS_STORAGE_KEY, onHubSignOut } from "./hubSignOut";

const REFRESH_MS = 30_000;
const RETRY_MS = 3_000;
/** A session is replaced this long before it ends, while its runner still answers. */
const RENEW_BEFORE_MS = 24 * 60 * 60_000;

const StoredRunner = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  httpBaseUrl: Schema.String,
  token: Schema.String,
  expiresAt: Schema.Number,
});
type StoredRunner = typeof StoredRunner.Type;
const StoredState = Schema.fromJsonString(
  Schema.Struct({
    userId: Schema.NullOr(Schema.String),
    runners: Schema.Array(StoredRunner),
  }),
);
type StoredState = typeof StoredState.Type;

const EMPTY: StoredState = { userId: null, runners: [] };
const decodeState = Schema.decodeUnknownOption(StoredState);
const encodeState = Schema.encodeSync(StoredState);

const readStored = Option.liftThrowable(() => window.localStorage.getItem(HUB_RUNNERS_STORAGE_KEY));
const writeStored = Option.liftThrowable((state: StoredState) =>
  window.localStorage.setItem(HUB_RUNNERS_STORAGE_KEY, encodeState(state)),
);

const RECHECK_MS = 10 * 60_000;
/** A kept session gets a new one after this many checks without an answer. */
const MAX_SILENT_CHECKS = 3;

let state: StoredState | null = null;
let registrations: ReadonlyArray<PlatformConnectionRegistration> = [];
/** Whether the hub named the person on this page; until then no kept session is used. */
let confirmed = false;
/** Counts the sign-outs, so an answer from before one is dropped. */
let signOuts = 0;
/**
 * Set when another person's connections were here. The registry must see one list without
 * them: it keeps a live socket when a runner only changes its credential.
 */
let mustClose = false;
/** When each runner last accepted its kept session, and how often it gave no answer since. */
const checks = new Map<string, { readonly at: number; readonly silent: number }>();
let refreshing: Promise<void> | null = null;
let nextRefreshAt = 0;

const toRegistration = (runner: StoredRunner) => {
  const connectionId = `hub:${runner.environmentId}`;
  const { environmentId, label, httpBaseUrl } = runner;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({ environmentId, label, connectionId }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
    }),
    credential: new BearerConnectionCredential({ token: runner.token }),
  });
};

const setState = (next: StoredState) => {
  // The registry restarts a connection whose registration is a new object.
  const previous = state?.runners ?? [];
  const unchanged =
    registrations.length === next.runners.length &&
    next.runners.every((runner, index) => runner === previous[index]);
  state = next;
  if (!unchanged) registrations = next.runners.map(toRegistration);
  writeStored(next);
};

const loadState = () => {
  if (state !== null) return state;
  const stored = Option.getOrElse(Option.flatMap(readStored(), decodeState), () => EMPTY);
  state = stored;
  registrations = stored.runners.map(toRegistration);
  return stored;
};

/** Forgets the person in this tab. What is stored stays as it is. */
const resetTab = () => {
  signOuts += 1;
  confirmed = false;
  mustClose = true;
  checks.clear();
  state = null;
  registrations = [];
  appAtomRegistry.set(hubOverviewAtom, null);
  appAtomRegistry.set(isHubAtom, null);
};

/** Forgets every session of this person on the runners: they signed out. */
const clearHubRunners = () => {
  resetTab();
  setState(EMPTY);
};
onHubSignOut(clearHubRunners);

/** Another tab signed out, or somebody else signed in there. */
const followOtherTab = (event: StorageEvent) => {
  if (event.key !== HUB_RUNNERS_STORAGE_KEY || state === null) return;
  const stored = Option.flatMap(Option.fromNullishOr(event.newValue), decodeState);
  if (Option.isSome(stored) && stored.value.userId === state.userId) return;
  resetTab();
  nextRefreshAt = 0;
};
if (typeof window !== "undefined") window.addEventListener("storage", followOtherTab);

/** Whether the runner still accepts the kept session; null when it gave no answer. */
const sessionHolds = (runner: StoredRunner) =>
  Effect.runPromise(
    fetchRemoteSessionState({
      httpBaseUrl: runner.httpBaseUrl,
      bearerToken: runner.token,
    }).pipe(
      Effect.map((session): boolean | null => session.authenticated),
      Effect.orElseSucceed(() => null),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

const pair = async (runner: HubRunner): Promise<StoredRunner> => {
  const identityToken = await readTeamClerkToken();
  const pairing = await pairHubRunner(runner.environmentId);
  const session = await Effect.runPromise(
    bootstrapRemoteBearerSession({
      httpBaseUrl: pairing.httpBaseUrl,
      credential: pairing.credential,
      ...(identityToken === null ? {} : { identityToken }),
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
  return {
    environmentId: runner.environmentId,
    label: runner.label,
    httpBaseUrl: pairing.httpBaseUrl,
    token: session.access_token,
    expiresAt: Date.now() + session.expires_in * 1_000,
  };
};

const connectRunner = async (runner: HubRunner, kept: StoredRunner | undefined) => {
  if (!runner.online) return kept;
  const id = runner.environmentId;
  if (kept !== undefined && kept.expiresAt - Date.now() > RENEW_BEFORE_MS) {
    const last = checks.get(id) ?? { at: 0, silent: 0 };
    if (Date.now() - last.at < RECHECK_MS) return kept;
    const accepted = await sessionHolds(kept);
    if (accepted === true) {
      checks.set(id, { at: Date.now(), silent: 0 });
      return kept;
    }
    // The hub reaches it, so after some tries its address here must be an old one.
    if (accepted === null && last.silent + 1 < MAX_SILENT_CHECKS) {
      checks.set(id, { at: 0, silent: last.silent + 1 });
      return kept;
    }
  }
  try {
    const paired = await pair(runner);
    checks.set(id, { at: Date.now(), silent: 0 });
    return paired;
  } catch (error) {
    console.warn("Could not connect to a runner of the hub", runner.label, error);
    return kept;
  }
};

/** Runners this person added themselves; the hub must not replace those connections. */
const savedByHand = async () => {
  // Loaded late: the catalog is built on the runtime that this module is a part of.
  const { environmentCatalog } = await import("../connection/catalog");
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return null;
  return new Set(
    [...catalog.entries.values()].flatMap(({ target }) =>
      "connectionId" in target && target.connectionId === `hub:${target.environmentId}`
        ? []
        : [target.environmentId],
    ),
  );
};

/** Returns false when something on this page was not ready, so it asks again soon. */
const applyOverview = async (overview: HubOverview): Promise<boolean> => {
  const before = signOuts;
  if (!overview.enabled) {
    appAtomRegistry.set(isHubAtom, false);
    appAtomRegistry.set(hubOverviewAtom, null);
    if (loadState().runners.length > 0) setState(EMPTY);
    return true;
  }
  const byHand = await savedByHand();
  if (byHand === null) return false;
  if (signOuts !== before) return true;
  const current = loadState();
  const isSamePerson = current.userId === overview.userId;
  const linked = overview.runners.filter(
    (runner) => !runner.isHub && !byHand.has(runner.environmentId),
  );
  // Somebody else signed in here: their access must not use the earlier person's sessions.
  const own = isSamePerson
    ? current.runners.filter((kept) =>
        linked.some((runner) => runner.environmentId === kept.environmentId),
      )
    : [];
  if (!isSamePerson) {
    checks.clear();
    mustClose = true;
  }
  // Before anything else waits: a runner that left the list must not connect meanwhile.
  setState({ userId: overview.userId, runners: own });
  confirmed = true;
  appAtomRegistry.set(hubOverviewAtom, overview);
  appAtomRegistry.set(isHubAtom, true);
  // Clerk loads after the app; without its token a runner would refuse the person.
  if (overview.userId !== null && (await readTeamClerkToken()) === null) return false;
  const runners = await Promise.all(
    linked.map((runner) =>
      connectRunner(
        runner,
        own.find((item) => item.environmentId === runner.environmentId),
      ),
    ),
  );
  if (signOuts !== before) return true;
  setState({
    userId: overview.userId,
    runners: runners.filter((runner) => runner !== undefined),
  });
  return true;
};

/** The hub no longer knows this browser's session. */
const isSignedOut = (error: unknown) =>
  isHubRequestError(error) && (error.status === 401 || error.status === 403);

/** Asks the hub now; the page calls it after it changed something. */
export const refreshHub = () => {
  const before = signOuts;
  refreshing ??= readHubOverview()
    .then((overview) => (signOuts === before ? applyOverview(overview) : true))
    .catch((error: unknown) => {
      if (isSignedOut(error)) clearHubRunners();
      // A server from before the hub.
      else if (isHubRequestError(error) && error.status === 404) {
        appAtomRegistry.set(isHubAtom, false);
      } else console.warn("The hub did not answer", error);
      return true;
    })
    .then((ready) => {
      refreshing = null;
      nextRefreshAt = Date.now() + (ready ? REFRESH_MS : RETRY_MS);
    });
  return refreshing;
};

/** Adds the hub's runners to the connections this platform provides. Never waits for the hub. */
export const withHubRunners = <E, R>(
  platform: Effect.Effect<ReadonlyArray<PlatformConnectionRegistration>, E, R>,
) =>
  platform.pipe(
    Effect.map((own) => {
      // Without the primary there is no hub to ask, and its answer would not be its own.
      if (own.length === 0) {
        // An app that never has one is no hub; a primary that is only not ready can be one.
        if (isHostedStaticApp() || isLocalEnvironmentDisabled()) {
          appAtomRegistry.set(isHubAtom, false);
        }
        return own;
      }
      if (Date.now() > nextRefreshAt && document.visibilityState === "visible") {
        void refreshHub();
      }
      if (mustClose) {
        mustClose = false;
        return own;
      }
      if (!confirmed) return own;
      const ids = new Set(own.map((registration) => registration.target.environmentId));
      return [
        ...own,
        ...registrations.filter((registration) => !ids.has(registration.target.environmentId)),
      ];
    }),
  );
