import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import SaveCard from "@/pages/SaveCard";
import ThankYou from "@/pages/ThankYou";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });

function open(path: string, details: object) {
  const booking = { first: "184", service: "Standard", date: "2099-01-15", ...details };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, booking }) }));
  render(
    <MemoryRouter initialEntries={[path + "?bt=v2.card-terms-fixture"]}>
      {path === "/thank-you" ? <ThankYou /> : <SaveCard />}
    </MemoryRouter>,
  );
}

describe("payment information at the card decision", () => {
  it.each([
    ["/thank-you", "Save my card with Stripe", {}],
    ["/thank-you", "Try saving your card again", { card_state: "card_failed" }],
    ["/thank-you", "Use this card for this booking", { has_card: "1", card_brand: "visa", card_last4: "4242" }],
    ["/save-card", "Add card", {}],
    ["/save-card", "Use selected card", { has_card: "1", cards: [{ id: "one", brand: "visa", last4: "4242" }] }],
  ] as const)("explains payment immediately above %s / %s", async (path, name, booking) => {
    open(path, booking);
    const button = await screen.findByRole("button", { name });
    const terms = screen.getByRole("region", { name: "How payment works" });
    expect(button.previousElementSibling).toBe(terms);
    expect(button).toHaveAccessibleDescription(/\$0 charged today\. Saving a card doesn’t confirm your visit/);
    expect(terms).toHaveTextContent(/After cleaning, we send your photo report\. You have 24 hours/);
    expect(terms).toHaveTextContent(/approve and pay or report an issue to stop automatic payment/);
    expect(terms).toHaveTextContent(/If you do neither, we’ll charge your card at the next scheduled billing time after those 24 hours/);
  });

  it.each(["/thank-you", "/save-card"])("preserves the issue block at %s", async (path) => {
    open(path, { auto_charge_blocked: "1", booking_confirmed: "1", confirmed_date: "2099-01-15" });
    const terms = await screen.findByRole("region", { name: "How payment works" });
    expect(terms).toHaveTextContent("Automatic payment is blocked");
    expect(terms).toHaveTextContent("Updating your card does not restart it.");
    expect(screen.queryByText(/next scheduled billing time/)).not.toBeInTheDocument();
  });

  it("does not imply an existing request or automatic charge when only saving a card", () => {
    render(<MemoryRouter initialEntries={["/save-card"]}><SaveCard /></MemoryRouter>);
    const button = screen.getByRole("button", { name: "Add card" });
    expect(button).toHaveAccessibleDescription(/\$0 charged today\. Saving a card doesn’t request or confirm a cleaning/);
    expect(screen.queryByText(/next scheduled billing time/)).not.toBeInTheDocument();
  });
});
