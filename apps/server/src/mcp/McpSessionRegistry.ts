// T3-CUSTOM(expbkt3): BEGIN — T3 MCP control plane: credentials now carry an actor identity,
// personal upstream MCP integrations, and login-bound lifetimes (see imports and fields below).
/**
 * T3-CUSTOM(expbkt3): Issues and revokes capability-scoped credentials for the
 * experimental T3 MCP endpoint.
 */
import {
  ProviderInstanceId,
  ThreadId,
  userIdFromSubject,
  type AuthSessionId,
  type PersonalMcpProfile,
  type PersonalMcpSettingsError,
  type UserId,
} from "@t3tools/contracts";
// T3-CUSTOM(expbkt3): fork credential fingerprints still hash synchronously with node:crypto.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- fork fingerprints run in plain synchronous helpers; Effect Crypto is effectful.
import * as NodeCrypto from "node:crypto";
// T3-CUSTOM(expbkt3): END
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime"; // T3-CUSTOM(expbkt3): login expiry math.
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream"; // T3-CUSTOM(expbkt3): watch auth session changes to revoke credentials on logout.
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as SessionStore from "../auth/SessionStore.ts"; // T3-CUSTOM(expbkt3): tie MCP credentials to logins.
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts"; // T3-CUSTOM(expbkt3): external MCP on/off switch.
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { managedToolyardActor } from "../toolyard/ToolyardIntegration.ts"; // T3-CUSTOM(expbkt3): local Toolyard profiles retain the authenticated local boundary.
import { configuredUpstreamServers } from "./McpUpstreamConfiguration.ts"; // T3-CUSTOM(expbkt3): read-only configuration inspection.
import * as UserMcpProfileStore from "./UserMcpProfileStore.ts"; // T3-CUSTOM(expbkt3): personal MCP integrations + external tokens.
import { settingsCredentialClientScope } from "./clientAccess.expbkt3.ts"; // T3-CUSTOM(expbkt3): Settings credentials are upstream MCP clients.
import { routineSpan } from "@t3tools/shared/observability";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  // T3-CUSTOM(expbkt3): BEGIN — actor identity for control-plane capabilities.
  readonly actorUserId?: UserId | null;
  /** T3-CUSTOM(expbkt3): accepted only through the authenticated manager route. */
  readonly backgroundGrantHash?: string | undefined;
  // T3-CUSTOM(expbkt3): END
  /** False omits the preview capability wherever the token is honored. Defaults to full access. */
  readonly browserToolsAvailable?: boolean;
  /**
   * Capabilities the caller gates ("preview", "device").
   * T3-CUSTOM(expbkt3): fork call sites that predate upstream's caller-side gate
   * omit it and keep the fork's previous unconditional preview grant.
   */
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly subagent?: boolean;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
  /** T3-CUSTOM(expbkt3): when the login backing this credential expires. */
  readonly expiresAt: number;
}

/** An authenticated login that keeps a provider MCP credential authorized. */
export interface McpLoginBinding {
  readonly sessionId: AuthSessionId;
  readonly expiresAtMillis: number;
}

export interface McpSessionRegistryShape {
  /** T3-CUSTOM(expbkt3): inspect current configuration without rotating any credentials. */
  readonly inspectUpstreamServers?: (
    request: Pick<McpCredentialRequest, "actorUserId" | "providerInstanceId">,
  ) => Effect.Effect<ReadonlyArray<McpProviderSession.McpUpstreamServerConfig> | undefined>;
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  // T3-CUSTOM(expbkt3): external-user/operator credentials resolve to thread-less client scopes.
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeLogin: (authSessionId: AuthSessionId) => Effect.Effect<void>; // T3-CUSTOM(expbkt3): revoke on logout.
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("t3/mcp/McpSessionRegistry") {}

interface AliveMark {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

interface CredentialRecord {
  readonly tokenHash: string;
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  // T3-CUSTOM(expbkt3): BEGIN — a credential's lifetime is now tied to the login(s) that
  // produced it, not just liveness pings.
  /**
   * The authenticated logins this credential was issued from. `undefined` means
   * the credential is not login-derived (single-user/unrestricted local mode)
   * and is governed only by the absolute backstop lifetime.
   */
  readonly loginSessionIds: ReadonlySet<AuthSessionId> | undefined;
  /**
   * T3-CUSTOM(expbkt3): when the login backing this credential expires. Lives
   * on the record because upstream removed `expiresAt` from McpInvocationScope.
   */
  readonly expiresAt: number;
  // T3-CUSTOM(expbkt3): END
  readonly lastAlive: AliveMark;
  /** Set when a request finds the token idle; only `touch` clears it, whatever the clocks do. */
  readonly expired: boolean;
}

interface RegistryState {
  readonly records: ReadonlyMap<string, CredentialRecord>;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  // T3-CUSTOM(expbkt3): BEGIN — backstop lifetime for credentials that no login governs,
  // and the external-user idle window. Upstream dropped both when it moved to a pure
  // liveness model; the fork still binds credentials to logins.
  /**
   * T3-CUSTOM(expbkt3): backstop lifetime for credentials that no login
   * governs, and the external-user idle window. Upstream dropped both when it
   * moved to a pure liveness model; the fork still binds credentials to logins.
   */
  readonly maximumLifetimeMs?: number;
  readonly idleTimeoutMs?: number;
  // T3-CUSTOM(expbkt3): END
  /** Drives both the wall and monotonic readings. */
  readonly now?: () => number;
  // T3-CUSTOM(expbkt3): BEGIN — hooks the fork's registry construction wires up: the
  // external-MCP settings switch, personal MCP profiles, external tokens, and active logins.
  readonly loadExternalMcpSettings?: () => Effect.Effect<{
    readonly enabled: boolean;
    readonly apiKey: string;
  }>;
  readonly loadPersonalProfile?: (userId: UserId) => Effect.Effect<PersonalMcpProfile | undefined>;
  /** T3-CUSTOM(expbkt3): inspection preserves storage errors rather than treating them as an empty catalog. */
  readonly loadPersonalProfileForInspection?: (
    userId: UserId,
  ) => Effect.Effect<PersonalMcpProfile | undefined, PersonalMcpSettingsError>;
  readonly resolveExternalUserToken?: (
    rawToken: string,
  ) => Effect.Effect<UserMcpProfileStore.ResolvedPersonalMcpToken | undefined>;
  /**
   * Active authenticated logins for an actor. When configured, every
   * user-bound provider credential is tied to the logins returned here and
   * dies with them.
   */
  readonly isBackgroundGrantActive?: (userId: UserId, grantHash: string) => Effect.Effect<boolean>;
  readonly listActiveLogins?: (userId: UserId) => Effect.Effect<ReadonlyArray<McpLoginBinding>>;
  // T3-CUSTOM(expbkt3): END
}

// T3-CUSTOM(expbkt3): BEGIN — the absolute backstop lifetime for credentials no login
// governs (single-user/unrestricted local mode). Provider credentials are static headers a
// running process cannot rotate, so no idle timeout; a user-bound credential lives as long
// as the login that produced it.
const DEFAULT_MAXIMUM_LIFETIME_MS = 30 * 24 * 60 * 60 * 1_000;
// T3-CUSTOM(expbkt3): END

/**
 * `/mcp` is outside environment auth, so idle tokens stop authenticating.
 * Keep expired records until explicit revocation: a trusted provider turn can
 * refresh the token its subprocess still holds; MCP requests cannot.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// T3-CUSTOM(expbkt3): BEGIN — constant-time comparison for the external-operator API key.
const tokenHashesMatch = (left: string, right: string): boolean => {
  const leftBytes = Buffer.from(left, "hex");
  const rightBytes = Buffer.from(right, "hex");
  return (
    leftBytes.byteLength === rightBytes.byteLength &&
    NodeCrypto.timingSafeEqual(leftBytes, rightBytes)
  );
};
// T3-CUSTOM(expbkt3): END

// The larger elapsed reading wins: stepping the wall clock back cannot extend a token,
// and wall time that passes while the host sleeps still counts.
const idleMs = (since: AliveMark, now: AliveMark): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);

const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const makeWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const state = yield* SynchronizedRef.make<RegistryState>({ records: new Map() });
  const { now } = options;
  const currentAliveMark: Effect.Effect<AliveMark> = now
    ? Effect.sync(() => {
        const timestamp = now();
        return { wallMs: timestamp, monotonicMs: timestamp };
      })
    : Effect.all({
        wallMs: Clock.currentTimeMillis,
        monotonicMs: Clock.monotonicTimeNanos.pipe(
          Effect.map((nanos) => Number(nanos / 1_000_000n)),
        ),
      });
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const maximumLifetimeMs = options.maximumLifetimeMs ?? DEFAULT_MAXIMUM_LIFETIME_MS; // T3-CUSTOM(expbkt3): backstop for non-login-bound credentials.
  const endpoint = NetAddress.isInetAddress(httpServer.address)
    ? `http://${getHttpMcpEndpointHost(httpServer.address.address)}:${httpServer.address.port}/mcp`
    : "http://127.0.0.1/mcp";

  const hashToken = (token: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  // T3-CUSTOM(expbkt3): BEGIN — drop credentials whose backing login has ended.
  // Idle records stay: resolve() refuses them and touch() can restore them until
  // revocation. A passed login expiry never comes back.
  const pruneDead = (records: ReadonlyMap<string, CredentialRecord>, timestamp: number) => {
    const next = new Map(Array.from(records).filter(([, record]) => timestamp <= record.expiresAt));
    return next.size === records.size ? records : next;
  };
  // T3-CUSTOM(expbkt3): END

  // T3-CUSTOM(expbkt3): grant checks fail closed and never substitute a browser login.
  const grantIsActive = Effect.fnUntraced(function* (userId: UserId | null, grantHash: string) {
    if (userId === null || options.isBackgroundGrantActive === undefined) return false;
    const settings = yield* (
      options.loadExternalMcpSettings?.() ?? Effect.succeed({ enabled: false, apiKey: "" })
    );
    return settings.enabled && (yield* options.isBackgroundGrantActive(userId, grantHash));
  });

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAlive = yield* currentAliveMark;
      const issuedAt = issuedAlive.wallMs; // T3-CUSTOM(expbkt3): login expiry uses wall time.
      const providerSessionId = yield* random.uuidV4();
      const rawToken = yield* random.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      const actorUserId = request.actorUserId ?? null; // T3-CUSTOM(expbkt3): control-plane actor identity.
      // T3-CUSTOM(expbkt3): A user-bound credential is an extension of the
      // login that produced it. It never expires from inactivity, and it dies
      // when every login it was issued from is gone.
      const backgroundGrantActive =
        request.backgroundGrantHash === undefined
          ? false
          : yield* grantIsActive(actorUserId, request.backgroundGrantHash);
      const activeLogins =
        request.backgroundGrantHash !== undefined ||
        actorUserId === null ||
        options.listActiveLogins === undefined
          ? undefined
          : yield* options.listActiveLogins(actorUserId);
      const loginSessionIds = activeLogins
        ? new Set(activeLogins.map((login) => login.sessionId))
        : undefined;
      const expiresAt =
        request.backgroundGrantHash !== undefined
          ? backgroundGrantActive
            ? Number.MAX_SAFE_INTEGER
            : issuedAt - 1
          : activeLogins
            ? activeLogins.reduce(
                (latest, login) => Math.max(latest, login.expiresAtMillis),
                issuedAt,
              )
            : issuedAt + maximumLifetimeMs;
      if (activeLogins && activeLogins.length === 0) {
        yield* Effect.logWarning(
          "issuing an unusable provider MCP credential because the actor has no active login",
          { actorUserId, threadId: request.threadId },
        );
      }
      // T3-CUSTOM(expbkt3): a Clerk-free local transport owns the same local-user profile as Settings.
      const profileActor = managedToolyardActor(actorUserId);
      let personalProfile =
        profileActor === null || options.loadPersonalProfile === undefined
          ? undefined
          : yield* options.loadPersonalProfile(profileActor);
      if (actorUserId === null && personalProfile)
        personalProfile = {
          ...personalProfile,
          integrations: personalProfile.integrations.filter(
            (integration) => integration.id === "toolyard",
          ),
        };
      // T3-CUSTOM(expbkt3): background agents observe sessions; the bridge owns guarded writes.
      // Browser/device access retains the normal provider policy. Personal upstream integrations
      // enforce their own policy independently of the native T3 coordination capabilities.
      const capabilities = new Set<McpInvocationContext.McpCapability>([
        ...Array.from(
          request.capabilities ??
            ((request.browserToolsAvailable ?? true) ? (["preview"] as const) : []),
        ).filter(
          (capability) =>
            request.backgroundGrantHash === undefined ||
            capability === "preview" ||
            capability === "device",
        ),
        "t3.read",
        ...(request.backgroundGrantHash === undefined
          ? ([
              "orchestration",
              "worktree",
              "pull-requests",
              "issues",
              "t3.control",
              "t3.plan",
            ] as const)
          : []),
      ]);
      if (actorUserId !== null && request.backgroundGrantHash === undefined)
        capabilities.add("t3.session.create");
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        principal: "provider-session", // T3-CUSTOM(expbkt3): control-plane principal.
        // T3-CUSTOM(expbkt3): derived credentials retain grant identity, never the original token.
        ...(request.backgroundGrantHash === undefined
          ? {}
          : { backgroundGrantHash: request.backgroundGrantHash }),
        actorUserId, // T3-CUSTOM(expbkt3): control-plane actor identity.
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
          subagent: request.subagent === true,
        },
        client: undefined,
        capabilities, // T3-CUSTOM(expbkt3): fork capability policy computed above.
        issuedAt,
      };
      // T3-CUSTOM(expbkt3): issue and inspection share the exact current configuration.
      const upstreamServers = configuredUpstreamServers({
        endpoint,
        actorUserId,
        providerInstanceId: request.providerInstanceId,
        profile: personalProfile,
      });
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map(pruneDead(records, issuedAt));
        // T3-CUSTOM(expbkt3): a thread has exactly one live provider MCP
        // credential. Issuing a new one — the user-handoff path — must strand
        // the previous holder.
        for (const [existingHash, existingRecord] of next) {
          if (existingRecord.scope.thread.threadId === scope.thread.threadId)
            next.delete(existingHash);
        }
        next.set(tokenHash, {
          tokenHash,
          scope,
          loginSessionIds,
          lastAlive: issuedAlive,
          expired: false,
          expiresAt,
        });
        return { records: next };
      });
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          actorUserId, // T3-CUSTOM(expbkt3): control-plane actor identity.
          endpoint,
          authorizationHeader: `Bearer ${rawToken}`,
          upstreamServers,
          browserToolsAvailable: scope.capabilities.has("preview"),
          capabilities: scope.capabilities,
        },
        expiresAt, // T3-CUSTOM(expbkt3): fork credentials carry their expiry.
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve", {
    attributes: routineSpan,
  })(
    function* (rawToken) {
      if (rawToken.length === 0) return undefined;
      const tokenHash = yield* hashToken(rawToken);
      const alive = yield* currentAliveMark;
      const timestamp = alive.wallMs; // T3-CUSTOM(expbkt3): login expiry uses wall time.
      // T3-CUSTOM(expbkt3): renamed to make room for the external-user/operator fallback below;
      // records whose login expired are pruned before the liveness check.
      const providerScope = yield* SynchronizedRef.modify(state, ({ records }) => {
        const current = pruneDead(records, timestamp);
        const record = current.get(tokenHash);
        if (!record || record.expired) return [undefined, { records: current }] as const;
        if (idleMs(record.lastAlive, alive) > livenessWindowMs) {
          const next = new Map(current);
          next.set(tokenHash, { ...record, expired: true });
          return [undefined, { records: next }] as const;
        }
        // T3-CUSTOM(expbkt3): a login-derived credential is only as authorized
        // as its logins.
        if (record.loginSessionIds !== undefined && record.loginSessionIds.size === 0) {
          return [undefined, { records: current }] as const;
        }
        const next = new Map(current);
        next.set(tokenHash, { ...record, lastAlive: alive });
        return [record.scope, { records: next }] as const;
      });
      if (providerScope) {
        // T3-CUSTOM(expbkt3): revoke/rotate/disable cuts off native and upstream MCP immediately.
        if (
          providerScope.backgroundGrantHash !== undefined &&
          !(yield* grantIsActive(providerScope.actorUserId, providerScope.backgroundGrantHash))
        ) {
          yield* SynchronizedRef.update(state, ({ records }) => {
            const next = new Map(records);
            next.delete(tokenHash);
            return { records: next };
          });
          return undefined;
        }
        return providerScope;
      }

      // T3-CUSTOM(expbkt3): The server-wide switch controls all long-lived
      // external credentials. Short-lived ACP credentials above remain
      // available so native in-session T3 tools keep working when it is off.
      const externalSettings = yield* (
        options.loadExternalMcpSettings?.() ?? Effect.succeed({ enabled: false, apiKey: "" })
      );
      if (!externalSettings.enabled) return undefined;

      const externalUser =
        options.resolveExternalUserToken === undefined
          ? undefined
          : yield* options.resolveExternalUserToken(rawToken);
      if (externalUser) {
        // T3-CUSTOM(expbkt3): an external principal is a client caller with no thread
        // of its own, so every tool needs an explicit target. Its sessions are
        // bounded by team access control; its ceiling is full access.
        const requestNamespace = `external-user:${externalUser.userId}`;
        return {
          environmentId,
          requestNamespace,
          thread: undefined,
          // T3-CUSTOM(expbkt3): the same client model as an OAuth sign-in; its
          // access level comes from the fork capabilities below.
          ...settingsCredentialClientScope({
            principal: "external-user",
            actorUserId: externalUser.userId,
            sessionId: requestNamespace,
            label: "External MCP user",
            // T3-CUSTOM(expbkt3): an external agent that may already rename a
            // session and dispatch its commands may also tag its pull requests.
            forkCapabilities: [
              "pull-requests",
              "t3.read",
              "t3.control",
              "t3.plan",
              "t3.session.create",
            ],
          }),
          issuedAt: timestamp,
        } satisfies McpInvocationContext.McpInvocationScope;
      }

      if (
        externalSettings.apiKey.length < 24 ||
        !tokenHashesMatch(yield* hashToken(externalSettings.apiKey), tokenHash)
      ) {
        return undefined;
      }
      return {
        environmentId,
        requestNamespace: "external-operator",
        thread: undefined,
        // T3-CUSTOM(expbkt3): the same client model as an OAuth sign-in.
        ...settingsCredentialClientScope({
          principal: "external-operator",
          actorUserId: null,
          sessionId: "external-operator",
          label: "External MCP operator",
          forkCapabilities: ["pull-requests", "t3.read", "t3.control", "t3.plan"],
        }),
        issuedAt: timestamp,
      } satisfies McpInvocationContext.McpInvocationScope;
    },
  );

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId) {
      const alive = yield* currentAliveMark;
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map(records);
        for (const [tokenHash, record] of records) {
          if (record.scope.thread.threadId === threadId) {
            next.set(tokenHash, { ...record, lastAlive: alive, expired: false });
          }
        }
        return { records: next };
      });
    },
  );

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.update(state, ({ records }) => ({
      records: new Map(Array.from(records).filter(([, record]) => !predicate(record))),
    }));

  return McpSessionRegistry.of({
    // T3-CUSTOM(expbkt3): profile lookup cannot mint, revoke, or consume a provider credential.
    inspectUpstreamServers: Effect.fn("McpSessionRegistry.inspectUpstreamServers")(
      function* (request) {
        const actorUserId = request.actorUserId ?? null;
        const loadProfile = options.loadPersonalProfileForInspection ?? options.loadPersonalProfile;
        // T3-CUSTOM(expbkt3): inspect the authenticated local profile without changing orchestration identity.
        const profileActor = managedToolyardActor(actorUserId);
        let profile =
          profileActor === null || loadProfile === undefined
            ? undefined
            : yield* loadProfile(profileActor);
        if (actorUserId === null && profile)
          profile = {
            ...profile,
            integrations: profile.integrations.filter(
              (integration) => integration.id === "toolyard",
            ),
          };
        return configuredUpstreamServers({
          endpoint,
          actorUserId,
          providerInstanceId: request.providerInstanceId,
          profile,
        });
      },
      // An unavailable snapshot is distinct from a successful empty catalog. Keep the live process.
      Effect.catchCause(() => Effect.undefined),
    ),
    issue,
    resolve,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => record.scope.thread.providerSessionId === providerSessionId);
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.thread.threadId === threadId);
    }),
    // T3-CUSTOM(expbkt3): Logging out (or revoking a client) must immediately
    // unauthorize the provider MCP credentials that login produced. A
    // credential issued from several concurrent logins survives until the last
    // of them is gone.
    revokeLogin: Effect.fn("McpSessionRegistry.revokeLogin")(function* (authSessionId) {
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map<string, CredentialRecord>();
        for (const [tokenHash, record] of records) {
          if (record.loginSessionIds === undefined || !record.loginSessionIds.has(authSessionId)) {
            next.set(tokenHash, record);
            continue;
          }
          const remaining = new Set(record.loginSessionIds);
          remaining.delete(authSessionId);
          if (remaining.size > 0) next.set(tokenHash, { ...record, loginSessionIds: remaining });
        }
        return { records: next };
      });
    }),
    revokeAll: SynchronizedRef.set(state, { records: new Map() }),
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  // T3-CUSTOM(expbkt3): BEGIN — wires the registry to server settings (external MCP switch),
  // personal MCP profiles/tokens, and active login tracking; revokes credentials on logout.
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const sessions = yield* SessionStore.SessionStore;
    const registry = yield* makeWithOptions({
      loadExternalMcpSettings: () =>
        serverSettings.getSettings.pipe(
          Effect.map((settings) => settings.experimental.externalMcp),
          Effect.orElseSucceed(() => ({ enabled: false, apiKey: "" })),
        ),
      loadPersonalProfile: (userId) =>
        UserMcpProfileStore.getActivePersonalMcpProfile(userId).pipe(
          Effect.orElseSucceed(() => undefined),
        ),
      // T3-CUSTOM(expbkt3): keep issuance fail-closed, but retain healthy processes during inspection outages.
      loadPersonalProfileForInspection: UserMcpProfileStore.getActivePersonalMcpProfile,
      resolveExternalUserToken: (token) =>
        UserMcpProfileStore.resolveActiveExternalToken(token).pipe(
          Effect.orElseSucceed(() => undefined),
        ),
      isBackgroundGrantActive: UserMcpProfileStore.isActiveExternalGrant,
      listActiveLogins: (userId) =>
        sessions.listActive().pipe(
          Effect.map((clientSessions) =>
            clientSessions
              .filter((clientSession) => userIdFromSubject(clientSession.subject) === userId)
              .map((clientSession) => ({
                sessionId: clientSession.sessionId,
                expiresAtMillis: DateTime.toEpochMillis(clientSession.expiresAt),
              })),
          ),
          // An authorization decision that cannot be verified must not grant
          // access: an unreadable session table yields no logins, so the
          // credential is issued unauthorized. The next provider session start
          // re-issues and recovers once the store is readable again.
          Effect.tapCause(Effect.logError),
          Effect.orElseSucceed((): ReadonlyArray<McpLoginBinding> => []),
        ),
    });
    // T3-CUSTOM(expbkt3): END
    // T3-CUSTOM(expbkt3): Logout and client revocation both remove the auth
    // session; provider MCP credentials issued from it must die with it.
    yield* sessions.streamChanges.pipe(
      Stream.runForEach((change) =>
        change.type === "clientRemoved" ? registry.revokeLogin(change.sessionId) : Effect.void,
      ),
      Effect.tapCause(Effect.logError),
      Effect.forkScoped,
    );
    return registry;
  }).pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }),
);

export const layer = Layer.effect(McpSessionRegistry, make);

export const touchActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId) : Effect.void;

// T3-CUSTOM(expbkt3): HTTP routes and provider startup must use the exact same
// registry instance. Missing startup state fails closed instead of creating a
// second route-local credential universe.
export const resolveActiveMcpCredential = (
  rawToken: string,
): Effect.Effect<McpInvocationContext.McpInvocationScope | undefined> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.resolve(rawToken) : Effect.undefined;
export const __testing = {
  make: makeWithOptions,
};
