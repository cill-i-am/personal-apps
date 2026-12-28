import { Command, Component, UiSchema } from "@effect/ui";
import { BrowserHost, Html } from "@effect/ui/html";
import { Effect, Schema as S } from "effect";
import { start, request, direct, demo } from "./bridge.ts";

const s = S.String;
const n = S.Number;
const maybe = S.NullOr(s);
const Row = S.Struct({
  id: s,
  merchant: s,
  status: s,
  direction: s,
  carrier: s,
  expected: maybe,
  delivered: maybe,
  deadline: maybe,
  refund: maybe,
  amount: S.NullOr(n),
  currency: maybe,
  closed: S.Boolean,
  events: S.Array(S.Struct({ status: s, at: s })),
});
const Board = S.Struct({
  canReview: S.Boolean,
  parcels: S.Array(Row),
  review: S.Array(S.Struct({ key: s, reason: s, when: n })),
  candidates: S.Array(S.Struct({ name: s, source: s, verified: S.optional(S.Boolean) })),
  through: S.NullOr(n),
  retry: S.Boolean,
});
const decode = S.decodeUnknownSync(Board);
const Msg = UiSchema.TaggedEnum({
  Toggle: { id: s },
  Filter: { tab: s },
  Run: { name: s, key: s },
  Pushed: { data: Board },
  Loaded: { data: Board, key: s },
  Failed: { key: s },
});
class Load extends Command.Service<Load>()("parcels/Load", {
  args: { name: s, key: s },
  success: Msg,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ name, key }) =>
      Effect.tryPromise(async () => await request(name, key).then(decode)).pipe(
        Effect.match({
          onSuccess: (data) => Msg.Loaded({ data, key }),
          onFailure: () => Msg.Failed({ key }),
        }),
      ),
    ),
  );
}
const def = Html.component({
  name: "Parcels",
  props: S.Struct({ data: Board }),
  model: S.Struct({
    data: Board,
    tab: s,
    selected: s,
    error: S.Boolean,
    pending: S.Boolean,
  }),
  message: Msg,
});
const dateOptions = {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
} as const;
const dayMonth = new Intl.DateTimeFormat("en-IE", dateOptions);
const date = (value: string | number) => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? parsed.toLocaleDateString("en-IE", dateOptions)
    : dayMonth.format(parsed);
};
const label = (value: string) => value.replaceAll("_", " ");
const dateLabel = (p: typeof Row.Type) => {
  if (p.delivered !== null && p.delivered !== "") {
    return `Delivered ${date(p.delivered)}`;
  }
  if (p.deadline !== null && p.deadline !== "") {
    return `Return by ${date(p.deadline)}`;
  }
  return p.expected !== null && p.expected !== ""
    ? `Expected ${date(p.expected)}`
    : "No confirmed date";
};
const syncLabel = (d: typeof Board.Type) => {
  if (d.retry) {
    return "Sync interrupted · retry pending";
  }
  return d.through !== null && d.through !== 0
    ? `Simulated inbox · ${new Date(d.through * 1000).toLocaleString("en-IE")}`
    : "Sample data · Inbox disconnected";
};
const tracker = def
  .make({
    init: ($) => ({
      data: $.props.data,
      tab: "Open",
      selected: "",
      error: false,
      pending: false,
    }),
    update: {
      Toggle: ($, { id }) => $.evolve({ selected: $.model.selected === id ? "" : id }),
      Filter: ($, { tab }) => $.evolve({ tab }),
      Run: ($, { name, key }) =>
        $.evolve({ error: false, pending: true }).run(Load.make({ name, key })),
      Pushed: ($, { data }) => $.evolve({ data, error: false, pending: false }),
      Loaded: ($, { data, key }) => {
        if ($.model.pending) {
          return $.evolve({ data, pending: false });
        }
        if (!key) {
          return $.model;
        }
        const current = $.model.data;
        return $.evolve({
          data: { ...current, review: current.review.filter((r) => r.key !== key) },
        });
      },
      Failed: ($, { key }) =>
        $.model.pending || key ? $.evolve({ error: true, pending: false }) : $.model,
    },
    view: def.view((h, m) => {
      const d = m.data;
      const busy = h.isRunning(Load);
      const rows = d.parcels.filter((p) => {
        if (m.tab === "Returns") {
          return p.direction === "outbound_return";
        }
        return m.tab !== "Open" || !p.closed;
      });
      const renderReview = () =>
        h.section(
          h.h2("Needs a decision"),
          d.review.length
            ? d.review.map((v) =>
                h.article(
                  h.div.class("line").children(
                    h.strong(label(v.reason)),
                    d.canReview
                      ? h.button
                          .disabled(busy)
                          .on("click", Msg.Run({ name: "review_parcel", key: v.key }))
                          .children("Acknowledge")
                      : null,
                  ),
                  h.p(`Received ${date(v.when * 1000)} · No change applied`),
                ),
              )
            : h.p("Nothing pending"),
          h.h2("Carrier candidates"),
          d.candidates.map((c) =>
            h.article(
              h.strong(c.name),
              h.p(
                `Reported by ${c.source}${
                  c.verified === true
                    ? " · Fixture test passed · Inactive"
                    : " · Awaiting verification"
                }`,
              ),
            ),
          ),
        );
      const renderRows = () =>
        rows.length
          ? rows.map((p) =>
              h.article(
                h.button
                  .class("row")
                  .on("click", Msg.Toggle({ id: p.id }))
                  .children(
                    h.span(
                      h.strong(p.merchant),
                      h.small(
                        `${
                          {
                            dpd_ie: "DPD Ireland",
                            an_post: "An Post",
                            generic: "Carrier pending",
                            amazon: "Amazon",
                          }[p.carrier] ?? p.carrier
                        } · ${p.direction === "outbound_return" ? "Return" : "Inbound"}`,
                      ),
                    ),
                    h.span
                      .class("pill", p.status === "delayed" && "late")
                      .children(label(p.status)),
                    h.b(m.selected === p.id ? "−" : "+"),
                  ),
                h.p(dateLabel(p)),
                p.refund !== null && p.refund !== ""
                  ? h.p
                      .class("money")
                      .children(
                        `Refund ${p.refund} · ${
                          p.amount === null
                            ? "Amount unconfirmed"
                            : `${p.currency ?? ""} ${p.amount.toFixed(2)}`
                        }`,
                      )
                  : null,
                m.selected === p.id
                  ? h.ol(p.events.map((e) => h.li(`${date(e.at)} · ${label(e.status)}`)))
                  : null,
              ),
            )
          : h.p("No parcels in this view");
      return h.main(
        h.header(
          h.div(h.small("SYNTHETIC PREVIEW"), h.h1(demo ? "Mail demo" : "Parcels")),
          h.button
            .disabled(busy)
            .on("click", Msg.Run({ name: "list_parcels", key: "" }))
            .children(busy ? "Checking…" : "Refresh"),
        ),
        h.p.class("muted").children(syncLabel(d)),
        demo
          ? h.p
              .class("note")
              .children(
                "Every three hours, sample messages are matched to orders. Open Review to see exceptions and carrier checks.",
              )
          : null,
        m.error
          ? h.p
              .class("alert")
              .children("Could not complete this action. Your last view is still here.")
          : null,
        h.nav(
          ["Open", "Returns", "All", "Review"].map((tab) =>
            h.button
              .class(tab === m.tab ? "active" : "plain")
              .on("click", Msg.Filter({ tab }))
              .children(tab + (tab === "Review" ? ` · ${d.review.length}` : "")),
          ),
        ),
        m.tab === "Review" ? renderReview() : renderRows(),
      );
    }),
  })
  .pipe(Component.provide(Load.layer));
const root = document.querySelector("#app");
if (!root) {
  throw new Error("Missing app container");
}
const reload = "Could not load parcels. Reload to retry.";
let deliver: ((data: typeof Board.Type) => void) | undefined;
start((value) => {
  let data: typeof Board.Type;
  try {
    data = decode(value);
  } catch {
    if (!deliver) {
      root.textContent = direct ? reload : "Parcel data unavailable. Use list_parcels in chat.";
    }
    return;
  }
  if (deliver) {
    deliver(data);
    return;
  }
  root.textContent = "";
  let latest = data;
  deliver = (next) => {
    latest = next;
  };
  Effect.gen(function* mountTracker() {
    const mounted = yield* BrowserHost.mountEffect(tracker, { data }, root);
    deliver = (next) => {
      mounted.send(Msg.Pushed({ data: next }));
    };
    if (latest !== data) {
      deliver(latest);
    }
    yield* Effect.never;
  }).pipe(Effect.scoped, Effect.runFork);
}).catch(() => {
  root.textContent = direct ? reload : "Open this view in an MCP Apps client or use list_parcels.";
});
