import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import { type M, getMessages, msg, T } from "gt-react";
import { ArrowRightIcon } from "lucide-react";

// T3-CUSTOM(expbkt3): BEGIN
import { isBkManagedPrimary } from "../fork/managedEnvironment";
// T3-CUSTOM(expbkt3): END
import {
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateReleaseUrl,
} from "./desktopUpdate.logic";
import { toastManager } from "./ui/toast";

type DesktopUpdateShell = Pick<DesktopBridge, "openExternal">;

export async function openDesktopUpdateReleaseNotes(
  shell: DesktopUpdateShell | undefined,
  releaseUrl: string,
): Promise<void> {
  try {
    if (shell && (await shell.openExternal(releaseUrl))) return;
  } catch {}
  toastManager.add({
    type: "error",
    title: (await getMessages())(msg("Unable to open release notes")),
  });
}

function ReleaseNotesLink({
  shell,
  releaseUrl,
}: {
  shell: DesktopUpdateShell;
  releaseUrl: string;
}) {
  return (
    <button
      className="ml-2 inline cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-4 transition-colors hover:text-foreground"
      onClick={() => {
        void openDesktopUpdateReleaseNotes(shell, releaseUrl);
      }}
      type="button"
    >
      <T>Read more</T>
      <ArrowRightIcon
        aria-hidden
        className="ml-1 inline size-3 -rotate-45 align-[-0.125em]"
        strokeWidth={2.25}
      />
    </button>
  );
}

export function showDesktopUpdateDownloadedToast(
  shell: DesktopUpdateShell,
  state: DesktopUpdateState,
  m: M,
): void {
  const releaseUrl = getDesktopUpdateReleaseUrl(getDesktopUpdateDownloadedVersion(state));
  toastManager.add({
    type: "success",
    title: m(msg("Update downloaded")),
    description: (
      <>
        {/* T3-CUSTOM(expbkt3): fork builds download in the background and raise a
            native notification, but installing quits the app, so the restart
            stays an explicit choice here rather than one stray notification
            click. */}
        {isBkManagedPrimary() ? (
          <T>Restart from the update button when you are at a good stopping point.</T>
        ) : (
          <T>Restart the app from the update button to install it.</T>
        )}
        {releaseUrl ? <ReleaseNotesLink releaseUrl={releaseUrl} shell={shell} /> : null}
      </>
    ),
  });
}
