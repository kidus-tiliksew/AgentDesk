// The notification listener and launch response must exist before a screen
// mounts, including when iOS starts the host without connecting a scene.
import "./src/notification-action-task";
import { Platform } from "react-native";

if (Platform.OS === "ios" && !__DEV__) {
  // Retain the stock entry's native runtime polyfills, without its UI.
  require("@expo/metro-runtime");
  // Keep the SDK 57 entry's registration, splash and error handling, but do
  // not evaluate its UI graph during a no-scene notification launch. Merely
  // registering a root does not render it. A later scene uses this same host
  // and renders the stock Router App (including its context and Head provider).
  // These are the same two entry exports used by expo-router/entry-classic;
  // recheck them when upgrading Expo Router.
  const { renderRootComponent } =
    require("expo-router/build/renderRootComponent") as typeof import("expo-router/build/renderRootComponent");
  const { createElement } = require("react") as typeof import("react");
  function App() {
    const { App: RouterApp } =
      require("expo-router/build/qualified-entry") as typeof import("expo-router/build/qualified-entry");
    return createElement(RouterApp);
  }
  renderRootComponent(App);
} else {
  // Keep the development launcher, Fast Refresh, web and Android entry as-is.
  require("expo-router/entry");
}
