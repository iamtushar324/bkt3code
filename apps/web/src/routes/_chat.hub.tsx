import { createFileRoute } from "@tanstack/react-router";

import { HubPage } from "../hub/HubPage";

export const Route = createFileRoute("/_chat/hub")({
  component: HubPage,
});
