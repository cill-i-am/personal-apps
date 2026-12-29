import type { D1Database } from "@cloudflare/workers-types";
import { APIError } from "better-auth/api";
import { Schema as S } from "effect";

const code = S.Struct({ code: S.String.check(S.isPattern(/^[\w-]{43}$/u)) });
const demo = S.Struct({
  email: S.String.check(
    S.isMaxLength(254),
    S.isPattern(/^[a-z0-9_%+'-]+(?:\.[a-z0-9_%+'-]+)*@example\.test$/iu),
  ),
  name: S.Trim.check(S.isMinLength(1), S.isMaxLength(120), S.isPattern(/^[^\p{Cc}]+$/u)),
});
const strict = { onExcessProperty: "error" } as const;

export const codeDigest = async function codeDigest(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

export const registrationContext = async function registrationContext(
  input: unknown,
  local: boolean,
) {
  const ticket = S.decodeUnknownOption(code, strict)(input);
  if (ticket._tag === "Some") {
    return await codeDigest(ticket.value.code);
  }
  const sample = S.decodeUnknownOption(demo, strict)(input);
  return local && sample._tag === "Some" ? JSON.stringify(sample.value) : null;
};

const deny: () => never = function deny() {
  throw new APIError("FORBIDDEN");
};

const eligible = `digest = ? AND expires_at > ? AND (
  (user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM user u WHERE u.id = enrollment_ticket.user_id
      AND u.email = enrollment_ticket.email AND u.email_verified = 1
  )) OR (invitation_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM invitation i WHERE i.id = enrollment_ticket.invitation_id
      AND i.email = enrollment_ticket.email AND i.accepted_by IS NULL
  ) AND NOT EXISTS (SELECT 1 FROM user u WHERE lower(u.email) = enrollment_ticket.email))
)`;

export const enrollmentSubject = async function enrollmentSubject(
  db: D1Database,
  context: string,
  local: boolean,
) {
  if (local && context.startsWith("{")) {
    const sample = S.decodeUnknownSync(demo, strict)(JSON.parse(context));
    const email = sample.email.toLowerCase();
    if (await db.prepare("SELECT 1 FROM user WHERE lower(email) = ?").bind(email).first()) {
      deny();
    }
    return { id: crypto.randomUUID(), name: email, displayName: sample.name };
  }
  const ticket = await db
    .prepare(`SELECT user_id, email FROM enrollment_ticket WHERE ${eligible}`)
    .bind(context, Date.now())
    .first<{ user_id: string | null; email: string }>();
  if (!ticket) {
    return deny();
  }
  return { id: ticket.user_id ?? crypto.randomUUID(), name: ticket.email };
};

interface Subject {
  id: string;
  name: string;
}

export const finishEnrollment = async function finishEnrollment(
  db: D1Database,
  context: string,
  subject: Subject,
  local: boolean,
) {
  const now = Date.now();
  const insert = "INSERT INTO user(id, name, email, email_verified, created_at, updated_at)";
  if (local && context.startsWith("{")) {
    const sample = S.decodeUnknownSync(demo, strict)(JSON.parse(context));
    await db
      .prepare(`${insert} VALUES (?, ?, ?, 1, ?, ?)`)
      .bind(subject.id, sample.name, sample.email.toLowerCase(), now, now)
      .run();
    return;
  }

  const [created, consumed] = await db.batch<{ user_id: string | null }>([
    db
      .prepare(`${insert} SELECT ?, email, email, 1, ?, ? FROM enrollment_ticket
      WHERE ${eligible} AND email = ? AND invitation_id IS NOT NULL`)
      .bind(subject.id, now, now, context, now, subject.name),
    db
      .prepare(`DELETE FROM enrollment_ticket WHERE digest = ? AND email = ? AND (
       (invitation_id IS NOT NULL AND EXISTS (SELECT 1 FROM user WHERE id = ? AND email = enrollment_ticket.email))
       OR (user_id = ? AND ${eligible})) RETURNING user_id`)
      .bind(context, subject.name, subject.id, subject.id, context, now),
  ]);
  if (
    created === undefined ||
    consumed === undefined ||
    consumed.results.length !== 1 ||
    consumed.results[0] === undefined ||
    (created.meta.changes !== 1 && consumed.results[0]?.user_id !== subject.id)
  ) {
    deny();
  }
};
