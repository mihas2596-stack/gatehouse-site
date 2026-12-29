import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import SaveCard from "@/pages/SaveCard";
import ThankYou from "@/pages/ThankYou";

vi.mock("@/components/SEO", () => ({ default: () => null }));
const analyticsWindow = window as Window & { Termly?: { getConsentState: () => { analytics: boolean } }; dataLayer?: Record<string, unknown>[] };
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); delete analyticsWindow.Termly; delete analyticsWindow.dataLayer; });
const card = { first: "184", service: "Standard", date: "2026-11-16", has_card: "1", card_brand: "visa", card_last4: "4242" };

describe("additional audit acceptance criteria — intended behavior", () => {
  it("a returning customer's unconfirmed card is a choice on /save-card", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ ok: true, booking: card }) }));
    render(<MemoryRouter initialEntries={["/save-card?bt=audit-token"]}><SaveCard /></MemoryRouter>);
    await screen.findByRole("heading", { name: /Choose a card for this visit/ });
    // 16.11 item 6: the identified card is named, never confirmed blind.
    expect(screen.queryByRole("button", { name: /Use Visa ending in ••••4242 for this booking/ })).not.toBeNull();
  });
  it.each([
    { path: "/save-card", Page: SaveCard },
    { path: "/thank-you", Page: ThankYou },
  ])("offers one card entry action when the saved cards cannot be identified at $path", async ({ path, Page }) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      ok: true, booking: { first: "184", has_card: "1", card_state: "card_confirmation_required" },
    }) }));
    render(<MemoryRouter initialEntries={[path + "?bt=audit-token"]}><Page /></MemoryRouter>);
    expect(await screen.findByRole("button", { name: /^Add a card$/ })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /add a different card|use selected card/i })).not.toBeInTheDocument();
  });
  it("the Change card destination allows a different card for a confirmed visit", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ ok: true, booking: { ...card, card_confirmed: "1", booking_confirmed: "1", confirmed_date: "2026-11-16", confirmed_window: "morning" } }) }));
    render(<MemoryRouter initialEntries={["/save-card?bt=audit-token"]}><SaveCard /></MemoryRouter>);
    await screen.findByRole("heading", { name: "Card saved" });
    expect(screen.getByText(/Card: saved ✓ · Visit: confirmed for November 16, 2026/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add.*card|Change.*card|different card/i })).not.toBeNull();
  });
  it.each([
    { path: "/save-card?bt=audit-token&saved=1&session_id=cs_test_audit", Page: SaveCard },
    { path: "/save-card?bt=audit-token", Page: SaveCard },
    { path: "/thank-you?bt=audit-token", Page: ThankYou },
  ])("offers the existing date picker after card save at $path", async ({ path, Page }) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({
      ok: true, verified: true, status: "saved", booking: { ...card, card_confirmed: "1", visit_state: "date_declined" },
    }) }));
    render(<MemoryRouter initialEntries={[path]}><Page /></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "Your requested date isn't available" })).toBeVisible();
    expect(screen.getByText("Card saved. $0 charged today.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Choose a new date" })).toHaveAttribute("href", "/visit?bt=audit-token#choose-date");
    expect(screen.queryByText(/No action needed|awaiting confirmation/i)).not.toBeInTheDocument();
  });
  it.each(["", "&bt=standalone-setup-token"])("a standalone card save offers a quote, including the actual tokenized Stripe return %s", async (token) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ ok: true, verified: true, status: "saved", booking: token ? { request_received: "0", has_card: "1", card_confirmed: "1" } : null }) }));
    render(<MemoryRouter initialEntries={["/save-card?saved=1&session_id=cs_test_audit" + token]}><SaveCard /></MemoryRouter>);
    await screen.findByRole("heading", { name: "Card saved" });
    expect(screen.queryByRole("link", { name: "Your visit" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Cleaning request received" })).toBeNull();
    expect(screen.getByRole("link", { name: "See price & request a cleaning" }).getAttribute("href")).toBe("/quote");
  });
  it("lets a customer retry card entry after Stripe reports a failed setup", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ ok: true, verified: false, status: "failed", booking: null }) }));
    render(<MemoryRouter initialEntries={["/save-card?saved=1&session_id=cs_test_audit"]}><SaveCard /></MemoryRouter>);
    const retry = await screen.findByRole("button", { name: "Try card entry again" });
    expect(screen.getByText(/Saving a card is free/)).toBeVisible();
    fireEvent.click(retry);
    expect(screen.getByRole("button", { name: "Add card" })).toBeInTheDocument();
  });
  it("a failed status request is an unknown state, rather than a claim that another card entry is needed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    render(<MemoryRouter initialEntries={[{ pathname: "/thank-you", state: { submitted: true, kind: "booking", bt: "audit-token" } }]}><ThankYou /></MemoryRouter>);
    await screen.findByRole("heading", { name: /verify your card status/ });
    expect(screen.queryByRole("button", { name: /Check again|Retry status/i })).not.toBeNull();
  });
});

describe("visit cancelled during card setup", () => {
  const cancelledResponse = {
    ok: false,
    status: 409,
    json: async () => ({
      ok: false, error: "visit_cancelled", status: "failed",
      booking: { ...card, visit_state: "requested" },
    }),
  };

  it("shows the cancellation if the visit was cancelled during the Stripe return", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(cancelledResponse));
    render(<MemoryRouter initialEntries={["/save-card?bt=audit-token&saved=1&session_id=cs_test_audit"]}><SaveCard /></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "This visit is cancelled" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Your visit" })).toHaveAttribute("href", "/visit?bt=audit-token");
    expect(screen.queryByRole("button", { name: "Check again" })).not.toBeInTheDocument();
  });

  it.each([
    { path: "/save-card", Page: SaveCard, booking: card, button: "Use Visa ending in ••••4242 for this booking" },
    { path: "/thank-you", Page: ThankYou, booking: card, button: "Use this card for this booking" },
    { path: "/save-card", Page: SaveCard, booking: { first: "184" }, button: "Add card" },
    { path: "/thank-you", Page: ThankYou, booking: { first: "184" }, button: "Save my card with Stripe" },
  ])("shows the cancellation when $button is clicked at $path", async ({ path, Page, booking, button }) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, booking }) })
      .mockResolvedValueOnce(cancelledResponse);
    vi.stubGlobal("fetch", fetchMock);
    render(<MemoryRouter initialEntries={[path + "?bt=audit-token"]}><Page /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    expect(await screen.findByRole("heading", { name: "This visit is cancelled" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Your visit" })).toHaveAttribute("href", "/visit?bt=audit-token");
    expect(screen.queryByRole("button", { name: button })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});


describe("card-saved conversion classification", () => {
  it.each([
    { classification: "0", evidence: {}, expected: false },
    { classification: undefined, evidence: {}, expected: false },
    { classification: "1", evidence: {}, expected: true },
    { classification: undefined, evidence: { service: "Standard", first: "184" }, expected: true },
  ])("tracks only a verified cleaning request: $classification / $expected", async ({ classification, evidence, expected }) => {
    analyticsWindow.Termly = { getConsentState: () => ({ analytics: true }) };
    const bt = `private-classification-${classification}-${expected}`;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      ok: true, verified: true, status: "saved", booking: { request_received: classification, ...evidence, has_card: "1", card_confirmed: "1" },
    }) }));
    render(<MemoryRouter initialEntries={[`/save-card?saved=1&session_id=cs_live_fixture&bt=${bt}`]}><SaveCard /></MemoryRouter>);
    await screen.findByRole("heading", { name: expected ? "Cleaning request received" : "Card saved" });
    expect(analyticsWindow.dataLayer ?? []).toEqual(expected ? [{ event: "gh_card_saved", form_type: "quote" }] : []);
    expect(JSON.stringify(analyticsWindow.dataLayer ?? [])).not.toMatch(/private-classification|cs_live_fixture/);
    expect(sessionStorage.getItem("gh_funnel_emitted") ?? "").not.toContain(bt);
    if (!expected) expect(screen.queryByRole("link", { name: "Your visit" })).not.toBeInTheDocument();
  });

  it("shows a verified test receipt without counting it as a booking conversion", async () => {
    analyticsWindow.Termly = { getConsentState: () => ({ analytics: true }) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      ok: true, verified: true, status: "saved", booking: { request_received: "1", has_card: "1", card_confirmed: "1" },
    }) }));
    render(<MemoryRouter initialEntries={["/save-card?saved=1&session_id=cs_test_fixture&bt=fixture-test"]}><SaveCard /></MemoryRouter>);
    await screen.findByRole("heading", { name: "Cleaning request received" });
    expect(analyticsWindow.dataLayer ?? []).toEqual([]);
  });

  it("does not turn explicit standalone card confirmation into a quote conversion", async () => {
    analyticsWindow.Termly = { getConsentState: () => ({ analytics: true }) };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, booking: { request_received: "0", has_card: "1", card_brand: "visa", card_last4: "4242" } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, card_brand: "visa", card_last4: "4242" }) }));
    render(<MemoryRouter initialEntries={["/save-card?bt=standalone-choice-fixture"]}><SaveCard /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Use Visa ending in ••••4242 for this booking" }));
    await screen.findByRole("heading", { name: "Card saved" });
    expect(analyticsWindow.dataLayer ?? []).toEqual([]);
    expect(screen.getByRole("link", { name: "See price & request a cleaning" })).toBeInTheDocument();
  });
});
