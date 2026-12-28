export interface Scan {
  status: string;
  at: string;
  detail: string;
}
export interface Adapter {
  detect: (input: string) => boolean;
  fetchStatus: (trackingId: string) => Promise<unknown>;
  normalize: (raw: unknown) => Scan;
  url?: (id: string) => string;
}
const offline = (message: string) => ({
  detect: () => false,
  async fetchStatus() {
    return await Promise.reject(new Error(message));
  },
  normalize() {
    throw new Error(message);
  },
});
const dpd: Adapter = {
  detect: (id) => id.startsWith("DPD-DEMO-"),
  url: (id) => `https://dpd.invalid/tracking?parcelNumber=${encodeURIComponent(id)}`,
  async fetchStatus(id) {
    if (id !== "DPD-DEMO-1") {
      throw new Error("No synthetic DPD match");
    }
    return await Promise.resolve({
      parcelNumber: id,
      latestScan: {
        code: "ON_VAN",
        timestamp: "2026-03-03T08:30:00Z",
        depot: "Demo depot",
      },
    });
  },
  normalize(raw) {
    const s =
      typeof raw === "object" && raw !== null && "latestScan" in raw ? raw.latestScan : undefined;
    if (
      typeof s !== "object" ||
      s === null ||
      !("code" in s) ||
      !("timestamp" in s) ||
      !("depot" in s)
    ) {
      throw new Error("Invalid DPD scan");
    }
    if (s.code !== "ON_VAN" || typeof s.timestamp !== "string" || typeof s.depot !== "string") {
      throw new Error("Invalid DPD scan");
    }
    return { status: "out_for_delivery", at: s.timestamp, detail: s.depot };
  },
};
export const registry = new Map<string, Adapter>([
  ["generic", offline("Manual updates only")],
  ["amazon", offline("Use Gmail fixtures for Amazon")],
  [
    "an_post",
    {
      ...offline("No synthetic An Post match"),
      detect: (id) => id.startsWith("AP-DEMO-"),
      url: (id) =>
        `https://anpost.invalid/Post-Parcels/Track/History?item=${encodeURIComponent(id)}`,
    },
  ],
  ["dpd_ie", dpd],
]);
export const adapter = (name: string) => {
  const a = registry.get(name);
  if (!a) {
    throw new Error("Unknown carrier");
  }
  return a;
};
export const detect = (id: string) => {
  const matches = [...registry].filter(([, a]) => a.detect(id));
  if (matches.length > 1) {
    throw new Error("Specify a carrier");
  }
  return matches[0]?.[0] ?? "generic";
};
export const manualUrl = (input: string) => {
  const url = new URL(input);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !["tracking.example.invalid", "anpost.invalid", "dpd.invalid"].includes(url.hostname)
  ) {
    throw new Error("Untrusted manual URL");
  }
  return url.href;
};
