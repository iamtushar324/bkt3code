/**
 * T3-CUSTOM(expbkt3): a visible full-screen button on an inline MCP app card.
 */
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { useUniwindTheme } from "../../lib/useUniwindTheme";

export function McpAppFullscreenButton(props: { readonly onPress: () => void }) {
  const gt = useGT();
  const iconColor = useUniwindTheme()["--color-icon-subtle"];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("Full screen")}
      hitSlop={8}
      className="absolute right-2 top-2 h-7 w-7 items-center justify-center rounded-full border border-border/60 bg-card/80"
      onPress={props.onPress}
    >
      <SymbolView
        name="arrow.up.left.and.arrow.down.right"
        size={12}
        tintColor={iconColor}
        type="monochrome"
      />
    </Pressable>
  );
}
