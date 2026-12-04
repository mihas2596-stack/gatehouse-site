// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadBookingFrequency } from "../../api/_booking_frequency";
import { dbSelectStrict } from "../../api/_db";
import { priceWithFrequency } from "../lib/bookingFrequency";

vi.mock("../../api/_db", () => ({ dbConfigured: () => true, dbSelectStrict: vi.fn() }));
beforeEach(() => vi.mocked(dbSelectStrict).mockResolvedValue({ ok: true, rows: [] }));

describe("booking frequency evidence", () => {
  it("uses the server creation record over an older signed-link hint", async () => {
    expect(await loadBookingFrequency("booking", {
      events: [{ event: "visit_created", detail: { frequency: "onetime", first_total: 219, recurring_total: 189 } }],
      payload: { service: "Standard", recurring: "189" },
    })).toBe("onetime");
  });

  it("can recover a legacy recurring Standard plan from its original signed fields", async () => {
    expect(await loadBookingFrequency("booking", { payload: { service: "Standard", recurring: "189" } })).toBe("every2weeks");
  });

  it.each(["Standard", "Deep cleaning"])("does not infer a legacy %s plan from service or equal totals", async service => {
    expect(await loadBookingFrequency("booking", {
      events: [{ event: "visit_created", detail: { service, first_service: "deep", first_total: 329, recurring_total: 329 } }],
      payload: { service },
    })).toBeNull();
  });

  it("keeps an unreadable frequency unknown without changing its amount", async () => {
    vi.mocked(dbSelectStrict).mockResolvedValue({ ok: false, rows: [] });
    const frequency = await loadBookingFrequency("booking", { payload: { service: "Standard" } });
    expect(frequency).toBeNull();
    expect(priceWithFrequency("$219", frequency)).toBe("$219");
  });
});
