import {
  ConnectionStatus,
  EmptyInput,
  EnergyFlow,
  OperatingMode,
  Station,
  StationInput,
  failure,
} from "@personal/sigen";
import type { SigenFailure, StationId } from "@personal/sigen";
import { AlarmInput, Alarms } from "@personal/sigen/alarms";
import {
  BackupEvents,
  BackupEventsInput,
  BackupHistory,
  BackupHistoryInput,
} from "@personal/sigen/backup";
import {
  ChargerInput,
  ChargerStatus,
  Chargers,
  AcChargerCurrent,
  AcChargerSettings,
  ChargerSchedules,
  DcChargerSettings,
} from "@personal/sigen/charging";
import {
  ApprovalGrants,
  ApproveCommandInput,
  Command,
  CommandInput,
  PrepareCommandInput,
  RevokeApprovalInput,
} from "@personal/sigen/controls";
import {
  AioDevices,
  AioPowerStatus,
  DeviceInput,
  DeviceInfo,
  DeviceValues,
  Gateway,
  GridDevices,
  StationStatus,
  Topology,
} from "@personal/sigen/equipment";
import {
  StationConsumption,
  IncomeInput,
  StationIncome,
  EnergyHistory,
  Forecast,
  HistoryInput,
  ForecastInput,
} from "@personal/sigen/history";
import {
  SmartLoadHistoryInput,
  SmartLoadControlSettings,
  SmartLoadConsumption,
} from "@personal/sigen/load-settings";
import {
  LoadCapabilities,
  SmartLoadInput,
  SmartLoadState,
  SmartLoads,
  SystemCards,
} from "@personal/sigen/loads";
import { PreheatingSettings } from "@personal/sigen/preheating";
import {
  BatteryDischargePriority,
  EnergyCapabilities,
  EnergyProfile,
  EnergyProfileInput,
  ProfileTemplates,
  SolarPriority,
} from "@personal/sigen/profile";
import {
  EnergySavingSettings,
  AutomationSettings,
  BatterySettings,
  GridSettings,
  SolarSettings,
  OperatingModes,
  PeakShavingSchedule,
  ManualOverride,
} from "@personal/sigen/settings";
import { StationCapabilities, Stations } from "@personal/sigen/stations";
import { Tariffs, PredictionPlan } from "@personal/sigen/tariffs";
import { ThirdPartyDevices } from "@personal/sigen/third-party";
import { TimeOfUseSettings } from "@personal/sigen/time-of-use";
import { Context, Effect, Schema, flow } from "effect";

type StationRead<A> = (stationId: StationId) => Effect.Effect<A, SigenFailure>;

export class SigenCapabilities extends Context.Service<
  SigenCapabilities,
  {
    readonly smartLoadControlSettings: (
      input: typeof SmartLoadInput.Type,
    ) => Effect.Effect<typeof SmartLoadControlSettings.Type, SigenFailure>;
    readonly smartLoadConsumption: (
      input: typeof SmartLoadHistoryInput.Type,
    ) => Effect.Effect<typeof SmartLoadConsumption.Type, SigenFailure>;
    readonly stationConsumption: (
      input: typeof HistoryInput.Type,
    ) => Effect.Effect<typeof StationConsumption.Type, SigenFailure>;
    readonly chargers: StationRead<typeof Chargers.Type>;
    readonly chargerStatus: (
      input: typeof ChargerInput.Type,
    ) => Effect.Effect<typeof ChargerStatus.Type, SigenFailure>;
    readonly acChargerCurrent: (
      input: typeof ChargerInput.Type,
    ) => Effect.Effect<typeof AcChargerCurrent.Type, SigenFailure>;
    readonly dcChargerSettings: (
      input: typeof ChargerInput.Type,
    ) => Effect.Effect<typeof DcChargerSettings.Type, SigenFailure>;
    readonly acChargerSettings: (
      input: typeof ChargerInput.Type,
    ) => Effect.Effect<typeof AcChargerSettings.Type, SigenFailure>;
    readonly chargerSchedules: (
      input: typeof ChargerInput.Type,
    ) => Effect.Effect<typeof ChargerSchedules.Type, SigenFailure>;
    readonly stations: StationRead<typeof Stations.Type>;
    readonly stationCapabilities: StationRead<typeof StationCapabilities.Type>;
    readonly profileTemplates: StationRead<typeof ProfileTemplates.Type>;
    readonly energyProfile: (
      input: typeof EnergyProfileInput.Type,
    ) => Effect.Effect<typeof EnergyProfile.Type, SigenFailure>;
    readonly solarPriority: StationRead<typeof SolarPriority.Type>;
    readonly smartLoads: StationRead<typeof SmartLoads.Type>;
    readonly smartLoad: (
      input: typeof SmartLoadInput.Type,
    ) => Effect.Effect<typeof SmartLoadState.Type, SigenFailure>;
    readonly loadCapabilities: StationRead<typeof LoadCapabilities.Type>;
    readonly systemCards: StationRead<typeof SystemCards.Type>;
    readonly preheatingSettings: StationRead<typeof PreheatingSettings.Type>;
    readonly thirdPartyDevices: StationRead<typeof ThirdPartyDevices.Type>;
    readonly backupEvents: (
      input: typeof BackupEventsInput.Type,
    ) => Effect.Effect<typeof BackupEvents.Type, SigenFailure>;
    readonly batteryDischargePriority: StationRead<typeof BatteryDischargePriority.Type>;
    readonly energyCapabilities: StationRead<typeof EnergyCapabilities.Type>;
    readonly backupHistory: (
      input: typeof BackupHistoryInput.Type,
    ) => Effect.Effect<typeof BackupHistory.Type, SigenFailure>;
    readonly energySavingSettings: StationRead<typeof EnergySavingSettings.Type>;
    readonly aioDevices: StationRead<typeof AioDevices.Type>;
    readonly aioPowerStatus: (
      input: typeof DeviceInput.Type,
    ) => Effect.Effect<typeof AioPowerStatus.Type, SigenFailure>;
    readonly timeOfUseSettings: StationRead<typeof TimeOfUseSettings.Type>;
    readonly tariffs: StationRead<typeof Tariffs.Type>;
    readonly predictionPlan: StationRead<typeof PredictionPlan.Type>;
    readonly prepareCommand: (
      input: typeof PrepareCommandInput.Type,
    ) => Effect.Effect<typeof Command.Type, SigenFailure>;
    readonly approveCommand: (
      input: typeof ApproveCommandInput.Type,
    ) => Effect.Effect<typeof Command.Type, SigenFailure>;
    readonly executeCommand: (
      input: typeof CommandInput.Type,
    ) => Effect.Effect<typeof Command.Type, SigenFailure>;
    readonly getCommand: (
      input: typeof CommandInput.Type,
    ) => Effect.Effect<typeof Command.Type, SigenFailure>;
    readonly approvalGrants: StationRead<typeof ApprovalGrants.Type>;
    readonly revokeApproval: (
      input: typeof RevokeApprovalInput.Type,
    ) => Effect.Effect<typeof ApprovalGrants.Type, SigenFailure>;
    readonly automationSettings: StationRead<typeof AutomationSettings.Type>;
    readonly batterySettings: StationRead<typeof BatterySettings.Type>;
    readonly gridSettings: StationRead<typeof GridSettings.Type>;
    readonly solarSettings: StationRead<typeof SolarSettings.Type>;
    readonly operatingModes: StationRead<typeof OperatingModes.Type>;
    readonly peakShavingSchedule: StationRead<typeof PeakShavingSchedule.Type>;
    readonly manualOverride: StationRead<typeof ManualOverride.Type>;
    readonly topology: StationRead<typeof Topology.Type>;
    readonly stationStatus: StationRead<typeof StationStatus.Type>;
    readonly gateway: StationRead<typeof Gateway.Type>;
    readonly gridDevices: StationRead<typeof GridDevices.Type>;
    readonly deviceInfo: (
      input: typeof DeviceInput.Type,
    ) => Effect.Effect<typeof DeviceInfo.Type, SigenFailure>;
    readonly deviceValues: (
      input: typeof DeviceInput.Type,
    ) => Effect.Effect<typeof DeviceValues.Type, SigenFailure>;
    readonly alarms: (
      input: typeof AlarmInput.Type,
    ) => Effect.Effect<typeof Alarms.Type, SigenFailure>;
    readonly stationIncome: (
      input: typeof IncomeInput.Type,
    ) => Effect.Effect<typeof StationIncome.Type, SigenFailure>;
    readonly energyHistory: (
      input: typeof HistoryInput.Type,
    ) => Effect.Effect<typeof EnergyHistory.Type, SigenFailure>;
    readonly forecast: (
      input: typeof ForecastInput.Type,
    ) => Effect.Effect<typeof Forecast.Type, SigenFailure>;
    readonly health: Effect.Effect<typeof ConnectionStatus.Type, SigenFailure>;
    readonly station: StationRead<typeof Station.Type>;
    readonly energyFlow: StationRead<typeof EnergyFlow.Type>;
    readonly operatingMode: StationRead<typeof OperatingMode.Type>;
  }
>()("SigenCapabilities") {}

const operation = <
  const Name extends string,
  I extends Schema.Codec<unknown, unknown>,
  O extends Schema.Codec<unknown, Readonly<Record<string, Schema.Json>>>,
>(
  name: Name,
  description: string,
  input: I,
  output: O,
  run: (
    service: SigenCapabilities["Service"],
    value: I["Type"],
  ) => Effect.Effect<O["Type"], SigenFailure>,
  readOnly = true,
) => ({
  description,
  execute: flow(
    Schema.decodeUnknownEffect(input, { onExcessProperty: "error" }),
    Effect.mapError(() => failure("InvalidInput")),
    Effect.flatMap((value) => {
      const checkedResult: Effect.Effect<
        Readonly<Record<string, Schema.Json>>,
        SigenFailure,
        SigenCapabilities
      > = SigenCapabilities.use((service) => run(service, value)).pipe(
        Effect.flatMap((result) =>
          Schema.encodeEffect(output)(result).pipe(
            Effect.mapError(() => failure("SchemaMismatch")),
          ),
        ),
      );
      return checkedResult;
    }),
  ),
  input,
  name,
  output,
  readOnly,
});

export const operations = [
  operation(
    "get_ac_charger_settings",
    "Read AC charger electrical settings and provider phase/load-management codes after membership checks. Installer changes and option labels are not exposed.",
    ChargerInput,
    AcChargerSettings,
    (service, input) => service.acChargerSettings(input),
  ),
  operation(
    "get_charger_schedules",
    "Read AC/DC charging schedule summaries in station timezone after membership checks. Thermal region details are omitted; raw day, mode and power values are not instructions for writes.",
    ChargerInput,
    ChargerSchedules,
    (service, input) => service.chargerSchedules(input),
  ),

  operation(
    "get_smart_load_control_settings",
    "Read smart-load on-grid and off-grid settings after station membership checks. Unknown provider codes and numeric representations remain explicit; this does not change settings.",
    SmartLoadInput,
    SmartLoadControlSettings,
    (service, input) => service.smartLoadControlSettings(input),
  ),
  operation(
    "get_smart_load_consumption",
    "Read smart-load consumption history for a station-local period after verifying load membership. Values and time labels retain provider units and format, which are unverified.",
    SmartLoadHistoryInput,
    SmartLoadConsumption,
    (service, input) => service.smartLoadConsumption(input),
  ),
  operation(
    "get_station_consumption",
    "Read station consumption split between base load and individual loads. Missing readings stay null; provider units and time labels remain unverified.",
    HistoryInput,
    StationConsumption,
    (service, input) => service.stationConsumption(input),
  ),
  operation(
    "list_chargers",
    "List AC and DC charger serials belonging to the enrolled station, distinguishing unavailable inventory from a known empty list.",
    StationInput,
    Chargers,
    (service, input) => service.chargers(input.stationId),
  ),
  operation(
    "get_charger_status",
    "Read plug status and charging-mode settings for a membership-verified AC or DC charger. Unknown mode codes remain explicit.",
    ChargerInput,
    ChargerStatus,
    (service, input) => service.chargerStatus(input),
  ),
  operation(
    "get_ac_charger_current",
    "Read AC charger current limits and provider load-management status after verifying charger membership. An unset current remains explicit.",
    ChargerInput,
    AcChargerCurrent,
    (service, input) => service.acChargerCurrent(input),
  ),
  operation(
    "get_dc_charger_settings",
    "Read DC charger battery cutoffs and raw power limits after verifying charger membership. Power units remain unverified.",
    ChargerInput,
    DcChargerSettings,
    (service, input) => service.dcChargerSettings(input),
  ),

  operation(
    "list_third_party_devices",
    "Read third-party device cards with explicit placeholders and missing telemetry. A generator placeholder is not installed equipment. Account/contact fields and serials are omitted.",
    StationInput,
    ThirdPartyDevices,
    (service, input) => service.thirdPartyDevices(input.stationId),
  ),
  operation(
    "get_preheating_settings",
    "Read battery preheating configuration, preserving provider values and null capability fields. Schedule units and day codes remain unverified; this does not change preheating.",
    StationInput,
    PreheatingSettings,
    (service, input) => service.preheatingSettings(input.stationId),
  ),
  operation(
    "get_system_cards",
    "Read app system-device cards, preserving display values and provider codes without inferring metric units.",
    StationInput,
    SystemCards,
    (service, input) => service.systemCards(input.stationId),
  ),
  operation(
    "get_load_capabilities",
    "Read smart-load and generator-port capabilities, distinguishing a supported port from installed equipment.",
    StationInput,
    LoadCapabilities,
    (service, input) => service.loadCapabilities(input.stationId),
  ),
  operation(
    "get_smart_load",
    "Read smart-load identity, manual switch and run mode after verifying station membership. This summary does not expose schedules. Unknown provider codes remain explicit.",
    SmartLoadInput,
    SmartLoadState,
    (service, input) => service.smartLoad(input),
  ),
  operation(
    "list_smart_loads",
    "List smart loads belonging to the enrolled station. An empty list means no configured loads, not proof of working smart-load controls.",
    StationInput,
    SmartLoads,
    (service, input) => service.smartLoads(input.stationId),
  ),
  operation(
    "get_solar_priority",
    "Read solar priorities from the current profile. Preserve group nesting, provider order and unknown status/type codes.",
    StationInput,
    SolarPriority,
    (service, input) => service.solarPriority(input.stationId),
  ),
  operation(
    "get_energy_profile",
    "Read the current profile or a membership-verified custom profile/template, with automation groups, limits and priority order. No settings are changed.",
    EnergyProfileInput,
    EnergyProfile,
    (service, input) => service.energyProfile(input),
  ),
  operation(
    "list_profile_templates",
    "List provider energy profile templates and their mode/profile identifiers without creating or activating them.",
    StationInput,
    ProfileTemplates,
    (service, input) => service.profileTemplates(input.stationId),
  ),
  operation(
    "get_station_capabilities",
    "Read owner station capability flags and backup support. The provider EV flag is preserved without inferring a DC charger; get_station reports DC serial availability.",
    StationInput,
    StationCapabilities,
    (service, input) => service.stationCapabilities(input.stationId),
  ),
  operation(
    "list_stations",
    "List accessible owner stations and mark the enrolled station. Enumeration does not enroll or authorize another station.",
    StationInput,
    Stations,
    (service, input) => service.stations(input.stationId),
  ),
  operation(
    "list_backup_events",
    "Read one ten-event page from the Backup Event Center using inclusive station-local dates spanning at most 31 days. Preserves duplicate events, provider type/reason codes and original measurement labels/values without inferring outage causes. Second-precision timestamps retain all DST candidates. Unverified multi-phase or extra-device details return UnsupportedCapability.",
    BackupEventsInput,
    BackupEvents,
    (service, input) => service.backupEvents(input),
  ),
  operation(
    "get_energy_capabilities",
    "Read the app-reported energy-profile feature flags, battery/grid source options and EMS upgrade support. Availability flags do not authorize changes or imply configured automations are active; false stays false.",
    StationInput,
    EnergyCapabilities,
    (service, input) => service.energyCapabilities(input.stationId),
  ),
  operation(
    "get_battery_discharge_priority",
    "Read the provider's battery-discharge priority list in its original order. Source codes are preserved, including unfamiliar values; this does not change priorities or infer the current power flow.",
    StationInput,
    BatteryDischargePriority,
    (service, input) => service.batteryDischargePriority(input.stationId),
  ),
  operation(
    "get_backup_history",
    "Read paginated off-grid operation history with durations and the current page duration in seconds. The total event count spans all pages. Event times retain the station timezone and all possible UTC instants across DST. These events do not by themselves prove a mains outage.",
    BackupHistoryInput,
    BackupHistory,
    (service, input) => service.backupHistory(input),
  ),
  operation(
    "get_energy_saving_settings",
    "Read station energy-saving settings, preserving on-grid/off-grid provider mode codes and the provider value without guessing their meaning. This does not change battery dormancy.",
    StationInput,
    EnergySavingSettings,
    (service, input) => service.energySavingSettings(input.stationId),
  ),
  operation(
    "get_automation_settings",
    "Read the current station profile battery/grid automation groups, watt limits, SOC cutoffs and local-time windows. Preserve provider mode/status/day/source codes; configured inactive groups are not active policies. This does not enumerate or edit custom profiles.",
    StationInput,
    AutomationSettings,
    (service, input) => service.automationSettings(input.stationId),
  ),
  operation(
    "get_station_income",
    "Read provider-reported daily energy value in the station currency. Retains signed income, calculated income and provider totals separately; these are not verified bill settlements. Dates use the station timezone, missing samples stay missing and repeated DST minutes retain both UTC candidates.",
    IncomeInput,
    StationIncome,
    (service, input) => service.stationIncome(input),
  ),
  operation(
    "list_aio_devices",
    "List SigenStor AIO serials verified against the enrolled station topology.",
    StationInput,
    AioDevices,
    (service, input) => service.aioDevices(input.stationId),
  ),
  operation(
    "get_aio_power_status",
    "Read both AIO power-status observations for a topology-verified serial. Disagreement remains explicit; this does not switch or restart equipment.",
    DeviceInput,
    AioPowerStatus,
    (service, input) => service.aioPowerStatus(input),
  ),
  operation(
    "get_time_of_use_settings",
    "Read the station-local saved battery time-of-use timetable and configuration codes. Power fields retain provider values. The activation command supports nonoverlapping manual timetables.",
    StationInput,
    TimeOfUseSettings,
    (service, input) => service.timeOfUseSettings(input.stationId),
  ),
  operation(
    "get_tariffs",
    "Read buy/sell tax and fee settings and derived price coefficients. Provider fee units remain unverified; do not treat them as major currency amounts.",
    StationInput,
    Tariffs,
    (service, input) => service.tariffs(input.stationId),
  ),
  operation(
    "get_prediction_plan",
    "Read mixed actual load, AI plan and price series. Power is watts, SOC percent, prices major currency per kWh. UTC timestamps are authoritative; local labels and timezone are preserved. This is not wholly measured telemetry or wholly a forecast.",
    StationInput,
    PredictionPlan,
    (service, input) => service.predictionPlan(input.stationId),
  ),
  operation(
    "prepare_command",
    "Prepare an immutable five-minute review without changing equipment. Use a fresh UUID commandId; repeated IDs return the saved command, altered inputs conflict. An existing always-approve grant authorizes this operation and station/device. set_smart_load_schedule replaces both saved schedule lists for one load. Review the complete replacement, including removed rows and solar settings.",
    PrepareCommandInput,
    Command,
    (service, input) => service.prepareCommand(input),
    false,
  ),
  operation(
    "approve_command",
    "Approve the exact saved review: once for this command, or always for this operation and station/device until revoked. Copy change, current and reviewFingerprint exactly from prepare_command. Always approval permits future parameters within the same validated scope. Smart-load grants bind both load key and path. Profile update/delete grants bind profileId. Active Sigen AI limit grants bind the limit group, with separate import and export grants. Does not dispatch equipment changes.",
    ApproveCommandInput,
    Command,
    (service, input) => service.approveCommand(input),
    false,
  ),
  operation(
    "execute_command",
    "Execute a saved approved command once, after rechecking configuration. A repeated call only returns or reconciles the existing outcome; it never resends a mutation. Verified means desired settings were observed. Requires controls enabled.",
    CommandInput,
    Command,
    (service, input) => service.executeCommand(input),
    false,
  ),
  operation(
    "get_command",
    "Inspect a saved command review and receipt without dispatching it.",
    CommandInput,
    Command,
    (service, input) => service.getCommand(input),
  ),
  operation(
    "list_approval_grants",
    "List revocable always-approve permissions for this station. Each permission covers one operation, including future validated values.",
    StationInput,
    ApprovalGrants,
    (service, input) => service.approvalGrants(input.stationId),
  ),
  operation(
    "revoke_approval_grant",
    "Revoke a remembered operation approval. Previously prepared commands using this grant can no longer dispatch; one-time approvals are unaffected.",
    RevokeApprovalInput,
    ApprovalGrants,
    (service, input) => service.revokeApproval(input),
    false,
  ),
  operation(
    "connection_status",
    "Inspect connection health and renewal count. Credentials are never returned.",
    EmptyInput,
    ConnectionStatus,
    (service) => service.health,
  ),
  operation(
    "get_station",
    "Read the explicitly enrolled station and its equipment capabilities.",
    StationInput,
    Station,
    (service, input) => service.station(input.stationId),
  ),
  operation(
    "get_energy_flow",
    "Read power in watts and battery SOC. Empty provider timestamps mean unknown freshness; fetch time does not prove device freshness.",
    StationInput,
    EnergyFlow,
    (service, input) => service.energyFlow(input.stationId),
  ),
  operation(
    "get_operating_mode",
    "Read the provider mode and profile IDs, preserving unfamiliar modes.",
    StationInput,
    OperatingMode,
    (service, input) => service.operatingMode(input.stationId),
  ),
  operation(
    "get_battery_settings",
    "Read battery reserves, SOC thresholds, power limits and export permission. Unset and unlimited limits are distinct.",
    StationInput,
    BatterySettings,
    (service, input) => service.batterySettings(input.stationId),
  ),
  operation(
    "get_grid_settings",
    "Read import/export power limits in watts and grid connection limits in amperes.",
    StationInput,
    GridSettings,
    (service, input) => service.gridSettings(input.stationId),
  ),
  operation(
    "get_solar_settings",
    "Read the solar power limit, including unset and unlimited states.",
    StationInput,
    SolarSettings,
    (service, input) => service.solarSettings(input.stationId),
  ),
  operation(
    "list_operating_modes",
    "List provider operating modes and custom profile identifiers, preserving unfamiliar values.",
    StationInput,
    OperatingModes,
    (service, input) => service.operatingModes(input.stationId),
  ),
  operation(
    "get_peak_shaving_schedule",
    "Read peak-shaving slots in provider local time, retaining provider day codes and cross-midnight intervals.",
    StationInput,
    PeakShavingSchedule,
    (service, input) => service.peakShavingSchedule(input.stationId),
  ),
  operation(
    "get_manual_override",
    "Read temporary manual-control state and battery display. The enabled flag determines whether the override is active.",
    StationInput,
    ManualOverride,
    (service, input) => service.manualOverride(input.stationId),
  ),
  operation(
    "get_topology",
    "Read the enrolled station equipment tree, preserving unknown device and status codes.",
    StationInput,
    Topology,
    (service, input) => service.topology(input.stationId),
  ),
  operation(
    "get_station_status",
    "Read station and device communication status.",
    StationInput,
    StationStatus,
    (service, input) => service.stationStatus(input.stationId),
  ),
  operation(
    "get_gateway",
    "Read gateway electrical display parameters and units. Requires gateway hardware.",
    StationInput,
    Gateway,
    (service, input) => service.gateway(input.stationId),
  ),
  operation(
    "list_grid_devices",
    "List the station grid connection point devices.",
    StationInput,
    GridDevices,
    (service, input) => service.gridDevices(input.stationId),
  ),
  operation(
    "get_device_info",
    "Read static and real-time display parameters for a serial verified against station topology. Provider display labels are not stable metric identifiers.",
    DeviceInput,
    DeviceInfo,
    (service, input) => service.deviceInfo(input),
  ),
  operation(
    "get_device_values",
    "Read AIO child-device values. Inverter power is watts, battery state is percent; unknown device types remain uninterpreted.",
    DeviceInput,
    DeviceValues,
    (service, input) => service.deviceValues(input),
  ),
  operation(
    "list_alarms",
    "Read one page of active or historical alarms. Historical ranges use inclusive UTC milliseconds and span at most 31 days. Severity codes are preserved.",
    AlarmInput,
    Alarms,
    (service, input) => service.alarms(input),
  ),
  operation(
    "get_energy_history",
    "Read power samples for a day or energy by day/month for a week, month or year. Dates use the station timezone. UTC candidate lists preserve DST ambiguity; missing samples are not filled.",
    HistoryInput,
    EnergyHistory,
    (service, input) => service.energyHistory(input),
  ),
  operation(
    "get_forecast",
    "Read provider forecast series for a day, week or month. Keep SOC percentages, power and energy units distinct; unknown series remain uninterpreted.",
    ForecastInput,
    Forecast,
    (service, input) => service.forecast(input),
  ),
];

export type OperationName = (typeof operations)[number]["name"];
const operationsByName = new Map<string, (typeof operations)[number]>(
  operations.map((op) => [op.name, op]),
);

export const findOperation = (name: string) => operationsByName.get(name);
