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

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readTeamClerkToken } from "../state/teamIdentityToken";
import { hubOverviewAtom, pairHubRunner, readHubOverview } from "./hubClient";

const STORAGE_KEY = "t3code:hub-runners";
const REFRESH_MS = 30_000;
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

const readStored = Option.liftThrowable(() => window.localStorage.getItem(STORAGE_KEY));
const writeStored = Option.liftThrowable((state: StoredState) =>
  window.localStorage.setItem(STORAGE_KEY, encodeState(state)),
);

let state: StoredState | null = null;
let registrations: ReadonlyArray<PlatformConnectionRegistration> = [];
/** Runners whose kept session this page already tested. */
const checked = new Set<string>();
let refreshing: Promise<void> | null = null;
let refreshedAt = 0;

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

/** Whether the runner still accepts the kept session; no answer counts as accepted. */
const sessionHolds = (runner: StoredRunner) =>
  Effect.runPromise(
    fetchRemoteSessionState({
      httpBaseUrl: runner.httpBaseUrl,
      bearerToken: runner.token,
    }).pipe(
      Effect.map((session) => session.authenticated),
      Effect.orElseSucceed(() => true),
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
  if (kept !== undefined && kept.expiresAt - Date.now() > RENEW_BEFORE_MS) {
    if (checked.has(runner.environmentId)) return kept;
    if (await sessionHolds(kept)) {
      checked.add(runner.environmentId);
      return kept;
    }
  }
  try {
    const paired = await pair(runner);
    checked.add(runner.environmentId);
    return paired;
  } catch (error) {
    console.warn("Could not connect to a runner of the hub", runner.label, error);
    return kept;
  }
};

const applyOverview = async (overview: HubOverview) => {
  appAtomRegistry.set(hubOverviewAtom, overview.enabled ? overview : null);
  const current = loadState();
  if (!overview.enabled) {
    if (current.runners.length > 0) setState(EMPTY);
    return;
  }
  // Somebody else signed in here: their access must not use the earlier person's sessions.
  const own = current.userId === overview.userId ? current.runners : [];
  // Clerk loads after the app; without its token a runner would refuse the person.
  if (overview.userId !== null && (await readTeamClerkToken()) === null) {
    setState({ userId: overview.userId, runners: own });
    return;
  }
  const runners = await Promise.all(
    overview.runners
      .filter((runner) => !runner.isHub)
      .map((runner) =>
        connectRunner(
          runner,
          own.find((item) => item.environmentId === runner.environmentId),
        ),
      ),
  );
  setState({
    userId: overview.userId,
    runners: runners.filter((runner) => runner !== undefined),
  });
};

/** Asks the hub now; the page calls it after it changed something. */
export const refreshHub = () => {
  refreshing ??= readHubOverview()
    .then(applyOverview)
    .catch((error: unknown) => console.warn("The hub did not answer", error))
    .finally(() => {
      refreshing = null;
      refreshedAt = Date.now();
    });
  return refreshing;
};

/** Adds the hub's runners to the connections this platform provides. Never waits for the hub. */
export const withHubRunners = <E, R>(
  platform: Effect.Effect<ReadonlyArray<PlatformConnectionRegistration>, E, R>,
) =>
  platform.pipe(
    Effect.map((own) => {
      loadState();
      // Without the primary there is no hub to ask, and its answer would not be its own.
      if (own.length === 0) return own;
      if (Date.now() - refreshedAt > REFRESH_MS && document.visibilityState === "visible") {
        void refreshHub();
      }
      const ids = new Set(own.map((registration) => registration.target.environmentId));
      return [
        ...own,
        ...registrations.filter((registration) => !ids.has(registration.target.environmentId)),
      ];
    }),
  );
