import { describe, it, expect } from "vitest";
import { bookingPriority, priorityRoom, readPriority } from "../../api/_visit_priority";
import { buildWorkRooms } from "../../api/_work_scope";
import { kitchenAlternative, calcPrice, priceBreakdown } from "@/config/calculator";

const extras = { insideOven: true, insideFridge: true, insideCabinets: true, pets: true, interiorWindows: 3 };
const base = { bedrooms: 3, fullBaths: 2, service: "standard", frequency: "onetime", addons: extras } as const;

describe("like-for-like one-time comparisons", () => {
  it.each([1, 2, 3, 4, 5])("only suggests the less expensive option for size %i, including pets and windows", bedrooms => {
    const input = { ...base, bedrooms };
    const standard = priceBreakdown(input)!.first_total;
    const deep = calcPrice({ ...input, service: "deep" })!;
    for (const service of ["standard", "deep"] as const) {
      const offer = kitchenAlternative({ ...input, service });
      const current = service === "standard" ? standard : deep;
      if (current === Math.min(standard, deep)) expect(offer).toBeNull();
      else {
        expect(offer?.price).toBe(Math.min(standard, deep));
        expect(offer?.saving).toBe(Math.abs(standard - deep));
        expect(offer?.extras).toEqual(extras);
        expect(offer?.service).not.toBe(service);
      }
    }
  });
  it("includes all three kitchen extras when switching back from Deep", () => {
    const input = { ...base, service: "deep" as const, bedrooms: 4, addons: { pets: true, interiorWindows: 3 } };
    const offer = kitchenAlternative(input);
    if (offer) expect(offer.extras).toEqual(extras);
    expect(input.addons).toEqual({ pets: true, interiorWindows: 3 });
  });
  it("skips unsupported services, smaller scopes, custom estimates and test prices", () => {
    expect(kitchenAlternative({ ...base, service: "moveinout" })).toBeNull();
    expect(kitchenAlternative({ ...base, frequency: "every2weeks" })).toBeNull();
    expect(kitchenAlternative({ ...base, testScale: true })).toBeNull();
    expect(kitchenAlternative({ ...base, fullBaths: 6 })).toBeNull();
    for (const key of ["insideOven", "insideFridge", "insideCabinets"]) {
      expect(kitchenAlternative({ ...base, addons: { ...extras, [key]: false } })).toBeNull();
    }
  });
});

describe("optional visit priorities", () => {
  it("recognizes only the named areas within a booked scope", () => {
    const rooms = buildWorkRooms({ bedrooms: "2", fullBaths: "2", halfBaths: "1", deep: false });
    expect(rooms.filter(r => priorityRoom("bathrooms", r.name)).map(r => r.name))
      .toEqual(["Bathroom 1", "Bathroom 2", "Half bathroom"]);
    for (const value of ["kitchen", "bathrooms", "floors"]) {
      expect(bookingPriority(value, rooms)).toEqual({ visit_priority: value });
    }
    expect(bookingPriority("bathrooms", [{name:"Kitchen"}])).toEqual({});
    for (const value of ["", "other", "constructor", 3, null, undefined, { kitchen: true }]) {
      expect(readPriority(value)).toBeUndefined();
      expect(bookingPriority(value, rooms)).toEqual({});
    }
  });
});
