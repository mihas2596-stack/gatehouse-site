// The client chooses IDs. The service, never a form field, defines the work.
export const deepAreaKeys = ["basement", "laundry", "garage"] as const;
export type DeepArea = typeof deepAreaKeys[number];

export const deepAreas: Record<DeepArea, { name: string; description: string; tasks: string[] }> = {
  basement: { name: "Finished basement", description: "Reachable surfaces and floors",
    tasks: ["Reachable surfaces dusted", "Floors vacuumed and mopped where suitable"] },
  laundry: { name: "Laundry room", description: "Appliance exteriors, surfaces and floor",
    tasks: ["Appliance exteriors and surfaces wiped", "Floor cleaned"] },
  garage: { name: "Garage", description: "Sweep the floor, remove cobwebs and wipe reachable surfaces",
    tasks: ["Floor swept", "Cobwebs removed", "Reachable surfaces wiped"] },
};

export const additionalDetail = "Baseboards, doors, stairs, reachable fans and vents, and floors under accessible furniture";
export const reachableWindows = "All safely reachable interior windows with blinds and sills";

export const agreedExtraKeys = [...deepAreaKeys, "details", "all_windows"] as const;
export type AgreedExtra = typeof agreedExtraKeys[number];
export const agreedExtras: Record<AgreedExtra, { name: string; description: string }> = {
  ...deepAreas,
  details: { name: "Detail work", description: additionalDetail },
  all_windows: { name: "All reachable interior windows", description: "Includes blinds and sills. No window count needed." },
};

// Use canonical order regardless of checkbox order or earlier drafts.
export function selectedExtras(input: unknown): AgreedExtra[] {
  return Array.isArray(input) ? agreedExtraKeys.filter(k => input.includes(k)) : [];
}
export function extraDescription(key: AgreedExtra) {
  if (key === "all_windows") return reachableWindows;
  const extra = agreedExtras[key];
  return extra.name + " · " + extra.description;
}
