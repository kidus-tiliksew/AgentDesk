import * as WebBrowser from "expo-web-browser";
import { useMemo } from "react";
import { Linking, Platform, StyleSheet, Text, View } from "react-native";
import Markdown, { MarkdownIt, type RenderRules } from "react-native-markdown-display";
import { radius, type Theme, useTheme } from "./theme";

const mono = Platform.select({ ios: "Menlo", default: "monospace" });

// The library's own parser leaves a bare address as plain text. This one links
// it, but only with http:// or https:// written out, so a file name such as
// README.md or an email address in an agent's text does not become a link.
const parser = MarkdownIt({ typographer: true, linkify: true });
parser.linkify
  .set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false })
  .add("ftp:", null)
  .add("mailto:", null)
  .add("//", null);

// Where a link leads: a web page, the phone's mail or phone app, or nowhere.
// An agent writes the body, so a link can start nothing else on the phone.
function linkTarget(href: string): "web" | "app" | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  switch (url.protocol) {
    case "http:":
    case "https:":
      // The parser also accepts https:example.com, which no browser sheet opens.
      return /^https?:\/\/[^/]/i.test(href) ? "web" : null;
    case "mailto:":
    case "tel:":
      return "app";
    default:
      return null;
  }
}

// Web pages open in the in-app browser sheet, so closing it returns to the
// decision. A failure is dropped without a log, because the address is part of
// the decision's content.
function openLink(href: string): false {
  const target = linkTarget(href);
  if (target === "web") {
    WebBrowser.openBrowserAsync(href).catch(() => {});
  } else if (target === "app") {
    Linking.openURL(href).catch(() => {});
  }
  // The library opens the address itself after anything but false.
  return false;
}

const rules: RenderRules = {
  // The library's link has no role, so VoiceOver and TalkBack read it as text.
  link: (node, children, _parents, styles) => {
    const { href } = node.attributes;
    return linkTarget(href) === null ? (
      <Text key={node.key}>{children}</Text>
    ) : (
      <Text
        key={node.key}
        accessibilityRole="link"
        onPress={() => openLink(href)}
        style={styles.link}
      >
        {children}
      </Text>
    );
  },
};

// The library's defaults are light-scheme greys (#F5F5F5 code, #000 rules),
// so every colored rule is set from the theme for both schemes. A settled
// decision's body reads in the secondary color (prototype "Decision:
// settled").
function markdownStyles(theme: Theme, muted: boolean) {
  const code = {
    backgroundColor: theme.fill,
    borderWidth: 0,
    borderRadius: 6,
    color: theme.text,
    fontFamily: mono,
    fontSize: 14,
  };
  return StyleSheet.create({
    body: { color: muted ? theme.textSecondary : theme.text, fontSize: 16, lineHeight: 23 },
    paragraph: { marginBottom: 10, marginTop: 0 },
    heading1: { fontSize: 22, fontWeight: "700", marginBottom: 6 },
    heading2: { fontSize: 19, fontWeight: "700", marginBottom: 6 },
    heading3: { fontSize: 17, fontWeight: "600", marginBottom: 4 },
    link: { color: theme.accent, textDecorationLine: "underline" },
    code_inline: { ...code, paddingHorizontal: 4 },
    code_block: { ...code, borderRadius: radius.small, padding: 10, marginBottom: 10 },
    fence: { ...code, borderRadius: radius.small, padding: 10, marginBottom: 10 },
    blockquote: {
      backgroundColor: theme.fill,
      borderColor: theme.accent,
      borderLeftWidth: 3,
      borderRadius: 4,
      marginLeft: 0,
      marginBottom: 10,
      paddingHorizontal: 10,
    },
    hr: { backgroundColor: theme.separator, height: StyleSheet.hairlineWidth, marginVertical: 10 },
    table: { borderColor: theme.separator, borderRadius: 6, marginBottom: 10 },
    thead: { backgroundColor: theme.fill },
    tr: { borderColor: theme.separator },
  });
}

// A decision's body rendered as Markdown (req-mobile-app AC-3.1).
export function DecisionBody({ body, muted }: { body: string; muted: boolean }) {
  const theme = useTheme();
  const style = useMemo(() => markdownStyles(theme, muted), [theme, muted]);
  return (
    <View style={{ paddingHorizontal: 20 }}>
      <Markdown markdownit={parser} onLinkPress={openLink} rules={rules} style={style}>
        {body}
      </Markdown>
    </View>
  );
}
