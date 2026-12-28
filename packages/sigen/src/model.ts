import { Data, Schema } from "effect";

export const StationIdSchema = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,15}$/u)).pipe(
  Schema.brand("SigenStationId"),
);
export type StationId = typeof StationIdSchema.Type;
export { StationIdSchema as StationId };
export const SerialNumberSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/u),
).pipe(Schema.brand("SigenSerialNumber"));
export type SerialNumber = typeof SerialNumberSchema.Type;
export { SerialNumberSchema as SerialNumber };
export const Percent = Schema.Finite.check(Schema.isBetween({ maximum: 100, minimum: 0 }));
export const Timestamp = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
export const EmptyInput = Schema.Struct({});
export const StationInput = Schema.Struct({ stationId: StationIdSchema });

export const FailureReason = Schema.Literals([
  "AuthenticationRequired",
  "PermissionDenied",
  "RateLimited",
  "UnsupportedCapability",
  "UpstreamUnavailable",
  "SchemaMismatch",
  "InvalidInput",
  "StorageUnavailable",
  "ApprovalRequired",
  "Conflict",
  "CommandOutcomeUnknown",
]);
export class SigenFailure extends Data.TaggedError("SigenFailure")<{
  readonly reason: typeof FailureReason.Type;
  readonly upstreamHttpStatus?: number | undefined;
  readonly requestNotSent?: true;
}> {}
export const failure = (reason: SigenFailure["reason"], upstreamHttpStatus?: number) =>
  new SigenFailure({ reason, upstreamHttpStatus });

const Capability = Schema.Literals(["available", "unavailable", "unknown"]);
export const StationSchema = Schema.Struct({
  batteryCapacityKwh: Schema.NullOr(Schema.Finite),
  capabilities: Schema.Struct({
    acCharger: Capability,
    dcCharger: Capability,
    gateway: Capability,
    solar: Capability,
  }),
  fetchedAt: Timestamp,
  name: Schema.String,
  onGrid: Schema.Boolean,
  providerStatus: Schema.Number,
  solarCapacityKw: Schema.NullOr(Schema.Finite),
  stationId: StationIdSchema,
  timezone: Schema.String,
});
export type Station = typeof StationSchema.Type;
export { StationSchema as Station };

export const EnergyFlowSchema = Schema.Struct({
  batteryPowerConvention: Schema.Literal("positive_charge_negative_discharge"),
  batteryPowerW: Schema.NullOr(Schema.Finite),
  batterySocPercent: Schema.NullOr(Percent),
  fetchedAt: Timestamp,
  freshness: Schema.Literals(["provider_timestamp", "unknown"]),
  gridPowerConvention: Schema.Literal("provider_sign_unverified"),
  gridPowerW: Schema.NullOr(Schema.Finite),
  loadPowerW: Schema.NullOr(Schema.Finite),
  onGrid: Schema.Boolean,
  providerStatus: Schema.Number,
  providerTimestamp: Schema.NullOr(Timestamp),
  solarPowerW: Schema.NullOr(Schema.Finite),
  stationId: StationIdSchema,
});
export type EnergyFlow = typeof EnergyFlowSchema.Type;
export { EnergyFlowSchema as EnergyFlow };

export const OperatingMode = Schema.Struct({
  fetchedAt: Timestamp,
  profileId: Schema.Number,
  providerMode: Schema.Number,
  stationId: StationIdSchema,
});
export const TokenBundleSchema = Schema.Struct({
  accessToken: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(16_384),
    Schema.isPattern(/^[^\r\n]+$/u),
  ),
  expiresAt: Timestamp,
  refreshToken: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
});
export type TokenBundle = typeof TokenBundleSchema.Type;
export { TokenBundleSchema as TokenBundle };
export const EnrollmentSchema = Schema.Struct({
  password: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  stationId: StationIdSchema,
  username: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(254)),
});
export type Enrollment = typeof EnrollmentSchema.Type;
export { EnrollmentSchema as Enrollment };

export const ControlOperationSchema = Schema.Literals([
  "set_energy_profile_parameters",
  "set_active_energy_profile_parameters",
  "set_active_energy_profile_limits",
  "activate_time_of_use_mode",
  "set_energy_profile_priorities",
  "set_energy_profile_schedules",
  "create_energy_profile",
  "update_energy_profile",
  "delete_energy_profile",
  "replace_automation_schedule",
  "set_preheating_schedule",
  "set_energy_saving_settings",
  "set_smart_load_switch",
  "set_smart_load_mode",
  "set_smart_load_off_grid_control",
  "set_smart_load_schedule",
  "set_battery_discharge_priority",
  "set_solar_priority",
  "start_manual_override",
  "stop_manual_override",
  "set_battery_soc_thresholds",
  "set_peak_shaving_schedule",
  "set_backup_reserve",
  "set_battery_power_limits",
  "set_solar_power_limit",
  "set_battery_export",
  "set_grid_export_limit",
  "set_grid_import_limit",
  "set_grid_connection_current",
  "set_operating_mode",
]);
export type ControlOperation = typeof ControlOperationSchema.Type;
export { ControlOperationSchema as ControlOperation };
export const EnabledOperations = Schema.Array(ControlOperationSchema).check(
  Schema.isMaxLength(ControlOperationSchema.literals.length),
  Schema.makeFilter((operations) => new Set(operations).size === operations.length),
);
export const ActiveProfileLimitScopeSchema = Schema.Literals([
  "battery_power",
  "battery_soc",
  "grid_export",
  "grid_import",
  "solar_power",
]);
export type ActiveProfileLimitScope = typeof ActiveProfileLimitScopeSchema.Type;
export { ActiveProfileLimitScopeSchema as ActiveProfileLimitScope };
export const EnabledActiveProfileLimits = Schema.Array(ActiveProfileLimitScopeSchema).check(
  Schema.isMaxLength(ActiveProfileLimitScopeSchema.literals.length),
  Schema.makeFilter((scopes) => new Set(scopes).size === scopes.length),
);

export const ConnectionStatus = Schema.Struct({
  accessTokenExpiresAt: Schema.NullOr(Timestamp),
  controls: Schema.Literals(["disabled_pending_acceptance", "enabled"]),
  enabledActiveProfileLimits: Schema.optionalKey(EnabledActiveProfileLimits),
  enabledOperations: EnabledOperations,
  state: Schema.Literals(["disconnected", "connected", "reauthentication_required"]),
  stationId: Schema.NullOr(StationIdSchema),
  successfulRenewals: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
