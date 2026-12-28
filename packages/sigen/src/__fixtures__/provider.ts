export const providerStation = (status: number) => ({
  batteryCapacity: 12.3,
  dcSnList: [],
  hasAcCharger: false,
  hasGateway: true,
  hasSolar: true,
  onGrid: true,
  pvCapacity: 4.6,
  stationId: 12_345,
  stationName: "Fixture station",
  status,
  timeZoneName: "Europe/London",
});

export const flow = {
  batteryPower: -0.2,
  batterySoc: 61.5,
  buySellPower: 0,
  dateCurrTimeStamp: "",
  loadPower: 0.6,
  onGrid: true,
  pvPower: 0.4,
  stationStatus: 1,
} as const;

export const support = {
  batteryPriorityItem: ["pv", "grid"],
  gridPriorityItem: ["pv", "battery"],
  hasBackupSetting: true,
  hasBatteryAutomation: false,
  hasBatteryPriority: false,
  hasBatterySetting: true,
  hasEVACSetting: false,
  hasEVDCSetting: false,
  hasGridAutomation: false,
  hasGridPriority: false,
  hasPVPriority: true,
  isIndustry: false,
  support: true,
  supportFreePowerOptimization: false,
  supportZeroFeedInControl: false,
} as const;
