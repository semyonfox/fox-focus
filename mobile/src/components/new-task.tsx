import type { TaskCreateInput } from "@shared/row-model";
import { useState } from "react";
import { defaultDestination, defaultPlan, noDestination, oneLine, randomKey } from "@/lib/api";
import { useStore } from "@/lib/store";
import { DayField } from "./plan-editor";
import { TaskCreationPreview } from "./task-creation-preview";
import { Actions, Button, Field, Panel, T } from "./ui";

// keep the exact outgoing fields and destination visible before the owner approves creation
export function NewTask({ onClose }: { onClose: () => void }) {
  const { rows } = useStore();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [doOn, setDoOn] = useState<string | null>(null);
  // one nonce per draft, so reviewing twice can never create twice
  const [nonce] = useState(() => `manual-${randomKey()}`);
  const [creation, setCreation] = useState<{ input: TaskCreateInput; listName: string } | null>(null);
  const destination = defaultDestination(rows);

  const review = () => {
    if (!destination || !title.trim()) return;
    setCreation({ listName: destination.listName, input: {
      destination: { accountId: destination.accountId, listId: destination.listId },
      nonce,
      title: oneLine(title, 1024),
      notes: notes.trim(),
      doOn,
      plan: defaultPlan,
    } });
  };

  return (
    <Panel>
      {creation ? <TaskCreationPreview {...creation} onClose={() => setCreation(null)} onCreated={() => { setCreation(null); onClose(); }} /> : null}
      <Field label="Title" value={title} onChangeText={setTitle} placeholder="What needs doing" autoFocus maxLength={1024} returnKeyType="next" />
      <Field label="Notes" value={notes} onChangeText={setNotes} placeholder="Optional" multiline maxLength={4000} />
      {destination ? null : <T size="small" tone="amber">{noDestination}</T>}
      <DayField label="Due" value={doOn} onChange={setDoOn} />
      <Actions>
        <Button label="Review" tone="primary" disabled={!destination || !title.trim()} onPress={review} />
        <Button label="Cancel" tone="quiet" onPress={onClose} />
      </Actions>
    </Panel>
  );
}
