import { Component, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { colors, font, radius, space } from "@/lib/theme";

type State = { error: string | null; attempt: number };

export class ScreenBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Pick<State, "error"> {
    return { error: error instanceof Error && error.message ? error.message : "This screen hit a problem" };
  }

  private reset = () => {
    this.setState(state => ({ error: null, attempt: state.attempt + 1 }));
  };

  render() {
    if (this.state.error) {
      return (
        <View style={styles.fallback}>
          <Text style={styles.title} accessibilityRole="header">This screen hit a problem</Text>
          <Text style={styles.detail}>{this.state.error}</Text>
          <Pressable accessibilityRole="button" onPress={this.reset} style={styles.button}>
            <Text style={styles.buttonText}>Try again</Text>
          </Pressable>
        </View>
      );
    }
    return <View key={this.state.attempt} style={styles.fill}>{this.props.children}</View>;
  }
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  fallback: {
    flex: 1, backgroundColor: colors.page, padding: space.lg, justifyContent: "center", gap: space.md,
  },
  title: { color: colors.strong, fontSize: font.body, fontWeight: "600" },
  detail: { color: colors.muted, fontSize: font.small },
  button: {
    alignSelf: "flex-start", minHeight: 48, minWidth: 48, justifyContent: "center",
    backgroundColor: colors.accent, borderRadius: radius, paddingHorizontal: space.md,
  },
  buttonText: { color: colors.page, fontSize: font.small, fontWeight: "600" },
});
