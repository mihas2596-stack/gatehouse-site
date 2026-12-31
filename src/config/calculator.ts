// ===========================================================
// PRICE CALCULATOR — single source of truth for every price
// shown on the site (quote calculator, homepage table).
// Fixed tier pricing: S / M / L by bedrooms and full bathrooms.
// Square footage and half bathrooms do not change the price.
// ===========================================================

export type TierKey = "S" | "M" | "L";
export type CalcServiceKey = "standard" | "deep" | "moveinout";
export type FrequencyKey = "every2weeks" | "onetime";
export type SizeBandKey = "notsure" | "under2500" | "2500" | "3000" | "3500" | "4000plus";


export const TIERS: { key: TierKey; label: string; rooms: string }[] = [
  { key: "S", label: "Small home", rooms: "Up to 2 bedrooms and up to 2 full bathrooms" },
  { key: "M", label: "Medium home", rooms: "3 bedrooms or 3 full bathrooms" },
  { key: "L", label: "Large home", rooms: "4–5 bedrooms or 4–5 full bathrooms" },
];

export const TIER_ROOM_LABEL: Record<TierKey, string> = {
  S: "1–2 bed / 1–2 bath",
  M: "3 bed or 3 bath",
  L: "4–5 bed or 4–5 bath",
};

/** Returns the tier for a home, or null when the home is larger than tier L. */
export function tierFor(bedrooms: number, fullBaths: number): TierKey | null {
  if (bedrooms > 5 || fullBaths > 5) return null;
  if (bedrooms >= 4 || fullBaths >= 4) return "L";
  if (bedrooms === 3 || fullBaths === 3) return "M";
  return "S";
}

export const PRICES: Record<"standardOnetime" | "deep" | "moveinout" | "recurring", Record<TierKey, number>> = {
  standardOnetime: { S: 149, M: 219, L: 279 },
  deep: { S: 249, M: 329, L: 399 },
  moveinout: { S: 279, M: 369, L: 449 },
  recurring: { S: 129, M: 189, L: 239 },
};

export const SERVICE_OPTIONS: { key: CalcServiceKey; label: string; tagline: string }[] = [
  { key: "standard", label: "Standard", tagline: "Regular upkeep. Dusting, floors, kitchen surfaces and bathrooms." },
  { key: "deep", label: "Deep", tagline: "For a lived-in home. Adds oven, fridge, cabinet and drawer interiors." },
  { key: "moveinout", label: "Move-in / Move‑out", tagline: "For an empty home. Includes oven, fridge, microwave and cabinet interiors." },
];

export const SERVICE_LABEL_CALC: Record<CalcServiceKey, string> = {
  standard: "Standard",
  deep: "Deep",
  moveinout: "Move-in / Move‑out",
};

export const FREQUENCY_OPTIONS: { key: FrequencyKey; label: string }[] = [
  { key: "onetime", label: "One-time" },
  { key: "every2weeks", label: "Every other week" },
];

export const FREQUENCY_LABEL: Record<FrequencyKey, string> = {
  every2weeks: "Every other week",
  onetime: "One-time",
};

/** Home size bands — collected for scheduling, they do not change the price. */
export const SIZE_BANDS: { key: SizeBandKey; label: string }[] = [
  { key: "notsure", label: "Not sure" },
  { key: "under2500", label: "Under 2,500 sq ft" },
  { key: "2500", label: "2,500–2,999 sq ft" },
  { key: "3000", label: "3,000–3,499 sq ft" },
  { key: "3500", label: "3,500–3,999 sq ft" },
  { key: "4000plus", label: "4,000+ sq ft" },
];

export const SIZE_BAND_LABEL: Record<SizeBandKey, string> = Object.fromEntries(
  SIZE_BANDS.map((b) => [b.key, b.label])
) as Record<SizeBandKey, string>;

/** Extra areas a client can flag for planning — they never change the shown price. */
export const EXTRA_ZONES = [
  { key: "office", label: "Home office" },
  { key: "basement", label: "Finished basement" },
  { key: "living", label: "Extra living room" },
  { key: "other", label: "Other space" },
] as const;
export type ExtraZoneKey = (typeof EXTRA_ZONES)[number]["key"];
export const EXTRA_ZONE_LABEL: Record<ExtraZoneKey, string> = Object.fromEntries(
  EXTRA_ZONES.map((z) => [z.key, z.label])
) as Record<ExtraZoneKey, string>;

/** Fixed-price add-ons, charged on every visit. */
export const ADDONS = {
  insideOven: { label: "Inside oven", price: 35 },
  insideFridge: { label: "Inside fridge", price: 35 },
  insideCabinets: { label: "Inside cabinets", price: 45 },
  interiorWindow: { label: "Interior windows (per window)", price: 8 },
  pets: { label: "Pets", price: 15 },
} as const;

export const ADDONS_CHARGED = "every visit" as const;
export const MAX_INTERIOR_WINDOWS = 40;

/** Add-ons already covered by a deep or move-in/out clean. */
export const ADDONS_INCLUDED_IN: Record<CalcServiceKey, Array<keyof typeof ADDONS>> = {
  standard: [],
  deep: ["insideOven", "insideFridge", "insideCabinets"],
  moveinout: ["insideOven", "insideFridge", "insideCabinets"],
};

export type AddonSelection = {
  insideOven?: boolean;
  insideFridge?: boolean;
  insideCabinets?: boolean;
  interiorWindows?: number;
  pets?: boolean;
};

export function addonsTotal(a: AddonSelection = {}, service: CalcServiceKey = "standard"): number {
  const included = ADDONS_INCLUDED_IN[service];
  const charge = (key: keyof typeof ADDONS, on?: boolean) =>
    on && !included.includes(key) ? ADDONS[key].price : 0;
  const windows = Math.min(MAX_INTERIOR_WINDOWS, Math.max(0, a.interiorWindows ?? 0));
  return (
    charge("insideOven", a.insideOven) +
    charge("insideFridge", a.insideFridge) +
    charge("insideCabinets", a.insideCabinets) +
    charge("pets", a.pets) +
    windows * ADDONS.interiorWindow.price
  );
}

export const BEDROOM_CHOICES = [1, 2, 3, 4, 5, 6] as const;
export const FULL_BATH_CHOICES = [1, 2, 3, 4, 5, 6] as const;
export const HALF_BATH_CHOICES = [0, 1, 2] as const;

export type CalcInput = {
  bedrooms: number;
  fullBaths: number;
  service?: CalcServiceKey;
  frequency?: FrequencyKey;
  addons?: AddonSelection;
  /** Owner price-test mode (signed token, verified server-side): 1/10 prices. */
  testScale?: boolean;
};

/** Owner price-test scale — must match TEST_PRICE_SCALE in api/send-contact-email.ts. */
export const TEST_PRICE_SCALE = 0.01;
/** Owner order 2026-10-23: while the test window runs, no visit prices
 * above $1.50, whatever the tier or add-ons. Mirrored server-side. */
export const TEST_PRICE_CAP = 1.5;
export const scaleTestPrice = (n: number): number =>
  Math.min(TEST_PRICE_CAP, Math.round(n * TEST_PRICE_SCALE * 100) / 100);

/** True when the $1.50 test cap actually lowered this total: the price
 * scaled by TEST_PRICE_SCALE still sits above the cap. The quote page
 * shows a "Test price cap applied" notice only when this is true, so
 * the notice never appears when the cap changed nothing. */
export const testCapApplied = (rawTotal: number): boolean =>
  Math.round(rawTotal * TEST_PRICE_SCALE * 100) / 100 > TEST_PRICE_CAP;

/**
 * Owner order 2026-10-24: a GLOBAL 48-hour test-price window. While active,
 * every visitor sees test prices (x0.01, cap $1.50) with no token needed.
 * The window auto-expires at GLOBAL_TEST_CUT_UNTIL_MS — ordinary prices
 * return with no code change. Mirrored server-side in api/send-contact-email.ts.
 * Extended by owner order 2026-10-26 by 24h: now ends 2026-10-27T10:33:00Z.
 * Extended again by owner order 2026-10-26 by 48h: now ends 2026-10-29T10:33:00Z.
 * Extended again by owner order 2026-10-28 by 72h: now ends 2026-11-01T10:33:00Z.
 * Extended again by owner order 2026-10-31: now ends 2026-11-03T10:33:00Z
 * (owner payment testing 2026-11-01–02; values unchanged, only the window).
 * Extended again by owner order 2026-11-03 by 72h, then 2026-11-06
 * for another week: ends 2026-11-13T20:59:59Z (23:59 Minsk).
 * Extended again by owner order 2026-11-12 by 5 days: ends 2026-11-18T20:59:59Z (23:59 Minsk).
 * Extended again by owner order 2026-11-15 to Friday: ends 2026-11-20T20:59:59Z (23:59 Minsk).
 * Extended again by owner order 2026-11-20 by 5 days: ends 2026-11-25T20:59:59Z (23:59 Minsk).
 * The scheduled post-expiry rebuild removes the test notice from prerendered HTML.
 * Values and existing pinned booking amounts are unchanged.
 */
export const GLOBAL_TEST_CUT_UNTIL_MS = Date.parse("2026-11-25T20:59:59Z");
export const globalTestCutActive = (nowMs: number = Date.now()): boolean =>
  nowMs < GLOBAL_TEST_CUT_UNTIL_MS;

/**
 * Test prices apply in two cases: an explicit owner test session (a
 * verified tp1 token, see api/send-contact-email.ts verifyTestPriceToken)
 * or the time-boxed global window (globalTestCutActive, owner order
 * 2026-10-24, 48h). Outside both, ordinary visitors always see real prices.
 */
export const fmtPrice = (n: number): string => {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
};

/** Base price of a single visit, before add-ons. Null = larger than tier L. */
export function basePrice({
  bedrooms,
  fullBaths,
  service = "standard",
  frequency = "every2weeks",
}: CalcInput): number | null {
  const tier = tierFor(bedrooms, fullBaths);
  if (!tier) return null;
  if (service === "deep") return PRICES.deep[tier];
  if (service === "moveinout") return PRICES.moveinout[tier];
  return frequency === "every2weeks" ? PRICES.recurring[tier] : PRICES.standardOnetime[tier];
}

/** Full price of one visit including add-ons. Null = larger than tier L. */
export function calcPrice(input: CalcInput): number | null {
  const base = basePrice(input);
  if (base === null) return null;
  const total = base + addonsTotal(input.addons ?? {}, input.service ?? "standard");
  return input.testScale ? scaleTestPrice(total) : total;
}

/**
 * UNIFIED PRICE BREAKDOWN — single source of truth for what the client
 * sees AND what goes into the booking. Replaces the scattered
 * firstVisit/recurringPrice display that showed contradictory numbers.
 *
 * The Founding Clients program was closed to new bookings by the owner
 * on 2026-10-23: there is no founding discount anywhere in this module.
 * Existing bookings keep the prices pinned in their booking records —
 * nothing here reads or changes them.
 */
export type PriceBreakdown = {
  tier: TierKey;
  /** What the first visit is: always a standard clean — the form never
   * asks about recent cleaning, so there is no deep-first branch. */
  first_service: "deep" | "standard";
  /** The ONE first-visit price shown and charged. No contradictions. */
  first_total: number;
  /** Per-visit price for recurring visits after the first. */
  recurring_total: number;
};

export function priceBreakdown(opts: {
  bedrooms: number;
  fullBaths: number;
  frequency: FrequencyKey;
  addons?: AddonSelection;
  /** Owner price-test mode (signed token, verified server-side): 1/10 prices. */
  testScale?: boolean;
}): PriceBreakdown | null {
  const tier = tierFor(opts.bedrooms, opts.fullBaths);
  if (!tier) return null;
  const first_service: "deep" | "standard" = "standard";
  const recurring_total = PRICES.recurring[tier];

  // One-time visits price from the one-time table; recurring plans price
  // the first visit at the recurring rate.
  const standardBase =
    opts.frequency === "onetime" ? PRICES.standardOnetime[tier] : PRICES.recurring[tier];
  const base = standardBase;
  const first_total = base + addonsTotal(opts.addons ?? {}, first_service);
  const recurring_with_addons = recurring_total + addonsTotal(opts.addons ?? {}, "standard");
  if (!opts.testScale) {
    return { tier, first_service, first_total, recurring_total: recurring_with_addons };
  }
  return {
    tier,
    first_service,
    first_total: scaleTestPrice(first_total),
    recurring_total: scaleTestPrice(recurring_with_addons),
  };
}

// Only compare priced, single visits to a lived-in home. Both choices
// include all three interiors and retain the customer's other extras.
export function kitchenAlternative(input: CalcInput) {
  const { service, addons } = input;
  if (input.testScale || (service !== "deep" && service !== "standard") ||
      (service === "standard" && (input.frequency !== "onetime" ||
       !addons?.insideOven || !addons.insideFridge || !addons.insideCabinets))) return null;
  const common = { ...input, frequency: "onetime" as const };
  const current = calcPrice(common);
  const next = service === "deep" ? "standard" as const : "deep" as const;
  const extras = { ...addons, insideOven: true, insideFridge: true, insideCabinets: true };
  const price = calcPrice({ ...common, service: next, addons: extras });
  return current !== null && price !== null && price < current
    ? { service: next, price, saving: current - price, extras }
    : null;
}
