// T3-CUSTOM(expbkt3): session fencing and the current Clerk identity travel together. Ported
// from the fork test in the authorization layer suite that upstream replaced with stories (#57011).
import { describe, expect, it } from "@effect/vitest";

import * as TokenStore from "../src/authorization/tokenStore.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

// Unsigned Clerk-shaped tokens: the client only reads `sub` as a cache label.
const ALICE_CLERK_TOKEN = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyLWFsaWNlIn0.";
const BOB_CLERK_TOKEN = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyLWJvYiJ9.";

describe("Spec: fork Clerk identity on relay DPoP tokens", () => {
  it.effect("does not reuse a persisted token after the signed-in Clerk user changes", () => {
    const relayBox = Story.Host.define("env-relay-identity", {
      label: "Cloud Box",
      httpBaseUrl: "https://cloud-identity.example.test",
      dpopEnabled: true,
    });

    return Story.make({
      name: "relay-dpop-clerk-user-change",
      initialCloudAccount: { accountId: "account-1", clerkToken: ALICE_CLERK_TOKEN },
      hosts: [relayBox],
    })(
      Story.Relay.linkHost(relayBox),
      Story.Client.registerRelay(relayBox),
      Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),
      Story.do("expect the cached token is bound to alice", (state) => {
        const cached = state.storage.dpopTokens.get(relayBox.environmentId);
        expect(cached?.identitySubject).toBe("user-alice");
      }),

      // Alice's persisted token, then bob signs in on the same device.
      Story.do("persist alice's token and sign in bob", (state) => {
        const cached = state.storage.dpopTokens.get(relayBox.environmentId);
        expect(cached).toBeDefined();
        if (cached === undefined) return;
        state.storage.dpopTokens.set(
          relayBox.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            ...cached,
            accountId: "account-alice",
            accessToken: "alice-access-token",
          }),
        );
        state.platform.signInCloud("account-1", BOB_CLERK_TOKEN);
      }),
      Auth.rememberCounts(relayBox),
      Auth.fetchSessionState(relayBox, { expectAuthenticated: true }),
      Auth.expectCounts(relayBox, { relayConnectsDelta: 1 }),
      Story.do("expect a fresh token bound to bob", (state) => {
        const cached = state.storage.dpopTokens.get(relayBox.environmentId);
        expect(cached).toEqual(
          expect.objectContaining({ accountId: "account-1", identitySubject: "user-bob" }),
        );
        expect(cached?.accessToken).not.toBe("alice-access-token");
        const exchange = state
          .host(relayBox)
          .httpRequests.filter((request) => request.pathname === "/oauth/token")
          .at(-1);
        expect(exchange?.body).toContain("identity_token=");
      }),
    );
  });
});
