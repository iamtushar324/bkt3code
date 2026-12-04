/**
 * T3-CUSTOM(expbkt3): host controls on an MCP app card: widen, side panel and full screen.
 */
import { useGT } from "gt-react";
import {
  FoldHorizontalIcon,
  Maximize2Icon,
  PanelRightIcon,
  UnfoldHorizontalIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

export interface McpAppCardControls {
  readonly wide?: boolean;
  /** Unset when the chat has no free width beside its column. */
  readonly onToggleWide?: () => void;
  /** Unset where the card cannot move, such as inside the side panel. */
  readonly onOpenInPanel?: () => void;
}

function ToolbarButton(props: {
  readonly label: string;
  readonly pressed?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label={props.label}
            aria-pressed={props.pressed}
            size="icon-xs"
            variant="glass"
            onClick={props.onClick}
          />
        }
      >
        {props.children}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{props.label}</TooltipPopup>
    </Tooltip>
  );
}

export function McpAppCardToolbar(props: {
  readonly controls: McpAppCardControls;
  readonly onFullscreen: (() => void) | undefined;
}) {
  const gt = useGT();
  const { wide = false, onToggleWide, onOpenInPanel } = props.controls;
  if (onToggleWide === undefined && onOpenInPanel === undefined && !props.onFullscreen) {
    return null;
  }
  return (
    <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/mcp-app:opacity-100 pointer-coarse:opacity-100">
      {onToggleWide ? (
        <ToolbarButton
          label={
            wide
              ? gt("Narrow", { $context: "button, returns an app card to the chat column" })
              : gt("Widen", { $context: "button, draws an app card across the chat" })
          }
          pressed={wide}
          onClick={onToggleWide}
        >
          {wide ? (
            <FoldHorizontalIcon className="size-3.5" />
          ) : (
            <UnfoldHorizontalIcon className="size-3.5" />
          )}
        </ToolbarButton>
      ) : null}
      {onOpenInPanel ? (
        <ToolbarButton label={gt("Open in side panel")} onClick={onOpenInPanel}>
          <PanelRightIcon className="size-3.5" />
        </ToolbarButton>
      ) : null}
      {props.onFullscreen ? (
        <ToolbarButton label={gt("Full screen")} onClick={props.onFullscreen}>
          <Maximize2Icon className="size-3.5" />
        </ToolbarButton>
      ) : null}
    </div>
  );
}

/** The full-screen header's way to move the app to the side panel, beside its exit button. */
export function McpAppOpenInPanelButton(props: { readonly onClick: () => void }) {
  const gt = useGT();
  return (
    <span className="ms-auto flex">
      <Button
        aria-label={gt("Open in side panel")}
        size="icon-sm"
        variant="ghost"
        onClick={props.onClick}
      >
        <PanelRightIcon className="size-4" />
      </Button>
    </span>
  );
}
