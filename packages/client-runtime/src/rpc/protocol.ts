import * as Effect from "effect/Effect";
import { RpcClient } from "effect/rpc";

import { WsRpcClientGroup } from "./clientGroup.ts";

export const makeWsRpcProtocolClient = RpcClient.make(WsRpcClientGroup);
type RpcClientFactory = typeof makeWsRpcProtocolClient;
export type WsRpcProtocolClient =
  RpcClientFactory extends Effect.Effect<infer Client, any, any> ? Client : never;

// A server busy for a few seconds stops answering pings. Allow 15 seconds
// without any frame before dropping the socket.
// T3-CUSTOM(expbkt3): 30 s, not 15 s. Production stalls of 3-14 s dropped live sockets, and each
// reconnect added load (TEC-1837). A closed or failed socket still ends the session at once.
export const PING_TIMEOUT = "30 seconds";
