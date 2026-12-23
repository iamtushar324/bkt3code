/** T3-CUSTOM(expbkt3): renamed settings stay reachable by old and new names. */
import { expect, it } from "vite-plus/test";
import {
  filterAvailableSettingsSearchItems,
  searchSettings,
  SETTINGS_SECTION_LABELS,
} from "./settingsSearch";

// Upstream stopped exporting the item table; every availability flag on yields all of it.
const SETTINGS_SEARCH_ITEMS = filterAvailableSettingsSearchItems({
  hasCloudPublicConfig: true,
  hasEnvironment: true,
  hasProviderSettingsEnvironment: true,
  canManageLocalBackend: true,
  isWslSettingsRowVisible: true,
  hasThreadAutoSettlement: true,
});

it("keeps the existing settings route with the new visible label", () => {
  expect(SETTINGS_SECTION_LABELS["/settings/experiments"]).toBe("BK Add-ons");
});

it.each(["experiments", "BK Add-ons", "Toolyard", "account consent"])(
  "finds the connection controls for %s",
  (query) => {
    expect(searchSettings(query)).toContainEqual(
      expect.objectContaining({ id: "toolyard", to: "/settings/experiments" }),
    );
  },
);

it.each(["callbacks", "webhook", "delivery history", "experiments"])(
  "finds session delivery details for %s",
  (query) => {
    expect(searchSettings(query)).toContainEqual(
      expect.objectContaining({ id: "session-webhooks", to: "/settings/experiments" }),
    );
  },
);

it.each(["native-plan-review", "chat-comments", "agent-ui-surfaces"])(
  "keeps %s discoverable by the old section name",
  (id) => {
    expect(searchSettings("experiments")).toContainEqual(expect.objectContaining({ id }));
  },
);

it("keeps the local server phone pairing a desktop-only result", () => {
  // The section only renders in the desktop app, which runs its own local server.
  expect(SETTINGS_SEARCH_ITEMS).toContainEqual(
    expect.objectContaining({ id: "connect-phone-local", desktopOnly: true }),
  );
  expect(searchSettings("phone pairing")).not.toContainEqual(
    expect.objectContaining({ id: "connect-phone-local" }),
  );
});

it.each(["Preview browser", "headless", "webview"])(
  "finds the preview browser host for %s",
  (query) => {
    expect(searchSettings(query)).toContainEqual(
      expect.objectContaining({ id: "preview-browser-host", to: "/settings/browser" }),
    );
  },
);

it.each(["default group", "ungrouped", "custom group"])(
  "finds the default group for new sessions for %s",
  (query) => {
    expect(searchSettings(query)).toContainEqual(
      expect.objectContaining({ id: "default-custom-group", to: "/settings/experiments" }),
    );
  },
);
