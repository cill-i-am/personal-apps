import { Schema } from "effect";

export const PreheatingValue = Schema.Union([
  Schema.Finite,
  Schema.String.check(Schema.isMaxLength(64)),
]);

export const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

export const ScheduleDays = Schema.String.check(
  Schema.isPattern(/^[1-7](?:,[1-7])*$/u),
  Schema.makeFilter((days) => new Set(days.split(",")).size === days.split(",").length),
);
export const ScheduleWindowSchema = Schema.Struct({
  endTime: Schema.String.check(Schema.isPattern(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/u)),
  providerDays: ScheduleDays,
  startTime: Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/u)),
}).check(Schema.makeFilter((window) => window.startTime < window.endTime));
export type ScheduleWindow = typeof ScheduleWindowSchema.Type;
export { ScheduleWindowSchema as ScheduleWindow };

/** Reject overlaps across all groups, including disabled groups; a later enable cannot introduce a collision. */
export const nonOverlappingWindows: (windows: readonly ScheduleWindow[]) => boolean = (windows) =>
  windows.every((window, index) =>
    windows
      .slice(index + 1)
      .every(
        (other) =>
          !window.providerDays
            .split(",")
            .some((day) => other.providerDays.split(",").includes(day)) ||
          window.endTime <= other.startTime ||
          other.endTime <= window.startTime,
      ),
  );
