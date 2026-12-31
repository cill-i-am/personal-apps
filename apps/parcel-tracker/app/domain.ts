import type { TaggedEnum } from "effect/Data";
import { adapter, detect, manualUrl } from "./adapters.ts";
import type { Scan } from "./adapters.ts";

export const states = [
  "return_pending",
  "ordered",
  "shipped",
  "out_for_delivery",
  "delivered",
  "delayed",
  "exception",
  "returned",
  "refund_landed",
];
type EventInput = Scan & {
  source?: string;
  corrects?: string;
  amount?: number;
};
type Entry = EventInput & { id: string; source: string };
export interface Fields {
  merchant?: string;
  orderId?: string;
  description?: string;
  carrier?: string;
  trackingId?: string;
  manualUrl?: string;
  expectedDate?: string;
  deadline?: string;
  postagePaid?: number;
  expectedRefund?: number;
  currency?: string;
}
export type New = Fields & {
  merchant: string;
  direction?: string;
  originalId?: string;
  dataset?: string;
  event: EventInput;
};
export interface Parcel {
  dataset?: string;
  id: string;
  merchant: string;
  orderId: string | null;
  description: string;
  direction: string;
  originalId: string | null;
  carrier: string;
  trackingId: string | null;
  manualUrl: string | null;
  expectedDate: string | null;
  deadline: string | null;
  postagePaid: number | null;
  expectedRefund: number | null;
  currency: string | null;
  events: Entry[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  reason: string | null;
  auto: boolean;
}
const now = () => new Date().toISOString();
const clean = (value: string) => {
  const v = value.trim();
  if (!v || v.length > 500 || /[^ -\u{10FFFF}]/u.test(v)) {
    throw new Error("Invalid text");
  }
  return v;
};
const day = (d: string) => {
  if (!/^\d{4}-\d\d-\d\d$/u.test(d) || new Date(d).toISOString().slice(0, 10) !== d) {
    throw new Error("Invalid date");
  }
  return d;
};
const money = (n: number) => {
  if (n < 0 || !Number.isSafeInteger(Math.round(n * 100)) || Number(n.toFixed(2)) !== n) {
    throw new Error("Invalid amount");
  }
  return n;
};
export const activeEvents = (p: Parcel) => {
  const removed = new Set(p.events.map((e) => e.corrects));
  return p.events.filter((e) => !removed.has(e.id));
};
const milestones = (p: Parcel) => {
  const active = activeEvents(p).toSorted(
    (a, b) => a.at.localeCompare(b.at) || states.indexOf(a.status) - states.indexOf(b.status),
  );
  const newestFirst = active.toReversed();
  const landed = newestFirst.find((e) => e.status === "refund_landed");
  const delivered = newestFirst.find((e) => e.status === "delivered");
  const latest = newestFirst.find((e) => e.status === "returned") ?? delivered ?? newestFirst[0];
  if (!latest) {
    throw new Error("Missing active event");
  }
  return { landed, delivered, latest };
};
const trackingUrl = (p: Parcel) =>
  p.manualUrl ??
  (p.trackingId !== null && p.trackingId !== ""
    ? (adapter(p.carrier).url?.(p.trackingId) ?? null)
    : null);
const originalOrderId = (p: Parcel) =>
  p.direction === "outbound_return" && !(p.originalId ?? "") ? p.orderId : null;
type Refund = TaggedEnum<{
  Awaiting: { status: "expected" | "unspecified"; amount: null; landedAt: null };
  Landed: { status: "landed"; amount: number | null; landedAt: string };
}>;
const refundState = (p: Parcel, landed: Entry | undefined) =>
  (landed
    ? { _tag: "Landed", status: "landed", amount: landed.amount ?? null, landedAt: landed.at }
    : {
        _tag: "Awaiting",
        status: p.expectedRefund === null ? "unspecified" : "expected",
        amount: null,
        landedAt: null,
      }) satisfies Refund;
export const view = (p: Parcel) => {
  const { landed, delivered, latest } = milestones(p);
  const refund = refundState(p, landed);
  const overdue =
    p.expectedDate !== null &&
    p.expectedDate !== "" &&
    p.expectedDate < now().slice(0, 10) &&
    !delivered &&
    !landed &&
    latest.status !== "returned";
  const progress = overdue && latest.status !== "exception" ? "delayed" : latest.status;
  const status = landed ? "refund_landed" : progress;
  return {
    ...p,
    dataset: p.dataset ?? "synthetic",
    originalOrderId: originalOrderId(p),
    status,
    overdue,
    deliveredAt: delivered?.at ?? null,
    trackingUrl: trackingUrl(p),
    refund:
      p.direction === "inbound"
        ? null
        : {
            expected: p.expectedRefund,
            currency: p.currency,
            status: refund.status,
            amount: refund.amount,
            landedAt: refund.landedAt,
          },
  };
};
const validateEvent = (p: Parcel, input: EventInput, source: string) => {
  if (
    (input.status === "return_pending" && p.direction !== "outbound_return") ||
    !(
      p.dataset === "personal"
        ? ["manual", "forward", "email_manual", "gmail"]
        : ["manual", "forward", "gmail_fixture", "carrier_fixture"]
    ).includes(source) ||
    !states.includes(input.status)
  ) {
    throw new Error("Invalid event");
  }
  day(input.at.slice(0, 10));
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/u.test(input.at)) {
    throw new Error("Use UTC timestamp");
  }
};
type Closure = "Open" | "Explicit" | "Automatic";
type ClosureEvent = TaggedEnum<{
  Close: { reason: string; auto: boolean };
  Scan: { status: string; observed: string; direction: string };
  Recorded: { status: string };
}>;
const closure: (p: Parcel) => Closure = (p) => {
  if (!(p.closedAt ?? "")) {
    return "Open";
  }
  return p.auto ? "Automatic" : "Explicit";
};
const transitionClosure: (state: Closure, event: ClosureEvent) => Closure = (state, event) => {
  if (state === "Automatic" && event._tag === "Recorded" && event.status !== "delivered") {
    return "Open";
  }
  if (state !== "Open") {
    return state;
  }
  if (event._tag === "Close") {
    return event.auto ? "Automatic" : "Explicit";
  }
  if (
    event._tag === "Scan" &&
    event.observed === "delivered" &&
    event.status === "delivered" &&
    event.direction === "inbound"
  ) {
    return "Automatic";
  }
  return state;
};
const applyClosure = (p: Parcel, event: ClosureEvent) => {
  const state = event._tag === "Recorded" && p.auto ? "Automatic" : closure(p);
  const next = transitionClosure(state, event);
  if (state === next) {
    return p;
  }
  if (next === "Open") {
    p.reason = null;
    p.closedAt = null;
  } else {
    p.reason = event._tag === "Close" ? clean(event.reason) : "Confirmed delivery";
    p.updatedAt = now();
    p.closedAt = p.updatedAt;
  }
  p.auto = next === "Automatic";
  return p;
};
type EventDecision = "Replay" | "Append" | { reason: string };
const decideEvent: (p: Parcel, event: EventInput) => EventDecision = (p, event) => {
  if (
    p.events.some(
      (e) =>
        e.status === event.status &&
        e.at === event.at &&
        e.detail === event.detail &&
        e.source === event.source &&
        e.corrects === event.corrects &&
        e.amount === event.amount,
    )
  ) {
    return "Replay";
  }
  if (closure(p) !== "Open" && !(event.corrects ?? "")) {
    return { reason: "Closed parcel" };
  }
  const active =
    event.corrects !== undefined || event.status === "refund_landed" ? activeEvents(p) : [];
  if (event.corrects !== undefined && !active.some((e) => e.id === event.corrects)) {
    return { reason: "Correction needs an active event" };
  }
  if (event.status === "refund_landed") {
    const remaining = active.find((e) => e.status === "refund_landed" && e.id !== event.corrects);
    if (
      p.direction !== "outbound_return" ||
      p.currency === null ||
      p.currency === "" ||
      event.amount === undefined ||
      refundState(p, remaining)._tag !== "Awaiting"
    ) {
      return { reason: "Check refund details" };
    }
    money(event.amount);
  } else if (event.amount !== undefined) {
    return { reason: "Amount only for refunds" };
  }
  return "Append";
};
export const record = (p: Parcel, input: EventInput, source = input.source ?? "manual") => {
  validateEvent(p, input, source);
  const event = {
    status: input.status,
    at: new Date(input.at).toISOString(),
    detail: source === "email_manual" ? input.status : clean(input.detail),
    source,
    ...(input.corrects === undefined ? {} : { corrects: input.corrects }),
    ...(input.amount === undefined ? {} : { amount: input.amount }),
  };
  const decision = decideEvent(p, event);
  if (decision === "Replay") {
    return false;
  }
  if (decision !== "Append") {
    throw new Error(decision.reason);
  }
  p.events.push({ id: crypto.randomUUID(), ...event });
  p.updatedAt = now();
  if (p.auto) {
    applyClosure(p, { _tag: "Recorded", status: view(p).status });
  }
  return true;
};
const returnFields = (p: Parcel, f: Fields) => {
  if (f.deadline !== undefined) {
    p.deadline = day(f.deadline);
  }
  if (f.postagePaid !== undefined) {
    p.postagePaid = money(f.postagePaid);
  }
  if (f.expectedRefund !== undefined) {
    p.expectedRefund = money(f.expectedRefund);
  }
  if (f.currency !== undefined) {
    p.currency = f.currency.toUpperCase();
  }
  if (p.currency !== null && !/^[A-Z]{3}$/u.test(p.currency)) {
    throw new Error("Invalid currency");
  }
  if (
    (p.postagePaid !== null || p.expectedRefund !== null) &&
    !(p.currency !== null && p.currency !== "")
  ) {
    throw new Error("Currency required");
  }
  if (
    p.direction === "inbound" &&
    ((p.deadline !== null && p.deadline !== "") || (p.currency !== null && p.currency !== ""))
  ) {
    throw new Error("Return fields only");
  }
};
const fields = (p: Parcel, f: Fields) => {
  if (p.dataset === "personal" && (f.description !== undefined || f.manualUrl !== undefined)) {
    throw new Error("Normalized fields only");
  }
  if (f.merchant !== undefined) {
    p.merchant = clean(f.merchant);
  }
  if (f.description !== undefined) {
    p.description = clean(f.description);
  }
  if (f.orderId !== undefined) {
    p.orderId = clean(f.orderId);
  }
  if (f.trackingId !== undefined) {
    p.trackingId = clean(f.trackingId).toUpperCase();
  }
  if (f.carrier !== undefined) {
    p.carrier = f.carrier;
  } else if (
    f.trackingId !== undefined &&
    p.dataset !== "personal" &&
    p.carrier === "generic" &&
    p.trackingId !== null &&
    p.trackingId !== ""
  ) {
    p.carrier = detect(p.trackingId);
  }
  adapter(p.carrier);
  if (f.manualUrl !== undefined) {
    p.manualUrl = manualUrl(f.manualUrl);
  }
  if (p.carrier !== "generic") {
    p.manualUrl = null;
  }
  if (f.expectedDate !== undefined) {
    p.expectedDate = day(f.expectedDate);
  }
  returnFields(p, f);
};
const sameMerchant = (a: Parcel, b: Parcel) =>
  a.merchant.toLowerCase() === b.merchant.toLowerCase();
const match = (all: Parcel[], p: Parcel, omittedCarrier = false) => {
  const others = all.filter((o) => o.id !== p.id);
  const tracked = others.find(
    (o) =>
      p.trackingId !== null &&
      p.trackingId !== "" &&
      o.trackingId === p.trackingId &&
      o.carrier === p.carrier,
  );
  const order = others.filter(
    (o) =>
      p.orderId !== null &&
      p.orderId !== "" &&
      p.orderId === o.orderId &&
      sameMerchant(p, o) &&
      o.direction === p.direction &&
      p.originalId === o.originalId &&
      (!(p.trackingId !== null && p.trackingId !== "") ||
        !(o.trackingId ?? "") ||
        (p.trackingId === o.trackingId && (omittedCarrier || p.carrier === o.carrier))),
  );
  if (
    order.length > 1 ||
    (tracked &&
      (!sameMerchant(p, tracked) ||
        tracked.direction !== p.direction ||
        tracked.originalId !== p.originalId ||
        (p.orderId !== null &&
          p.orderId !== "" &&
          (tracked.orderId ?? "") &&
          tracked.orderId !== p.orderId) ||
        (order.length && order[0] !== tracked)))
  ) {
    throw new Error("Ambiguous identity");
  }
  return tracked ?? order[0];
};
export const find = (all: Parcel[], id: string) => {
  const p = all.find((row) => row.id === id);
  if (!p) {
    throw new Error("Unknown parcel");
  }
  return p;
};
export const update = (all: Parcel[], p: Parcel, f: Fields) => {
  const draft = { ...p };
  fields(draft, f);
  if (draft.currency !== p.currency && (view(p).refund?.landedAt ?? "")) {
    throw new Error("Refund already recorded");
  }
  if (match(all, draft)) {
    throw new Error("Identity already exists");
  }
  if (
    all.some((o) => o.originalId === p.id && !sameMerchant(o, draft)) ||
    (p.originalId !== null && p.originalId !== "" && !sameMerchant(find(all, p.originalId), draft))
  ) {
    throw new Error("Merchant mismatch");
  }
  return Object.assign(p, draft, { updatedAt: now() });
};
const validateLink = (all: Parcel[], p: Parcel) => {
  if (
    p.dataset === "personal" &&
    !(p.orderId !== null && p.orderId !== "") &&
    !(p.trackingId !== null && p.trackingId !== "")
  ) {
    throw new Error("Order or tracking ID required");
  }
  if (p.direction === "outbound_return" && p.dataset === "personal" && p.originalId === null) {
    if (!(p.orderId !== null && p.orderId !== "")) {
      throw new Error("Supply original order ID");
    }
  } else if (p.direction === "outbound_return") {
    const original = find(all, p.originalId ?? "");
    if (original.direction !== "inbound" || !sameMerchant(original, p)) {
      throw new Error("Invalid original");
    }
  } else if (p.direction !== "inbound" || p.originalId !== null) {
    throw new Error("Invalid direction or link");
  }
};
const validateMerge = (p: Parcel, existing: Parcel, f: New) => {
  if (p.dataset === "personal") {
    for (const key of [
      "expectedDate",
      "expectedRefund",
      "currency",
      "deadline",
      "postagePaid",
    ] as const) {
      if (p[key] !== null && p[key] !== existing[key]) {
        throw new Error("Review metadata and use update_parcel");
      }
    }
    if (
      f.carrier !== undefined &&
      existing.carrier !== p.carrier &&
      ((existing.trackingId !== null && existing.trackingId !== "") ||
        existing.carrier !== "generic")
    ) {
      throw new Error("Review carrier conflict");
    }
  }
};
type Merge = TaggedEnum<{
  EnrichTracking: { trackingId: string; carrier: string | undefined };
  EnrichOrder: { orderId: string };
}>;
const planMerge: (p: Parcel, existing: Parcel, input: New) => Merge | "AppendEvent" = (
  p,
  existing,
  input,
) => {
  validateMerge(p, existing, input);
  if (!(existing.trackingId ?? "") && p.trackingId !== null && p.trackingId !== "") {
    return {
      _tag: "EnrichTracking",
      trackingId: p.trackingId,
      carrier: p.dataset === "personal" ? input.carrier : p.carrier,
    };
  }
  if (!(existing.orderId ?? "") && p.orderId !== null && p.orderId !== "") {
    return { _tag: "EnrichOrder", orderId: p.orderId };
  }
  return "AppendEvent";
};
export const add = (all: Parcel[], f: New, source?: string) => {
  const p: Parcel = {
    dataset: f.dataset ?? "synthetic",
    id: crypto.randomUUID(),
    merchant: clean(f.merchant),
    description: "",
    direction: f.direction ?? "inbound",
    originalId: f.originalId ?? null,
    carrier: "generic",
    trackingId: null,
    orderId: null,
    manualUrl: null,
    expectedDate: null,
    deadline: null,
    postagePaid: null,
    currency: null,
    expectedRefund: null,
    events: [],
    createdAt: now(),
    updatedAt: now(),
    closedAt: null,
    reason: null,
    auto: false,
  };
  fields(p, f);
  validateLink(all, p);
  const existing = match(all, p, p.dataset === "personal" && f.carrier === undefined);
  if (existing) {
    const plan = planMerge(p, existing, f);
    const draft = { ...existing, events: [...existing.events] };
    if (plan !== "AppendEvent") {
      if (plan._tag === "EnrichTracking") {
        const { carrier, trackingId } = plan;
        update(all, draft, { trackingId, ...(carrier === undefined ? {} : { carrier }) });
      } else {
        update(all, draft, { orderId: plan.orderId });
      }
    }
    record(draft, f.event, source);
    return Object.assign(existing, draft);
  }
  record(p, f.event, source);
  all.push(p);
  return p;
};
export const close = (p: Parcel, reason: string, auto = false) =>
  applyClosure(p, { _tag: "Close", reason, auto });
const unavailable = (p: Parcel) => {
  if (closure(p) !== "Open") {
    return "Already closed";
  }
  return (p.trackingId ?? "") ? "No valid synthetic carrier scan" : "No tracking ID";
};
export const refresh = async (p: Parcel) => {
  if (p.dataset === "personal") {
    throw new Error("Fixture refresh disabled for personal parcels");
  }
  let draft: Parcel;
  let scan: Scan;
  let changed: boolean;
  let status: string;
  try {
    if (!(p.trackingId !== null && p.trackingId !== "") || closure(p) !== "Open") {
      throw new Error("Unusable carrier scan");
    }
    const a = adapter(p.carrier);
    scan = a.normalize(await a.fetchStatus(p.trackingId));
    if (scan.status === "refund_landed") {
      throw new Error("Unusable carrier scan");
    }
    draft = { ...p, events: [...p.events] };
    changed = record(draft, scan, "carrier_fixture");
    ({ status } = view(draft));
  } catch {
    return {
      id: p.id,
      ok: false,
      status: view({ ...p, trackingId: null }).status,
      summary: unavailable(p),
    };
  }
  applyClosure(draft, { _tag: "Scan", observed: scan.status, status, direction: p.direction });
  Object.assign(p, draft);
  return {
    id: p.id,
    ok: true,
    changed,
    status,
    summary: changed ? "Scan added" : "No change",
  };
};
