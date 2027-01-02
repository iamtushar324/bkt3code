// T3-CUSTOM(expbkt3)
import { isBkManagedPrimary } from "./fork/managedEnvironment";

export function isLocalEnvironmentDisabled(): boolean {
  return (
    // T3-CUSTOM(expbkt3): our desktop app's primary is the central server, which that switch
    // must not remove.
    !isBkManagedPrimary() &&
    typeof window !== "undefined" &&
    window.desktopBridge?.getLocalEnvironmentEnabled() === false
  );
}
