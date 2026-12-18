import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import ThankYou from "@/pages/ThankYou";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(cleanup);

const bookingState = {
  submitted: true,
  kind: "booking" as const,
  customerEmailSent: true,
  bt: "v2.test-token",
  recap: { email: "client@example.com", date: "2026-11-08", window: "9:00 AM - 12:00 PM" },
  plan: { service: "Standard Cleaning", first: 21.9, recurring: null },
};

function renderWith(cardStatus: unknown) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => cardStatus }));
  return render(
    <MemoryRouter initialEntries={[{ pathname: "/thank-you", state: bookingState }]}>
      <ThankYou />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("/thank-you card states", () => {
  it("state A: request received — next step is saving a card", async () => {
    renderWith({ ok: true, booking: { first: "21.9", service: "Standard Cleaning", date: "2026-11-08" } });
    expect(await screen.findByRole("heading", { name: "Request received" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save my card with Stripe" })).toBeInTheDocument();
    expect(screen.getByText(/You can cancel for free any time before cleaning starts, even within 48 hours/)).toBeInTheDocument();
    expect(screen.getByText("$21.90")).toBeInTheDocument();
    expect(screen.getByText("Awaiting confirmation")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Your visit" })).toHaveAttribute("href", "/visit?bt=v2.test-token");
  });

  it("N23: a server-corrected price shows an Updated price note before the card step", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ ok: true, booking: { first: "15", service: "Standard Cleaning", date: "2026-11-08" } }) }));
    render(
      <MemoryRouter initialEntries={[{ pathname: "/thank-you", state: { ...bookingState, plan: { service: "Standard Cleaning", first: 1.5, recurring: 1.5 }, serverPriceChanged: true } }]}>
        <ThankYou />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Request received" })).toBeInTheDocument();
    expect(screen.getByText(/Updated price:/)).toBeInTheDocument();
    expect(screen.getAllByText("$1.50")).toHaveLength(2);
  });

  it("state C: card saved — all set, no action needed, View my visit", async () => {
    renderWith({ ok: true, booking: { first: "21.9", service: "Standard Cleaning", date: "2026-11-08", has_card: "1", card_confirmed: "1" } });
    expect(await screen.findByText(/Request received/)).toBeInTheDocument();
    expect(screen.getByText(/Card saved\. \$0 charged today/)).toBeInTheDocument();
    expect(screen.getByText(/Your date is awaiting confirmation/)).toBeInTheDocument();
    expect(screen.getByText("client@example.com")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Your visit" })).toBeInTheDocument();
    expect(screen.getByText(/Nothing is charged today\. After the clean, approve your photo report to pay/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save card/ })).not.toBeInTheDocument();
  });

  it("state C2: card on file but not confirmed for this booking — explicit choice", async () => {
    renderWith({ ok: true, booking: { first: "21.9", service: "Standard Cleaning", date: "2026-11-08", has_card: "1", card_brand: "visa", card_last4: "4242" } });
    expect(await screen.findByText("Use your card on file?")).toBeInTheDocument();
    expect(screen.getByText(/ending in ••••4242/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use this card for this booking" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a different card" })).toBeInTheDocument();
    expect(screen.queryByText(/Card saved\. \$0 charged today/)).not.toBeInTheDocument();
  });

  it("state D: card failed — wasn't saved, retry offered, no confirmation claim", async () => {
    renderWith({ ok: true, booking: { first: "21.9", card_state: "card_failed" } });
    expect(await screen.findByText("Your card wasn't saved")).toBeInTheDocument();
    expect(screen.getByText(/your visit isn't confirmed/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try saving your card again" })).toBeInTheDocument();
  });
});

describe("/thank-you revisit without router state", () => {
  it("state A still shows the server price, service and date chip", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, booking: { first: "21.9", service: "Standard Cleaning", date: "2026-11-08" } }),
    }));
    render(
      <MemoryRouter initialEntries={[{ pathname: "/thank-you", state: { submitted: true, kind: "booking", bt: "v2.test-token", customerEmailSent: true } }]}>
        <ThankYou />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Request received" })).toBeInTheDocument();
    expect(screen.getByText("$21.90")).toBeInTheDocument();
    expect(screen.getByText("Standard Cleaning")).toBeInTheDocument();
    expect(screen.getByText("Awaiting confirmation")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Your visit" })).toHaveAttribute("href", "/visit?bt=v2.test-token");
  });
});
