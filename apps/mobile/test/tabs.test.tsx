import { render } from "@testing-library/react-native";
import { Platform } from "react-native";
import TabsLayout from "../app/(app)/(tabs)/_layout";
import { type Theme, themes } from "../src/theme";
import { setQuery } from "./fakes";

// The props the tabs layout gives the native tab bar. Android draws a pill
// behind the selected icon and takes its color from the app's theme
// (DEC-17(4)); iOS and web get no override.

const mockNativeTabs = jest.fn();
let mockTheme: Theme;

jest.mock("expo-router/unstable-native-tabs", () => {
  const Trigger = Object.assign(() => null, {
    Icon: () => null,
    Label: () => null,
    Badge: () => null,
    VectorIcon: () => null,
  });
  return {
    NativeTabs: Object.assign(
      (props: Record<string, unknown>) => {
        mockNativeTabs(props);
        return null;
      },
      { Trigger },
    ),
  };
});

jest.mock("../src/theme", () => ({
  ...jest.requireActual("../src/theme"),
  useTheme: () => mockTheme,
}));

function tabBarProps(os: typeof Platform.OS, theme: Theme): Record<string, unknown> {
  jest.replaceProperty(Platform, "OS", os);
  mockTheme = theme;
  render(<TabsLayout />);
  return mockNativeTabs.mock.lastCall[0];
}

beforeEach(() => {
  mockNativeTabs.mockClear();
  setQuery("decisions/app:listPending", []);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each(Object.entries(themes))("the native tab bar in %s", (_name, theme) => {
  test("on Android takes the accent and the theme's pill color", () => {
    expect(tabBarProps("android", theme)).toMatchObject({
      tintColor: theme.accent,
      badgeBackgroundColor: theme.red,
      indicatorColor: theme.tabIndicator,
    });
  });

  test.each(["ios", "web"] as const)("on %s gets no pill color", (os) => {
    const props = tabBarProps(os, theme);

    expect(props).toMatchObject({ tintColor: theme.accent, badgeBackgroundColor: theme.red });
    expect(props).not.toHaveProperty("indicatorColor");
  });
});
