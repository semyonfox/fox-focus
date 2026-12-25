import { answerQuestion, NOTE_LIMIT, questionShelves, yesNoLabel, type AgentQuestion, type YesNo } from "@shared/agent-questions";
import { relativeTime } from "@shared/work-threads";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useStore } from "@/lib/store";
import { colors, space } from "@/lib/theme";
import { Button, Field, Panel, T } from "./ui";

function QuestionCard({ question }: { question: AgentQuestion }) {
  const { refresh, notify } = useStore();
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const answer = async (value: YesNo) => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      await answerQuestion(question, value, note);
      notify(`Answered ${yesNoLabel(value)}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Your answer was not saved. Try again.");
    }
    await refresh();
    setSending(false);
  };

  return (
    <Panel style={styles.card}>
      <View style={styles.meta}>
        <T size="small" tone="faint">{question.agent}</T>
        <T size="small" tone="faint">{relativeTime(question.createdAt)}</T>
      </View>
      <T tone="strong" bold accessibilityRole="header">{question.question}</T>
      <T size="small" tone="muted">{`Suggests ${yesNoLabel(question.pick)}. ${question.reason}`}</T>
      {question.answer && question.answeredAt ? (
        <View style={styles.feedback}>
          <T size="small" bold>{`You said ${yesNoLabel(question.answer)}`}</T>
          {question.note ? <T size="small">{question.note}</T> : null}
          <T size="tiny" tone="faint">{`${question.usedAt ? `${question.agent} has your answer` : `Waiting for ${question.agent} to pick it up`} · ${relativeTime(question.answeredAt)}`}</T>
        </View>
      ) : (
        <View style={styles.controls}>
          {error ? <T size="small" tone="amber" accessibilityRole="alert" accessibilityLiveRegion="polite">{error}</T> : null}
          <Field value={note} onChangeText={setNote} placeholder="Add a note (optional)" maxLength={NOTE_LIMIT} editable={!sending} style={styles.note} />
          <View style={styles.buttons}>
            {(["no", "yes"] as const).map(value => (
              <View key={value} style={styles.button}>
                <Button label={yesNoLabel(value)} disabled={sending} onPress={() => { void answer(value); }} />
              </View>
            ))}
          </View>
        </View>
      )}
    </Panel>
  );
}

export function AgentQuestions() {
  const { rows } = useStore();
  const [showAnswered, setShowAnswered] = useState(false);
  const { cards, answered } = questionShelves(rows.questions);
  if (!cards.length && !answered.length) return null;
  return (
    <View style={styles.list}>
      {cards.map(question => <QuestionCard key={question.id} question={question} />)}
      {answered.length ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: showAnswered }} style={styles.shelf} onPress={() => setShowAnswered(shown => !shown)}>
          <T size="small" tone="muted">{`${showAnswered ? "Hide" : "Show"} earlier answers (${answered.length})`}</T>
        </Pressable>
      ) : null}
      {showAnswered ? answered.map(question => <QuestionCard key={question.id} question={question} />) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { marginTop: space.md },
  card: { marginTop: 0, marginBottom: space.md, gap: space.sm },
  meta: { flexDirection: "row", justifyContent: "space-between", gap: space.md },
  feedback: { gap: 2, paddingTop: space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line },
  controls: { gap: space.xs },
  note: { minHeight: 48 },
  buttons: { flexDirection: "row", gap: space.sm },
  button: { flex: 1 },
  shelf: { minHeight: 48, justifyContent: "center" },
});
