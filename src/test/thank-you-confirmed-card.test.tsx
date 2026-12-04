import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import ThankYou from "@/pages/ThankYou";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });
const confirmedBooking = {
  service: "Standard", first: "189", date: "2099-01-15",
  booking_confirmed: "1", confirmed_date: "2099-01-16", confirmed_window: "midday",
};
function open(booking: object) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ({
    ok: true, status: 200,
    json: async () => init?.method === "POST" ? { ok: true } : { ok: true, booking },
  }));
  vi.stubGlobal("fetch", fetchMock);
  render(<MemoryRouter initialEntries={["/thank-you?bt=v2.confirmed-fixture"]}><ThankYou /></MemoryRouter>);
  return fetchMock;
}

describe("confirmed schedule without a ready card", () => {
  it.each([undefined, "card_failed"])("keeps the confirmed date when card state is %s", async (card_state) => {
    const calls = open({ ...confirmedBooking, card_state });
    await screen.findByRole("button", { name: card_state ? "Try saving your card again" : "Save my card with Stripe" });
    expect(screen.getByText("Your visit is confirmed for January 16, 2099. You’ll pay $0 today.")).toBeInTheDocument();
    expect(screen.getByText("Confirmed visit")).toBeInTheDocument();
    expect(screen.getByText("Confirmed", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText(/isn.t confirmed|Awaiting confirmation|We’ll email you if we can confirm/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Card saved/)).not.toBeInTheDocument();
    expect(screen.queryByText("January 15, 2099", { exact: true })).not.toBeInTheDocument();
    expect(calls).toHaveBeenCalledTimes(1);
    expect(calls.mock.calls[0][1]?.method).toBeUndefined();
  });

  it("does not relabel a confirmed legacy visit as awaiting when its confirmed date is absent", async () => {
    open({ ...confirmedBooking, confirmed_date: "" });
    await screen.findByRole("button", { name: "Save my card with Stripe" });
    expect(screen.getByText("Your visit is confirmed. You’ll pay $0 today.")).toBeInTheDocument();
    expect(screen.getByText(/Date details unavailable/)).toBeInTheDocument();
    expect(screen.getByText("Confirmed", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText(/Awaiting confirmation|isn.t confirmed|January 15, 2099/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Card saved/)).not.toBeInTheDocument();
  });

  it("still requires an explicit choice when the confirmed visit has an unchosen card", async () => {
    const calls = open({ ...confirmedBooking, has_card: "1", card_brand: "visa", card_last4: "4242" });
    await screen.findByRole("heading", { name: "Use your card on file?" });
    expect(screen.getByText("Your visit is confirmed for January 16, 2099. You’ll pay $0 today.")).toBeInTheDocument();
    expect(screen.queryByText(/Card saved/)).not.toBeInTheDocument();
    expect(calls).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Use this card for this booking" }));
    expect(await screen.findByText("Card saved. $0 charged today.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Your visit is confirmed" })).toBeInTheDocument();
    expect(calls).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(calls.mock.calls[1][1]?.body)).action).toBe("confirm_card");
    expect(calls.mock.calls.every(([url]) => !url.includes("create-checkout-session"))).toBe(true);
  });

  it.each([
    ["cancelled", "This visit is cancelled"],
    ["date_declined", "Your requested date isn't available"],
  ])("gives %s precedence over stale confirmation fields", async (visit_state, heading) => {
    open({ ...confirmedBooking, visit_state });
    expect(await screen.findByRole("heading", { name: heading })).toBeInTheDocument();
    expect(screen.queryByText(/Your visit is confirmed/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save my card with Stripe" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Card saved/)).not.toBeInTheDocument();
  });
});
