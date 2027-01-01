// T3-CUSTOM(expbkt3): the hub's page: its runners, the saved sessions, and the move of a
// stopped runner's session to another one.
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  HubOverview,
  HubRunner,
  HubSavedThread,
  HubSavedThreads,
  HubTranscript,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { SidebarInset } from "../components/ui/sidebar";
import { Switch } from "../components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { toastManager } from "../components/ui/toast";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { formatRelativeTimeLabel } from "../timestampFormat";
import {
  hubOverviewAtom,
  hubThreadsAtom,
  moveHubThread,
  readHubTranscript,
  readOlderHubThreads,
  updateHubRunner,
} from "./hubClient";
import { refreshHub } from "./hubConnections";

const GIBIBYTE = 1024 ** 3;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const threadKey = (thread: Pick<HubSavedThread, "environmentId" | "threadId">) =>
  `${thread.environmentId}:${thread.threadId}`;

function RunnerRow({ runner, canManage }: { runner: HubRunner; canManage: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const [saving, setSaving] = useState(false);
  const label = runner.label;
  const setTakesSessions = (takesSessions: boolean) => {
    setSaving(true);
    updateHubRunner({ environmentId: runner.environmentId, takesSessions })
      .then(refreshHub, (error: unknown) =>
        toastManager.add({
          type: "error",
          title: gt`The setting was not saved`,
          description: messageOf(error),
        }),
      )
      .finally(() => setSaving(false));
  };
  const { resources } = runner;
  return (
    <TableRow>
      <TableCell>
        <div className="flex items-center gap-2 font-medium">
          {label}
          {runner.isHub ? (
            <Badge variant="secondary">
              <T>Hub</T>
            </Badge>
          ) : null}
        </div>
        <div className="text-muted-foreground">
          {runner.platform === null ? "" : `${runner.platform} ${runner.arch ?? ""}`}
        </div>
      </TableCell>
      <TableCell>
        {runner.online ? (
          <Badge variant="success">
            <T>Online</T>
          </Badge>
        ) : (
          <div className="flex flex-col items-start gap-1">
            <Badge variant="error">
              <T>Not reachable</T>
            </Badge>
            <span className="text-muted-foreground">
              {runner.lastSeenAt === null
                ? gt`Never answered`
                : gt`Last answer ${{ time: formatRelativeTimeLabel(runner.lastSeenAt, undefined, m) }}`}
            </span>
          </div>
        )}
      </TableCell>
      <TableCell>
        {!runner.online || resources === null || resources.cpuUtilization === null
          ? "–"
          : gt`${{ cpu: Math.round(resources.cpuUtilization * 100) }}% CPU, ${{ memory: (resources.availableMemoryBytes / GIBIBYTE).toFixed(1) }} GB free`}
      </TableCell>
      <TableCell>{runner.online ? runner.activeSessions : "–"}</TableCell>
      <TableCell>
        <Switch
          aria-label={gt`Auto may use ${{ label }}`}
          checked={runner.takesSessions}
          disabled={!canManage || saving}
          onCheckedChange={setTakesSessions}
        />
      </TableCell>
    </TableRow>
  );
}

function MoveThread({
  thread,
  targets,
}: {
  thread: HubSavedThread;
  targets: ReadonlyArray<HubRunner>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [moving, setMoving] = useState(false);
  const target = targets.find((runner) => runner.environmentId === picked) ?? targets[0];
  if (target === undefined) {
    return (
      <span className="text-muted-foreground">
        <T>No other runner is online.</T>
      </span>
    );
  }
  const move = () => {
    setMoving(true);
    moveHubThread({
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      targetEnvironmentId: target.environmentId,
    })
      .then(
        async (moved) => {
          toastManager.add({
            type: "success",
            title: gt`The session is now on ${{ label: target.label }}`,
            description: gt`Send a message there to continue it.`,
          });
          await refreshHub();
          await navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: moved.environmentId, threadId: moved.threadId },
          });
        },
        (error: unknown) =>
          toastManager.add({
            type: "error",
            title: gt`The session was not moved`,
            description: messageOf(error),
          }),
      )
      .finally(() => setMoving(false));
  };
  return (
    <div className="flex items-center gap-2">
      <Select
        value={target.environmentId}
        onValueChange={(value) => setPicked(value)}
        itemToStringValue={(value) => value}
      >
        <SelectTrigger size="sm" className="w-auto max-w-56" aria-label={gt`Runner to move to`}>
          <SelectValue>{target.label}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {targets.map((runner) => (
            <SelectItem key={runner.environmentId} value={runner.environmentId}>
              {runner.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Button size="sm" disabled={moving} onClick={move}>
        {moving ? gt`Moving…` : gt`Move session`}
      </Button>
    </div>
  );
}

function SavedChat({
  transcript,
  targets,
  onClose,
}: {
  transcript: HubTranscript;
  targets: ReadonlyArray<HubRunner> | null;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { thread, messages } = transcript;
  return (
    <section className="flex flex-col gap-3" aria-label={gt`Saved chat`}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="min-w-0 flex-1 truncate text-base font-medium">{thread.title}</h2>
        {targets === null ? null : <MoveThread thread={thread} targets={targets} />}
        <Button size="sm" variant="outline" onClick={onClose}>
          <T>Close</T>
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        {gt`Saved copy. Last update ${{ updated: formatRelativeTimeLabel(thread.updatedAt, undefined, m) }}.`}{" "}
        {thread.codeSavedAt === null
          ? gt`The files are not saved, so a move takes the chat only.`
          : gt`Files saved ${{ saved: formatRelativeTimeLabel(thread.codeSavedAt, undefined, m) }}.`}{" "}
        {thread.codeNote}
      </p>
      {transcript.truncated ? (
        <p className="text-sm text-muted-foreground">
          <T>This chat is long, so the copy does not hold all of it.</T>
        </p>
      ) : null}
      <ol className="flex flex-col gap-3">
        {messages.map((message, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- a saved chat never reorders
          <li key={index} className="rounded-md border p-3">
            <div className="mb-1 text-xs text-muted-foreground">
              {message.role === "user" ? gt`You` : gt`Agent`}
            </div>
            <div className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
              {message.text}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** What one person sees. It holds their chats, so another person gets a new one. */
function HubContent({ overview }: { overview: HubOverview }) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState<HubTranscript | null>(null);
  /** Everything listed when older sessions were last asked for, and those. */
  const [older, setOlder] = useState<HubSavedThreads | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const { runners } = overview;
  const saved = useAtomValue(hubThreadsAtom);
  const newest = Option.getOrNull(AsyncResult.value(saved));
  const listed = newest?.userId === overview.userId ? newest : null;
  const fresh = new Set(listed?.threads.map(threadKey));
  const threads = [
    ...(listed?.threads ?? []),
    ...(older?.threads.filter((thread) => !fresh.has(threadKey(thread))) ?? []),
  ];
  const last = threads.at(-1);
  const hasMore = (older ?? listed)?.more === true;
  const showOlder = (from: HubSavedThread) => {
    setIsLoading(true);
    readOlderHubThreads(from)
      .then(
        (page) => setOlder({ threads: [...threads, ...page.threads], more: page.more }),
        (error: unknown) =>
          toastManager.add({
            type: "error",
            title: gt`The older sessions could not be read`,
            description: messageOf(error),
          }),
      )
      .finally(() => setIsLoading(false));
  };
  const runnerOf = (thread: HubSavedThread) =>
    runners.find((runner) => runner.environmentId === thread.environmentId);
  // Only a stopped runner's session moves here, and a move without an answer can be tried again.
  const canMove = (thread: HubSavedThread) =>
    thread.moveUnfinished || (thread.movedTo === null && runnerOf(thread)?.online === false);
  const targetsOf = (thread: HubSavedThread) =>
    !canMove(thread)
      ? null
      : runners.filter((runner) => runner.online && runner.environmentId !== thread.environmentId);
  const read = (thread: HubSavedThread) => {
    readHubTranscript(thread.environmentId, thread.threadId).then(setOpen, (error: unknown) =>
      toastManager.add({
        type: "error",
        title: gt`The saved chat could not be read`,
        description: messageOf(error),
      }),
    );
  };
  if (open !== null) {
    return (
      <SavedChat transcript={open} targets={targetsOf(open.thread)} onClose={() => setOpen(null)} />
    );
  }
  return (
    <>
      <section className="flex flex-col gap-3">
        <h2 className="text-base font-medium">
          <T>Runners</T>
        </h2>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{gt`Runner`}</TableHead>
              <TableHead>{gt`State`}</TableHead>
              <TableHead>{gt`Load`}</TableHead>
              <TableHead>{gt`Running sessions`}</TableHead>
              <TableHead>{gt`Auto may use it`}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {runners.map((runner) => (
              <RunnerRow
                key={runner.environmentId}
                runner={runner}
                canManage={overview.canManage}
              />
            ))}
          </TableBody>
        </Table>
      </section>
      <section className="flex flex-col gap-3">
        <h2 className="text-base font-medium">
          <T>Saved sessions</T>
        </h2>
        <p className="text-sm text-muted-foreground">
          <T>
            Copies of your sessions on the other runners, kept for 30 days. When a runner stops, you
            can read its sessions here and move them to another one.
          </T>
        </p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{gt`Session`}</TableHead>
              <TableHead>{gt`Runner`}</TableHead>
              <TableHead>{gt`Last update`}</TableHead>
              <TableHead>{gt`Files`}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {threads.map((thread) => (
              <TableRow key={threadKey(thread)}>
                <TableCell>
                  <div className="font-medium">{thread.title}</div>
                  <div className="text-muted-foreground">{thread.projectTitle}</div>
                </TableCell>
                <TableCell>
                  {thread.movedTo === null
                    ? (runnerOf(thread)?.label ?? gt`Removed runner`)
                    : thread.movedTo.threadId === null
                      ? gt`Move to ${{ label: thread.movedTo.label }} not finished`
                      : gt`Moved to ${{ label: thread.movedTo.label }}`}
                </TableCell>
                <TableCell>{formatRelativeTimeLabel(thread.updatedAt, undefined, m)}</TableCell>
                <TableCell>{thread.codeSavedAt === null ? gt`Not saved` : gt`Saved`}</TableCell>
                <TableCell>
                  <Button size="sm" variant="outline" onClick={() => read(thread)}>
                    <T>Read</T>
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {AsyncResult.isFailure(saved) ? (
          <p className="text-sm text-destructive">
            <T>The list of saved sessions could not be read. It is tried again.</T>
          </p>
        ) : listed !== null && threads.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>No session is saved yet.</T>
          </p>
        ) : null}
        {hasMore && last !== undefined ? (
          <Button
            size="sm"
            variant="outline"
            className="self-start"
            disabled={isLoading}
            onClick={() => showOlder(last)}
          >
            <T>Show older sessions</T>
          </Button>
        ) : null}
      </section>
    </>
  );
}

export function HubPage() {
  const overview = useAtomValue(hubOverviewAtom);
  return (
    <SidebarInset>
      <WorkspacePageHeader electron={isElectron}>
        <h1 className="text-sm font-medium">
          <T>Hub</T>
        </h1>
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto flex max-w-5xl flex-col gap-8 p-6">
          {overview === null ? (
            <p className="text-sm text-muted-foreground">
              <T>This server is not a hub, or it did not answer yet.</T>
            </p>
          ) : (
            <HubContent key={overview.userId ?? ""} overview={overview} />
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
