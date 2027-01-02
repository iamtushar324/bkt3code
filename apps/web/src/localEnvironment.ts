// T3-CUSTOM(expbkt3)
import { isBkManagedPrimary } from "./fork/managedEnvironment";

// T3-CUSTOM(expbkt3): the switch itself, for what runs or opens on this computer.
export function isLocalServerSwitchedOff(): boolean {
  return (
    typeof window !== "undefined" && window.desktopBridge?.getLocalEnvironmentEnabled() === false
  );
}

// T3-CUSTOM(expbkt3): whether the primary's disk is another computer's, so no path from here fits.
export const isPrimaryOnOtherComputer = () => isBkManagedPrimary() || isLocalServerSwitchedOff();

export function isLocalEnvironmentDisabled(): boolean {
  // T3-CUSTOM(expbkt3): our desktop app's primary is the central server, which that switch
  // must not remove.
  return !isBkManagedPrimary() && isLocalServerSwitchedOff();
}
