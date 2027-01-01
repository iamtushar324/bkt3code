// T3-CUSTOM(expbkt3): every hub and runner route, behind one line in `server.ts`.
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";

import * as Hub from "./Hub.ts";
import { hubRouteLayer } from "./hubHttp.ts";
import * as HubRunner from "./HubRunner.ts";
import { hubRunnerRouteLayer } from "./runnerHttp.ts";

export const hubLayer = Layer.mergeAll(hubRouteLayer, hubRunnerRouteLayer).pipe(
  HttpRouter.provideRequest(Hub.layer.pipe(Layer.provideMerge(HubRunner.layer))),
);
