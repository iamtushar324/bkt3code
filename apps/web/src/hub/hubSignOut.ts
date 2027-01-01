// T3-CUSTOM(expbkt3): a sign-out ends this person's sessions on the hub's runners too. Apart
// from `hubConnections.ts`, so the sign-out button does not load the connection runtime.
export const HUB_RUNNERS_STORAGE_KEY = "t3code:hub-runners";

let forget: (() => void) | null = null;

export const onHubSignOut = (handler: () => void) => {
  forget = handler;
};

export const signOutOfHubRunners = () => {
  forget?.();
  try {
    window.localStorage.removeItem(HUB_RUNNERS_STORAGE_KEY);
  } catch {
    // Blocked storage holds no runners, and must not stop the sign-out.
  }
};
