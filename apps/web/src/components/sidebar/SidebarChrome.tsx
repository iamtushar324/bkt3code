// T3-CUSTOM(expbkt3): inputs for fork lifecycle counters and host notices.
import { useEnvironments } from "../../state/environments";
import { useThreadShells, useServerConfigs } from "../../state/entities";
import { Alert, AlertTitle, AlertDescription } from "../ui/alert";
// T3-CUSTOM(expbkt3): import reformatted to multi-line to fit the fork's added icons below.
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChartNoAxesColumnIcon,
  // T3-CUSTOM(expbkt3): sync and environment-notice icons.
  LoaderIcon,
  SettingsIcon,
  TriangleAlertIcon,
  // T3-CUSTOM(expbkt3): slow-connection hint (TEC-1837).
  WifiLowIcon,
} from "lucide-react";
import type { ReactNode } from "react";
// T3-CUSTOM(expbkt3): Var and the plural helpers back the fork session counters.
import { T, Var, part, plural, useGT } from "gt-react";
// T3-CUSTOM(expbkt3): useEffect/useState back the lifecycle counters.
import { memo, useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { useDesktopLocalBootstraps } from "../../connection/useDesktopLocalBootstraps";
import { EXPERIMENTAL_CONTROL_CENTER_ENABLED } from "../../experimentalFeatures";
import { useAtomValue } from "@effect/atom-react";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { T3Wordmark } from "../T3Wordmark";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  // T3-CUSTOM(expbkt3): environment notices group.
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
// T3-CUSTOM(expbkt3): the hub page.
import { ServerIcon } from "lucide-react";
import { hubOverviewAtom } from "../../hub/hubClient";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
// T3-CUSTOM(expbkt3): lifecycle counters.
import { summarizeSidebarSessions } from "./sidebarSessionCounters";
import { useUiStateStore } from "../../uiStateStore";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
// T3-CUSTOM(expbkt3): the lifecycle counters keep their own tooltips.
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const gt = useGT();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <div
      className={cn(
        // T3-CUSTOM(expbkt3): the brand row grows to wrap the lifecycle counters.
        "relative flex h-auto min-h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-0 pr-3",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      {/* T3-CUSTOM(expbkt3): min-h, not h, so the row can grow to wrap the lifecycle counters. */}
      <div className="relative z-10 flex min-h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        <div className="flex shrink-0 items-center gap-1">
          {/* T3-CUSTOM(expbkt3): on mobile the brand shows only the lifecycle counters. */}
          <SidebarBrand onBackdrop={backdropVariant !== null} />
          {isElectron ? (
            <div className="hidden items-center md:flex">
              <HistoryNavigationButton direction="back" onBackdrop={backdropVariant !== null} />
              <HistoryNavigationButton direction="forward" onBackdrop={backdropVariant !== null} />
            </div>
          ) : null}
        </div>
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
    </div>
  );
});

export function SidebarBrandWidthProbe({
  isElectron,
  onWidthChange,
}: {
  isElectron: boolean;
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex gap-1">
        <SidebarBrandMark onBackdrop={false} />
        {isElectron ? <div className="w-[calc(2*var(--workspace-titlebar-control-size))]" /> : null}
      </div>
    </div>
  );
}

function HistoryNavigationButton({
  direction,
  onBackdrop,
}: {
  direction: HistoryDirection;
  onBackdrop: boolean;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const enabled = useCanNavigateHistory(direction);
  const gt = useGT();
  const label = direction === "back" ? gt`Go back` : gt`Go forward`;
  const shortcutLabel = shortcutLabelForCommand(
    keybindings,
    direction === "back" ? "navigation.back" : "navigation.forward",
  );
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          disabled={!enabled}
          onClick={() => navigateHistory(direction)}
          size="icon-sm"
          variant={onBackdrop ? "media-navigation" : "ghost"}
        />
      }
      label={
        <>
          {label}
          {shortcutLabel ? ` (${shortcutLabel})` : ""}
        </>
      }
      side="bottom"
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function SidebarBrand({ onBackdrop }: { onBackdrop: boolean }) {
  const gt = useGT();
  // T3-CUSTOM(expbkt3): BEGIN — derive experimental global unsettled/running counters.
  const { environments } = useEnvironments();
  const threads = useThreadShells();
  const serverConfigs = useServerConfigs();
  const stageLabel = useEnvironmentStageLabel();
  const lastVisitedAtByThreadKey = useUiStateStore((state) => state.threadLastVisitedAtById);
  // `now` only decides which snoozes have woken, so it is read at mount and
  // again when the next snooze wakes, never during render.
  const [now, setNow] = useState(() => new Date().toISOString());
  const counts = summarizeSidebarSessions(threads, {
    now,
    snoozeSupported: (thread) =>
      serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true,
    lastVisitedAtByThreadKey,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timer that re-reads the clock when the next snooze wakes
  useEffect(() => {
    const nextWakeAtMs = Date.parse(counts.nextSnoozeWakeAt ?? "");
    if (!Number.isFinite(nextWakeAtMs)) return;
    const delayMs = Math.min(Math.max(0, nextWakeAtMs - Date.now()) + 50, 2_147_483_647);
    const id = window.setTimeout(() => setNow(new Date().toISOString()), delayMs);
    return () => window.clearTimeout(id);
  }, [counts.nextSnoozeWakeAt]);
  const syncing = environments.some(
    (environment) =>
      environment.connection.phase === "connecting" ||
      environment.connection.phase === "reconnecting",
  );
  // A live session with a late health probe: a static hint, never the sync spinner (TEC-1837).
  const slowEnvironment = syncing
    ? undefined
    : environments.find(
        (environment) =>
          environment.connection.phase === "connected" && environment.connection.slow === true,
      );
  // T3-CUSTOM(expbkt3): END

  return (
    // T3-CUSTOM(expbkt3): the brand link sits inside a flex row that also carries
    // the lifecycle counters, so upstream's outer <Link> became this wrapper and
    // its collapse rule moved onto the brand link itself.
    <div
      className="relative z-10 ml-[var(--workspace-titlebar-content-left)] flex min-w-0 max-w-full flex-1 flex-wrap items-center gap-x-1.5 overflow-hidden"
      data-testid="sidebar-brand-layout"
    >
      <Link
        aria-label={gt`T3 Code home`}
        className={cn(
          // T3-CUSTOM(expbkt3): upstream's mobile collapse (`hidden md:flex`), moved here from the outer element.
          "hidden h-7 w-fit min-w-0 shrink-0 items-center gap-1 overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset md:flex",
          onBackdrop ? "text-white" : "text-foreground",
        )}
        to="/"
      >
        <SidebarBrandMark onBackdrop={onBackdrop} />
        <span
          className={cn(
            "shrink-0 items-center whitespace-nowrap rounded-full px-1.5 py-0.5 text-[8px] font-medium uppercase tracking-[0.18em]",
            onBackdrop ? "bg-white/10 text-white/60" : "bg-muted/50 text-muted-foreground/60",
          )}
        >
          {stageLabel}
        </span>
      </Link>
      {/* T3-CUSTOM(expbkt3): BEGIN — compact lifecycle counters beside the wordmark:
          unread, running, unsettled. Same three, same order, on mobile. */}
      {EXPERIMENTAL_CONTROL_CENTER_ENABLED ? (
        <div className="flex shrink-0 items-center gap-1" aria-label={gt`Session status summary`}>
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={cn(
                    "inline-flex h-7 min-w-8 items-center justify-center rounded-lg border px-1.5 text-base font-black tabular-nums",
                    counts.unread > 0
                      ? onBackdrop
                        ? "border-sky-200/60 bg-sky-400/30 text-white"
                        : "border-sky-500/35 bg-sky-500/15 text-sky-700 dark:text-sky-300"
                      : onBackdrop
                        ? "border-white/20 bg-white/8 text-white/60"
                        : "border-border/60 bg-muted/40 text-muted-foreground/60",
                  )}
                  data-testid="sidebar-count-unread"
                  role="status"
                  aria-label={gt`${plural(
                    { count: counts.unread },
                    {
                      one: part`${{ count: counts.unread }} unread session`,
                      other: part`${{ count: counts.unread }} unread sessions`,
                    },
                  )}`}
                >
                  {counts.unread}
                </span>
              }
            />
            <TooltipPopup side="bottom">
              <T>Unread: finished since you last opened them</T>
            </TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={cn(
                    "inline-flex h-7 min-w-8 items-center justify-center rounded-lg border px-1.5 text-base font-black tabular-nums",
                    onBackdrop
                      ? "border-white/25 bg-white/12 text-white"
                      : "border-emerald-500/35 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
                  )}
                  data-testid="sidebar-count-running"
                  aria-label={gt`${plural(
                    { count: counts.running },
                    {
                      one: part`${{ count: counts.running }} session running`,
                      other: part`${{ count: counts.running }} sessions running`,
                    },
                  )}`}
                  role="status"
                >
                  {counts.running}
                </span>
              }
            />
            <TooltipPopup side="bottom">
              <T>Running: an agent is working</T>
            </TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={cn(
                    "inline-flex h-7 min-w-8 items-center justify-center rounded-lg border px-1.5 text-base font-black tabular-nums",
                    counts.nonRunning >= 2
                      ? onBackdrop
                        ? "border-orange-400/50 bg-orange-500/15 text-orange-400"
                        : "border-orange-500/45 bg-orange-500/12 text-orange-600 dark:text-orange-300"
                      : onBackdrop
                        ? "border-emerald-200/60 bg-emerald-400/30 text-white"
                        : "border-emerald-500/35 bg-emerald-500/20 text-emerald-700 dark:text-emerald-300",
                  )}
                  data-attention-state={counts.nonRunning >= 2 ? "attention" : "clear"}
                  data-testid="sidebar-count-unsettled"
                  role="status"
                  aria-label={gt`${plural(
                    { count: counts.nonRunning },
                    {
                      one: part`${{ count: counts.nonRunning }} unsettled session waiting on you`,
                      other: part`${{ count: counts.nonRunning }} unsettled sessions waiting on you`,
                    },
                  )}`}
                >
                  {counts.nonRunning}
                </span>
              }
            />
            <TooltipPopup side="bottom">
              <T>Unsettled: idle and waiting on you</T>
            </TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
      {/* T3-CUSTOM(expbkt3): END */}
      {syncing ? (
        <div className="flex h-7 max-w-full shrink-0 items-center gap-1.5 overflow-hidden">
          <span
            aria-label={gt`Connection interrupted. Syncing…`}
            className="inline-flex shrink-0"
            role="status"
          >
            <LoaderIcon
              className={cn(
                "size-3 animate-spin",
                onBackdrop ? "text-white/70" : "text-muted-foreground/70",
              )}
            />
          </span>
        </div>
      ) : null}
      {/* T3-CUSTOM(expbkt3): BEGIN — slow-connection hint, static so it never repaints (TEC-1837). */}
      {slowEnvironment !== undefined ? (
        <div className="flex h-7 max-w-full shrink-0 items-center gap-1.5 overflow-hidden">
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  aria-label={gt`${{ label: slowEnvironment.label }} is slow to respond`}
                  className="inline-flex shrink-0"
                  data-testid="sidebar-connection-slow"
                  role="status"
                >
                  <WifiLowIcon
                    className={cn(
                      "size-3",
                      onBackdrop ? "text-white/70" : "text-muted-foreground/70",
                    )}
                  />
                </span>
              }
            />
            <TooltipPopup side="bottom">
              {gt`${{ label: slowEnvironment.label }} is slow to respond. Still connected.`}
            </TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
      {/* T3-CUSTOM(expbkt3): END */}
    </div>
  );
}

function SidebarBrandMark({ onBackdrop }: { onBackdrop: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-baseline gap-1 text-sm font-medium tracking-tight">
      <T3Wordmark aria-label="T3" className="h-[1cap] w-auto shrink-0" />
      <span
        className={cn(
          "truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
          onBackdrop ? "text-white/70" : "text-muted-foreground",
        )}
      >
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
        {"Code"}
      </span>
    </span>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={label} onClick={onClick} size="icon">
            {icon}
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  // T3-CUSTOM(expbkt3)
  const isHub = useAtomValue(hubOverviewAtom) !== null;
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleIssuesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/issues", search: readIssueListPreferences() });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const handleUsageClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  return (
    // Keep room for undo and updates at the minimum sidebar width.
    <SidebarMenu className="flex-row items-center @max-[14.5rem]:has-[[data-host-pressure]]:[&_[data-size=icon]]:max-w-6">
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <>
          <SidebarUtilityItem
            icon={
              <>
                <SettingsIcon />
                {hasMcpFailures ? (
                  <span
                    aria-hidden
                    className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
                  />
                ) : null}
              </>
            }
            label={gt`Settings`}
            onClick={handleSettingsClick}
          />
          {pullRequestsSupported && !hiddenEntries.includes("pullRequests") ? (
            <SidebarUtilityItem
              icon={<PullRequestGlyph.pullRequest />}
              label={gt`Pull requests`}
              onClick={handlePullRequestsClick}
            />
          ) : null}
          {issuesSupported && !hiddenEntries.includes("issues") ? (
            <SidebarUtilityItem
              icon={<IssueGlyph.issue />}
              label={gt({ context: "sidebar link to the list of issues" })`Issues`}
              onClick={handleIssuesClick}
            />
          ) : null}
          {!hiddenEntries.includes("usage") ? (
            <SidebarUtilityItem
              icon={<ChartNoAxesColumnIcon />}
              label={gt`Usage`}
              onClick={handleUsageClick}
            />
          ) : null}
          {/* T3-CUSTOM(expbkt3): BEGIN — the hub's runners and saved sessions. */}
          {isHub ? (
            <SidebarUtilityItem
              icon={<ServerIcon />}
              label={gt`Hub`}
              onClick={() => {
                closeMobileSidebar();
                void navigate({ to: "/hub" });
              }}
            />
          ) : null}
          {/* T3-CUSTOM(expbkt3): END */}
        </>
      )}
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
      <SidebarHostPressureWarning />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  isElectron,
}: {
  isElectron: boolean;
}) {
  return (
    <SidebarFooter className="@container">
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <div className={cn(isElectron && "drag-region")}>
        <SidebarUtilityMenu />
      </div>
    </SidebarFooter>
  );
});

// T3-CUSTOM(expbkt3): BEGIN — surfaces connecting/failed desktop-local secondary
// environment bootstraps as sidebar notices.
export function SidebarEnvironmentNotices() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const secondaries = useDesktopLocalBootstraps();
  const localEnvByUrl = new Map<string, { phase: string; error: string | null }>();
  for (const environment of environments) {
    if (
      isDesktopLocalConnectionTarget(environment.entry.target) &&
      environment.displayUrl !== null
    ) {
      localEnvByUrl.set(environment.displayUrl, {
        phase: environment.connection.phase,
        error: environment.connection.error,
      });
    }
  }

  const connecting: string[] = [];
  const failed: Array<{ label: string; error: string | null }> = [];
  for (const bootstrap of secondaries) {
    const environment = bootstrap.httpBaseUrl
      ? localEnvByUrl.get(bootstrap.httpBaseUrl)
      : undefined;
    if (environment?.phase === "connected") continue;
    if (environment?.phase === "error") {
      failed.push({ label: bootstrap.label, error: environment.error });
    } else {
      connecting.push(bootstrap.label);
    }
  }

  if (connecting.length === 0 && failed.length === 0) return null;

  return (
    <SidebarGroup className="px-2 pt-2 pb-0">
      {connecting.length > 0 ? (
        <Alert
          variant="default"
          className="rounded-2xl border-border/40 bg-accent/40 text-muted-foreground"
        >
          <LoaderIcon className="animate-spin" />
          <AlertTitle className="text-xs font-medium text-foreground">
            <T>
              Connecting <Var>{connecting.join(", ")}</Var>
            </T>
          </AlertTitle>
        </Alert>
      ) : null}
      {failed.length > 0 ? (
        <Alert variant="warning" className="rounded-2xl border-warning/40 bg-warning/8">
          <TriangleAlertIcon />
          <AlertTitle>
            <T>
              Couldn't connect <Var>{failed.map((entry) => entry.label).join(", ")}</Var>
            </T>
          </AlertTitle>
          <AlertDescription>
            {failed
              .map((entry) => entry.error)
              .filter(Boolean)
              .join("; ") || gt`The backend didn't respond.`}
          </AlertDescription>
        </Alert>
      ) : null}
    </SidebarGroup>
  );
}
// T3-CUSTOM(expbkt3): END
