import type { StaticScreenProps } from "@react-navigation/native";
import type { ScopedThreadRef, TurnItemId } from "@t3tools/contracts";
import { AddProjectDestinationScreen } from "./AddProjectScreen";

type AddProjectDestinationRouteParams = {
  // T3-CUSTOM(expbkt3): GitHub credentials are resolved from the signed-in
  // environment user and never travel through navigation parameters.
  readonly environmentId?: string | string[];
  readonly source?: string | string[];
  readonly remoteUrl?: string | string[];
  readonly repositoryTitle?: string | string[];
  readonly repositoryName?: string | string[];
  readonly prompt?: string | string[];
  readonly subdirectory?: string;
  readonly handoff?: ScopedThreadRef & { readonly turnItemId?: TurnItemId };
};

export function AddProjectDestinationRoute({
  route,
}: StaticScreenProps<AddProjectDestinationRouteParams | undefined>) {
  return <AddProjectDestinationScreen {...(route.params ?? {})} />;
}
