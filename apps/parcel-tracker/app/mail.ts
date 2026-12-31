import type { Data } from "effect";
import { Predicate } from "effect";
import { StorageFailure } from "./persisted.ts";
import { activeEvents, add, record, update } from "./domain.ts";
import type { Parcel } from "./domain.ts";

export type Brand = "IKEA" | "Harry Corry" | "Amazon" | "Scatter Box" | "DPD" | "An Post";
export type Rules = ReadonlyMap<string, Brand>;
export const verified: Rules = new Map();
interface Part {
  headers?: { name: string; value: string }[];
  mimeType?: string;
  filename?: string;
  body?: { data?: string };
  parts?: Part[];
}
interface Message {
  id: string;
  internalDate: string;
  payload: Part;
}
export type Get = (url: string) => Promise<unknown>;
interface Flag {
  reason: string;
  when: number;
}
export interface State {
  candidates?: Record<string, { name: string; source: Brand }>;
  through?: number;
  end?: number;
  seen: Record<string, number>;
  review: Record<string, Flag>;
}
export const empty: () => State = () => ({ seen: {}, review: {} });
const H = 3600;
type WindowState = Data.TaggedEnum<{
  Ready: { through: number | undefined };
  Pinned: { through: number | undefined; end: number };
}>;
const transitionWindow = {
  Begin: (current: WindowState, now: number) => {
    if (current._tag === "Pinned") {
      return current;
    }
    const { through } = current;
    return {
      _tag: "Pinned",
      through,
      end: Math.min(now, (through ?? now) + 3 * H),
    } satisfies WindowState;
  },
  Complete: (current: WindowState, end: number) => {
    if (current._tag !== "Pinned" || end !== current.end) {
      throw new Error("Invalid window");
    }
    return { _tag: "Ready", through: current.end } satisfies WindowState;
  },
};
const checkpoint = ({ through, end }: State) =>
  (end === undefined
    ? { _tag: "Ready", through }
    : { _tag: "Pinned", through, end }) satisfies WindowState;

export const begin = (s: State, now: number) => {
  const next = transitionWindow.Begin(checkpoint(s), now);
  if (
    next.end > now ||
    (next.through !== undefined && (next.end < next.through || next.end > next.through + 3 * H))
  ) {
    throw new StorageFailure(undefined);
  }
  s.end = next.end;
  return { start: (next.through ?? next.end - 3 * H) - 6 * H, end: next.end };
};
const fingerprint = async (id: string) => {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
};
const text: (p: Part) => string | null = (p) => {
  if (
    (p.filename ?? "") ||
    p.headers?.some(
      (h) => h.name.toLowerCase() === "content-disposition" && /^\s*attachment\b/iu.test(h.value),
    ) === true
  ) {
    return "";
  }
  if (p.mimeType === "text/plain" && p.body?.data !== undefined && p.body.data !== "") {
    const { data } = p.body;
    if (data.length > 100_000) {
      return null;
    }
    return new TextDecoder().decode(
      Uint8Array.from(
        atob(data.replaceAll("-", "+").replaceAll("_", "/")),
        (c) => c.codePointAt(0) ?? 0,
      ),
    );
  }
  if (!(p.mimeType?.startsWith("multipart/") === true)) {
    return "";
  }
  const parts: string[] = [];
  for (const child of p.parts ?? []) {
    const value = text(child);
    if (value === null) {
      return null;
    }
    if (value) {
      parts.push(value);
    }
  }
  return parts.join("\n");
};
const sender = (p: Part, rules: Rules) => {
  const headers = (name: string) =>
    p.headers?.filter((h) => h.name.toLowerCase() === name).map((h) => h.value.trim()) ?? [];
  const from = headers("from");
  const auth = headers("authentication-results");
  if (from.length !== 1 || auth.length !== 1 || from[0] === undefined || auth[0] === undefined) {
    return null;
  }
  const mailbox = /^(?:[^<>,@]*<(?<bracketed>[^<>\s,]+)>|(?<plain>[^<>\s,]+))$/u.exec(from[0]);
  const address = (mailbox?.groups?.bracketed ?? mailbox?.groups?.plain ?? "").toLowerCase();
  const brand = rules.get(address);
  if (!brand || !/^mx\.google\.com\s*;/iu.test(auth[0])) {
    return null;
  }
  return authenticated(address, auth[0]) ? brand : null;
};
const authenticated = (address: string, result: string) => {
  const [, domain] = address.split("@");
  const dmarc = result.split(";").filter((s) => /^\s*dmarc=/iu.test(s));
  if (
    domain === undefined ||
    dmarc.length !== 1 ||
    dmarc[0] === undefined ||
    !/^\s*dmarc=pass\s/iu.test(dmarc[0]) ||
    /\bheader\.from=(?<domain>[a-zA-Z0-9_.-]+)/iu.exec(dmarc[0])?.groups?.domain?.toLowerCase() !==
      domain
  ) {
    return false;
  }
  return true;
};
const signals = [
  ["eta", /^(?:eta|(?:estimated|expected) delivery(?: date)?)(?::[ \t]*\d{4}-\d\d-\d\d)?$/iu],
  ["ordered", /\border (?:confirmed|confirmation|received)\b/iu],
  ["shipped", /\b(?:has been (?:shipped|dispatched)|dispatch confirmation|on its way)\b/iu],
  ["out_for_delivery", /\bout for delivery\b/iu],
  ["delivered", /\b(?:has been delivered|delivery confirmation)\b/iu],
  ["return_pending", /\breturn (?:requested|authorised|authorized)\b/iu],
  ["returned", /\breturn received\b/iu],
  ["refund_landed", /\brefund (?:credited|received)\b/iu],
] as const;
const carriers: Partial<Record<Brand, "dpd_ie" | "an_post">> = {
  DPD: "dpd_ie",
  "An Post": "an_post",
};
const checkCarrier = (body: string, brand: Brand, state: State) => {
  const labels = [
    ...body.matchAll(/^[ \t]*(?:carrier|courier|delivered by)[ \t]*:[ \t]*(?<name>[^\r\n]*)/gimu),
  ];
  if (labels.length) {
    const name = (labels[0]?.groups?.name ?? "").trim().replaceAll(/[ \t]+/gu, " ");
    if (
      labels.length !== 1 ||
      !/^[a-zA-Z][a-zA-Z0-9-]*(?: [a-zA-Z0-9-]+){0,3}$/u.test(name) ||
      name.length > 40 ||
      /ignore|click|script|visit|http|instructions|run |send /iu.test(name)
    ) {
      return "untrusted_carrier";
    }
    if (/^dpd(?: ireland)?$/iu.test(name)) {
      return { label: "dpd_ie" };
    }
    if (/^an post$/iu.test(name)) {
      return { label: "an_post" };
    }
    if (/^amazon(?: logistics)?$/iu.test(name)) {
      return { label: "amazon" };
    }
    const key = `carrier:${name.toLowerCase()}`;
    state.candidates ??= {};
    const queue = state.candidates;
    if (!queue[key]) {
      queue[key] = { name, source: brand };
      return "unknown_carrier";
    }
    return null;
  }
  return { label: undefined };
};
const identify = (body: string, brand: Brand, label: string | undefined) => {
  const orders = new Set(
    [
      ...body.matchAll(
        /\border(?:\s+(?:id|number|no\.?))?\s*[:#]\s*(?<identifier>[a-z\d-]{4,48})(?![\w/-])/giu,
      ),
    ].map((x) => x.groups?.identifier),
  );
  const tracks = new Set(
    [
      ...body.matchAll(
        /\b(?:tracking|parcel|consignment)(?:\s+(?:id|number|no\.?))?\s*[:#]\s*(?<identifier>[a-z\d-]{5,48})(?![\w/-])/giu,
      ),
    ].map((x) => (x.groups?.identifier ?? "").toUpperCase()),
  );
  if (orders.size > 1 || tracks.size > 1) {
    return "multiple_identifiers";
  }
  const [orderId] = orders;
  const [trackingId] = tracks;
  const carrier = carriers[brand];
  if (
    (carrier && trackingId === undefined) ||
    (!carrier && orderId === undefined) ||
    [orderId, trackingId].some((id) => id !== undefined && !/\d/u.test(id))
  ) {
    return "missing_identity";
  }
  if (carrier && label !== undefined && label !== carrier) {
    return "identity_conflict";
  }
  return { orderId, trackingId, carrier, brand, declaredCarrier: carrier ?? label };
};
type Identity = Exclude<ReturnType<typeof identify>, string>;
const conflicts = (
  p: Parcel,
  { brand, orderId, trackingId, carrier, declaredCarrier }: Identity,
  outbound: boolean,
) =>
  !!(p.closedAt ?? "") ||
  (!carrier && p.merchant.toLowerCase() !== brand.toLowerCase()) ||
  (orderId !== undefined && (p.orderId ?? "") && orderId !== p.orderId) ||
  (trackingId !== undefined && (p.trackingId ?? "") && trackingId !== p.trackingId) ||
  (declaredCarrier !== undefined && p.carrier !== "generic" && p.carrier !== declaredCarrier) ||
  (outbound && p.direction !== "outbound_return") ||
  (!outbound && p.direction === "outbound_return" && !carrier);
const checkRefund = (body: string, p: Parcel, event: Parameters<typeof record>[1]) => {
  if (event.status === "refund_landed") {
    const amounts = [
      ...body.matchAll(
        /\b[Rr]efund amount:\s*(?<currency>[A-Z]{3})\s+(?<amount>\d{1,7}\.\d{2})[ \t]*\r?$/gmu,
      ),
    ];
    if (
      body.match(/\brefund amount:/giu)?.length !== 1 ||
      amounts.length !== 1 ||
      !amounts[0] ||
      p.currency !== amounts[0].groups?.currency ||
      Number(amounts[0].groups?.amount) !== p.expectedRefund
    ) {
      return "check_refund";
    }
    event.amount = Number(amounts[0].groups?.amount);
  }
  return null;
};
const applyEvent = (
  all: Parcel[],
  p: Parcel,
  { trackingId, declaredCarrier: carrier }: Identity,
  event: Parameters<typeof record>[1],
) => {
  const { status, at } = event;
  const active = activeEvents(p);
  if (
    status === "delivered" &&
    active.some((e) => ["ordered", "shipped", "out_for_delivery"].includes(e.status) && e.at > at)
  ) {
    return "stale_status";
  }
  const prior = active.filter(
    (e) =>
      (status === "delivered" || ["email_manual", "gmail"].includes(e.source)) &&
      e.status === status,
  );
  if (prior.length) {
    if (trackingId !== undefined && !(p.trackingId ?? "")) {
      return "new_tracking_on_replay";
    }
    if (prior.some((e) => e.amount !== event.amount)) {
      return "check_amount";
    }
    if (carrier !== undefined && p.carrier === "generic") {
      update(all, p, { carrier });
    }
    return null;
  }
  const rank = ["ordered", "shipped", "out_for_delivery", "delivered"];
  if (
    rank.includes(status) &&
    active.some((e) => e.at <= at && rank.indexOf(e.status) > rank.indexOf(status))
  ) {
    return "stale_status";
  }
  if (
    (trackingId !== undefined && !(p.trackingId ?? "")) ||
    (carrier !== undefined && p.carrier === "generic")
  ) {
    update(all, p, {
      ...(trackingId === undefined ? {} : { trackingId }),
      ...(carrier === undefined ? {} : { carrier }),
    });
  }
  record(p, event, "gmail");
  return null;
};
const estimate = (body: string) => {
  const labels = [
    ...body.matchAll(
      /^[ \t]*(?:eta|(?:estimated|expected)[ \t]+delivery(?:[ \t]+date)?)[ \t]*:[ \t]*(?<value>[^\r\n]*)/gimu,
    ),
  ];
  const value = labels[0]?.groups?.value?.trim();
  if (value === undefined) {
    return value;
  }
  if (
    labels.length !== 1 ||
    !/^\d{4}-\d\d-\d\d$/u.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  ) {
    return null;
  }
  return value;
};
const applyEstimate = (
  all: Parcel[],
  p: Parcel,
  at: string,
  expectedDate: string | undefined,
  carrier: string | undefined,
) => {
  if (expectedDate !== undefined) {
    if (
      p.direction !== "inbound" ||
      (p.expectedDate !== null && p.expectedDate !== expectedDate) ||
      activeEvents(p).some((e) => e.status === "delivered" || e.at > at)
    ) {
      return "eta_conflict";
    }
    if (p.expectedDate === null || (carrier !== undefined && p.carrier === "generic")) {
      update(all, p, { expectedDate, ...(carrier === undefined ? {} : { carrier }) });
    }
  }
  return null;
};
const initialCarrier = ({ declaredCarrier, brand }: Identity) =>
  declaredCarrier ?? (brand === "Amazon" ? "amazon" : "generic");
const matchEvent = (
  all: Parcel[],
  identity: Identity,
  status: string,
  at: string,
  body: string,
) => {
  const { orderId, trackingId, carrier, brand } = identity;
  const outbound = ["return_pending", "returned", "refund_landed"].includes(status);
  if (carrier && outbound) {
    return "carrier_return_uncertain";
  }
  const expectedDate = ["eta", "ordered", "shipped", "out_for_delivery"].includes(status)
    ? estimate(body)
    : undefined;
  if (expectedDate === null || (status === "eta" && expectedDate === undefined)) {
    return "uncertain_eta";
  }
  const related = all.filter(
    (p) =>
      p.dataset === "personal" &&
      ((trackingId !== undefined && p.trackingId === trackingId) ||
        (orderId !== undefined &&
          p.orderId === orderId &&
          !carrier &&
          p.merchant.toLowerCase() === brand.toLowerCase())),
  );
  if (related.length > 1) {
    return "ambiguous_match";
  }
  const [p] = related;
  const event: Parameters<typeof record>[1] = {
    status,
    source: "gmail",
    detail: status,
    at,
  };
  if (!p) {
    if (carrier || !["ordered", "shipped"].includes(status)) {
      return "unmatched";
    }
    add(
      all,
      {
        dataset: "personal",
        merchant: brand,
        ...(expectedDate === undefined ? {} : { expectedDate }),
        carrier: initialCarrier(identity),
        ...(orderId === undefined ? {} : { orderId }),
        ...(trackingId === undefined ? {} : { trackingId }),
        event,
      },
      "gmail",
    );
    return null;
  }
  if (conflicts(p, identity, outbound)) {
    return "identity_conflict";
  }
  const reason = applyEstimate(all, p, at, expectedDate, identity.declaredCarrier);
  if (reason !== null || status === "eta") {
    return reason;
  }
  return checkRefund(body, p, event) ?? applyEvent(all, p, identity, event);
};
const deliveryProof =
  /^(?:delivery confirmation|(?:(?:your |the )?(?:order|parcel|package|shipment|item) )?has been delivered)[.!]?$/iu;
const deliveryBody = (body: string) =>
  body.split(/[\r\n]/u).every((raw) => {
    const line = raw.trim();
    return (
      line === "" ||
      deliveryProof.test(line) ||
      /^(?:order|tracking|parcel|consignment)(?:[ \t]+(?:id|number|no\.?))?[ \t]*[:#][ \t]*[a-z\d-]{4,48}$/iu.test(
        line,
      ) ||
      /^(?:carrier|courier|delivered by)[ \t]*:[ \t]*(?:an post|dpd(?: ireland)?|amazon(?: logistics)?)$/iu.test(
        line,
      )
    );
  });
const ingest = (all: Parcel[], m: Message, rules: Rules, at: string, state: State) => {
  const brand = sender(m.payload, rules);
  if (!brand) {
    return "unverified_sender";
  }
  const subject = m.payload.headers?.filter((h) => h.name.toLowerCase() === "subject") ?? [];
  if (subject.length !== 1 || !subject[0]) {
    return "missing_subject";
  }
  const title = subject[0].value;
  const hits = signals.filter(([, re]) => re.test(title));
  if (
    hits.length !== 1 ||
    !hits[0] ||
    /\b(?:not|failed|cancelled|canceled|unsuccessful|if|attempt|pending|will|never)\b|\?|^(?:re|fw|fwd):/iu.test(
      title,
    ) ||
    (hits[0][0] === "delivered" && !deliveryProof.test(title.trim()))
  ) {
    return "uncertain_status";
  }
  const [[status]] = hits;
  const inline = text(m.payload);
  if (inline === null) {
    return "oversized_body";
  }
  const body = `${title}\n${inline}`;
  const decision = checkCarrier(body, brand, state);
  if (decision === null || typeof decision === "string") {
    return decision;
  }
  if (status === "delivered" && !deliveryBody(inline)) {
    return "uncertain_status";
  }
  const identity = identify(body, brand, decision.label);
  return typeof identity === "string" ? identity : matchEvent(all, identity, status, at, body);
};
const base = "https://mail.example.invalid/gmail/v1/users/me/messages";
const listIds = async (query: string, get: Get) => {
  const pages = new Set<string>();

  const ids = new Set<string>();
  const visit: (next: string) => Promise<void> = async (next) => {
    if (pages.has(next) || pages.size >= 20) {
      throw new Error("Pagination incomplete");
    }
    pages.add(next);
    const params = new URLSearchParams({
      q: query,
      maxResults: "50",
      fields: "nextPageToken,messages(id),resultSizeEstimate",
    });
    if (next) {
      params.set("pageToken", next);
    }
    const page = await get(`${base}?${params}`);
    if (!Predicate.isObject(page)) {
      throw new TypeError("Invalid page");
    }
    const messages = !("messages" in page) && page.resultSizeEstimate === 0 ? [] : page.messages;
    if (!Array.isArray(messages)) {
      throw new TypeError("Invalid page");
    }
    for (const item of messages) {
      const id = Predicate.isObject(item) ? item.id : undefined;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) {
        throw new Error("Invalid message");
      }
      ids.add(id);
    }
    if (page.nextPageToken !== undefined && typeof page.nextPageToken !== "string") {
      throw new Error("Invalid cursor");
    }
    if (page.nextPageToken !== undefined && page.nextPageToken !== "") {
      await visit(page.nextPageToken);
    }
  };
  await visit("");
  return ids;
};
const isPart = (raw: unknown): raw is Part => {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) {
    return false;
  }
  const { headers, mimeType, filename, body, parts } = raw;
  return (
    (headers === undefined ||
      (Array.isArray(headers) &&
        headers.every(
          (h) => Predicate.isObject(h) && typeof h.name === "string" && typeof h.value === "string",
        ))) &&
    (mimeType === undefined || typeof mimeType === "string") &&
    (filename === undefined || typeof filename === "string") &&
    (body === undefined ||
      (Predicate.isObject(body) && (body.data === undefined || typeof body.data === "string"))) &&
    (parts === undefined || (Array.isArray(parts) && parts.every(isPart)))
  );
};
type Evidence = Data.TaggedEnum<{
  Unseen: { key: string };
  Applied: { when: number };
  Review: Flag;
}>;
export const evidence = (state: State, key: string) => {
  const flag = state.review[key];
  if (flag) {
    return { ...flag, _tag: "Review" } satisfies Evidence;
  }
  const when = state.seen[key];
  return (
    when === undefined ? { _tag: "Unseen", key } : { _tag: "Applied", when }
  ) satisfies Evidence;
};
type Unseen = Extract<Evidence, { _tag: "Unseen" }>;
const classify = (pending: Unseen, when: number, reason: string | null) => ({
  key: pending.key,
  outcome: (reason !== null && reason !== ""
    ? { _tag: "Review", when, reason }
    : { _tag: "Applied", when }) satisfies Evidence,
});
const collect = async (ids: Set<string>, state: State, get: Get, start: number, end: number) => {
  const pending: { item: Unseen; m: Message; ms: number }[] = [];
  const read = async (id: string) => {
    const key = await fingerprint(id);
    const item = evidence(state, key);
    if (item._tag !== "Unseen") {
      return;
    }
    const raw = await get(`${base}/${id}?format=full&fields=id,internalDate,payload`);
    if (
      !Predicate.isObject(raw) ||
      raw.id !== id ||
      typeof raw.internalDate !== "string" ||
      !/^\d+$/u.test(raw.internalDate) ||
      !isPart(raw.payload)
    ) {
      throw new Error("Incomplete message");
    }
    const m = { id, internalDate: raw.internalDate, payload: raw.payload };
    const ms = Number(m.internalDate);
    if (!Number.isSafeInteger(ms)) {
      throw new TypeError("Incomplete message");
    }
    if (ms < start * 1000 || ms >= end * 1000) {
      return;
    }
    pending.push({ item, m, ms });
  };
  const remaining = ids.values();
  const readRemaining: () => Promise<void> = async () => {
    const item = remaining.next();
    if (item.done !== true) {
      await read(item.value);
      await readRemaining();
    }
  };
  await readRemaining();
  return pending.toSorted((a, b) => {
    if (a.ms !== b.ms) {
      return a.ms - b.ms;
    }
    return Number(a.m.id > b.m.id) - Number(a.m.id < b.m.id);
  });
};
export const sync = async (rows: Parcel[], state: State, get: Get, rules: Rules, now: number) => {
  if (!rules.size) {
    throw new Error("Sender verification required");
  }
  const { start, end } = begin(state, now);
  const query = `after:${start - 1} before:${end} {${[...rules.keys()]
    .map((s) => `from:${s}`)
    .join(" ")}}`;
  const ids = await listIds(query, get);
  const pending = await collect(ids, state, get, start, end);
  let flagged = 0;
  let processed = 0;
  for (const { item, m, ms } of pending) {
    const copy = structuredClone(rows);
    let reason;
    try {
      reason = ingest(copy, m, rules, new Date(ms).toISOString(), state);
    } catch (error) {
      if (
        !(error instanceof DOMException && error.name === "InvalidCharacterError") &&
        !(
          error instanceof Error &&
          [
            "Ambiguous identity",
            "Identity already exists",
            "Merchant mismatch",
            "Check refund details",
          ].includes(error.message)
        )
      ) {
        throw error;
      }
      reason = "validation_conflict";
    }
    const { key, outcome } = classify(item, Math.floor(ms / 1000), reason);
    if (outcome._tag === "Review") {
      state.review[key] = { when: outcome.when, reason: outcome.reason };
      flagged += 1;
    } else {
      rows.splice(0, rows.length, ...copy);
    }
    state.seen[key] = outcome.when;
    processed += 1;
  }
  state.through = transitionWindow.Complete(checkpoint(state), end).through;
  delete state.end;
  state.seen = Object.fromEntries(
    Object.entries(state.seen).filter(([, timestamp]) => timestamp >= end - 6 * H),
  );
  return {
    processed,
    flagged,
    through: end,
    summary: `${processed} messages checked, ${flagged} for review`,
  };
};
