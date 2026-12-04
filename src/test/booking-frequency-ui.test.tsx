import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Visit from "@/pages/Visit";
import Report from "@/pages/Report";
import SaveCard from "@/pages/SaveCard";
import ThankYou from "@/pages/ThankYou";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

for (const [page, Component] of [["visit", Visit], ["report", Report], ["save-card", SaveCard], ["thank-you", ThankYou]] as const) {
  describe(`${page} frequency beside the existing price`, () => {
    it.each([
      ["onetime", "219", "$219 · One-time"],
      ["every2weeks", "189", "$189 · Every other week"],
      [undefined, "219", "$219"],
    ])("shows only the verified %s plan", async (frequency, amount, expected) => {
      const booking = { service: "Standard", frequency, first: `$${amount}`, confirmed_date: "2026-12-05", date: "2026-12-05", window: "morning", request_received: "1" };
      vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, json: async () => String(url).startsWith("/api/card-status")
        ? { ok: true, status: "ready", booking: { ...booking, first: amount } }
        : String(url).startsWith("/api/report")
          ? { ok: true, state: "awaiting", amount: `$${amount}`, booking, photo_items: [], checklist: { rooms: [] } }
          : { ok: true, state: "report_sent", booking } })));
      render(<MemoryRouter initialEntries={[{ pathname: `/${page}`, search: "?bt=reissued-link", state: { submitted: true, kind: "booking", bt: "reissued-link" } }]}><Component /></MemoryRouter>);
      const prices = await screen.findAllByText((_, element) => element?.tagName === "DD" && element.textContent === expected);
      expect(prices.length).toBeGreaterThan(0);
      if (!frequency) expect(screen.queryByText(/\$219 · (One-time|Every other week)/)).not.toBeInTheDocument();
    });
  });
}
