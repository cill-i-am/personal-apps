import type { Data } from "effect";

interface MessageContent {
  text: string;
  recipients: readonly string[];
  topic: "all-agents" | "household" | null;
  replyTo: string | null;
  attachments: readonly string[];
  kind: "note" | "task";
}

type SendDecision =
  | { _tag: "Insert"; fingerprint: string }
  | { _tag: "Replay"; id: string }
  | { _tag: "Conflict" };

export const decideSend: (
  previous: { id: string; fingerprint: string } | undefined,
  message: MessageContent,
) => SendDecision = (previous, message) => {
  const fingerprint = JSON.stringify(message);
  if (!previous) {
    return { _tag: "Insert", fingerprint };
  }
  const oldBroadcast =
    message.topic === "all-agents" &&
    previous.fingerprint ===
      JSON.stringify({ ...message, recipients: [...message.recipients, "intruder"].toSorted() });
  if (previous.fingerprint !== fingerprint && !oldBroadcast) {
    return { _tag: "Conflict" };
  }
  return { _tag: "Replay", id: previous.id };
};

export interface StoredTask {
  state: string;
  holder: string | null;
  token: string | null;
  until: number | null;
}

type TaskState =
  | { state: "ready" }
  | { state: "claimed"; holder: string; token: string; until: number }
  | { state: "complete" };

const taskState: (row: StoredTask, now: number) => TaskState = (row, now) => {
  if (row.state === "complete") {
    return { state: "complete" };
  }
  if (
    row.state === "claimed" &&
    row.holder !== null &&
    row.token !== null &&
    row.until !== null &&
    row.until > now
  ) {
    return { state: "claimed", holder: row.holder, token: row.token, until: row.until };
  }
  return { state: "ready" };
};

export type TaskCommand = Data.TaggedEnum<{
  Claim: { actor: string; leaseMs: number };
  Complete: { actor: string; token: string };
}>;

type TaskDecision =
  | { _tag: "Grant"; holder: string; until: number }
  | { _tag: "Complete" }
  | { _tag: "Reject"; reason: "task unavailable" | "lease lost" };

export const decideTask: (row: StoredTask, command: TaskCommand, now: number) => TaskDecision = (
  row,
  command,
  now,
) => {
  const task = taskState(row, now);
  if (command._tag === "Claim") {
    return task.state === "ready"
      ? { _tag: "Grant", holder: command.actor, until: now + command.leaseMs }
      : { _tag: "Reject", reason: "task unavailable" };
  }
  if (task.state !== "claimed" || task.holder !== command.actor || task.token !== command.token) {
    return { _tag: "Reject", reason: "lease lost" };
  }
  return { _tag: "Complete" };
};
