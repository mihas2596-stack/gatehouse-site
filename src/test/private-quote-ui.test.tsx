import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import Quote from "@/pages/Quote";
import { fillVisitDetails } from "./quote-form";

vi.mock("@/components/SEO", () => ({ default: () => null }));

const token = "test_invitation_" + "a".repeat(100);
const promo = "12ABC4567890";
const quote = {
  amount_cents: 43350, exp: Date.now() + 72 * 3600000, has_promo: true, zip: "30518", bedrooms: 5,
  full_baths: 3, half_baths: 1, windows: 23, basement: true, laundry: true, garage: true, pets: true,
};
const response = (data: object, status = 200) => new Response(JSON.stringify(data), { status });
const accepted = { ok: true, server_first: "250", bt: "fake-booking-ticket", created: true };
const events: Record<string, unknown>[] = [];
function Next() {
  const current = useLocation();
  return <p>Card step {JSON.stringify(current.state)}</p>;
}
function open(options: { fixed?: boolean; unavailable?: boolean; mismatch?: boolean; invalid?: boolean } = {}) {
  events.length = 0;
  vi.stubGlobal("Termly", { getConsentState: () => ({ analytics: true }) });
  vi.stubGlobal("dataLayer", events);
  const calls: Record<string, unknown>[] = [];
  const path = "/quote?service=standard&frequency=every2weeks&tp=no#invite=" + token;
  window.history.replaceState(null, "", path);
  let failed = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe("/api/send-contact-email");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (options.unavailable && !failed) { failed = true; throw new Error("offline"); }
    if (body.action === "preview_invite") {
      if (options.invalid || (body.promo_code && body.promo_code !== promo)) return response({ ok: false, error: "invalid_invitation" }, 400);
      const preview = { ...quote, has_promo: !options.fixed, ...(body.promo_code ? { promo_amount_cents: 25000 } : {}) };
      return response({ ok: true, quote: preview });
    }
    return response({ ...accepted, server_first: options.mismatch ? "251" : options.fixed ? "433.5" : "250" });
  }));
  render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/quote" element={<Quote />} />
    <Route path="/thank-you" element={<Next />} />
  </Routes></MemoryRouter>);
  return calls;
}
function consent() {
  fireEvent.click(screen.getByLabelText(/I agree to photos/));
  fireEvent.click(screen.getByLabelText(/I agree to the Terms/));
}
function send() {
  fillVisitDetails({ includePhone: false });
  consent();
  fireEvent.click(screen.getByRole("button", { name: "Send request" }));
}
function continueToCard() {
  fireEvent.click(screen.getByRole("button", { name: "Continue to card" }));
}
function cannotBook() {
  expect(screen.queryByRole("button", { name: "Send request" })).toBeNull();
  const submit = screen.queryByRole("button", { name: "Send request & save card" });
  if (submit) expect(submit).toBeDisabled();
  expect(screen.queryByText(/Card step/)).toBeNull();
}
function apply(value: string) {
  fireEvent.change(screen.getByLabelText("Promo code"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  sessionStorage.removeItem("gh_request_id");
});

it("requires a verified code and submits only locked deep-clean inputs and the verified total", async () => {
  const draft = JSON.stringify({ savedAt: Date.now(), bedrooms: 1, zip: "30024", contact: { email: "other@example.test", phone: "5555550100" } });
  sessionStorage.setItem("gh_quote_draft_v1", draft);
  sessionStorage.setItem("gh_request_id", "public-request");
  const calls = open();
  expect(await screen.findByText("$433.50")).toBeInTheDocument();
  expect(window.location.hash).toBe("#invite");
  expect(screen.queryByText("$250")).toBeNull();
  expect(screen.getByText(/23 interior windows with blinds/)).toBeVisible();
  expect(screen.getByText(/Inside the oven, fridge, microwave and cabinets/)).toBeVisible();
  for (const text of [/Finished basement/, /Laundry room/, /Garage/, /Extra pet hair removal/]) expect(screen.getByText(text)).toBeVisible();
  expect(screen.getByLabelText("Email *")).toHaveValue("");
  expect(screen.queryByLabelText(/Phone|ZIP code|Bedrooms|Text updates/)).toBeNull();
  expect(screen.queryByText("Back to price")).toBeNull();
  expect(screen.queryByLabelText("Promo code")).toBeNull();
  expect(screen.queryByLabelText(/I agree to photos/)).toBeNull();
  expect(screen.queryByLabelText(/I agree to the Terms/)).toBeNull();
  cannotBook();
  fillVisitDetails({ includePhone: false });
  continueToCard();
  expect(await screen.findByRole("heading", { name: "Save a card" })).toBeVisible();
  expect(screen.getByLabelText("Promo code")).toBeVisible();
  expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
  cannotBook();
  expect(calls).toHaveLength(1);
  apply("invalid");
  expect(await screen.findByText(/Check the code from Gatehouse/)).toBeVisible();
  cannotBook();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual({ action: "preview_invite", invite: token, promo_code: "invalid" });
  expect(screen.queryByText("$250")).toBeNull();
  apply(promo);
  expect(await screen.findByText("$250")).toBeVisible();
  expect(screen.getByText("−$183.50")).toBeVisible();
  expect(screen.getByText("$0 due today")).toBeVisible();
  expect(screen.getByText("Your price:").parentElement).toHaveTextContent("$250 one-time");
  expect(screen.getByText(/Quoted \$433.50 · Promo applied/)).toHaveTextContent("$183.50 off");
  expect(calls).toHaveLength(3);
  consent();
  fireEvent.click(screen.getByRole("button", { name: "Send request & save card" }));
  const next = await screen.findByText(/Card step/);
  expect(next.textContent).toContain('"first":250');
  expect(next.textContent).toContain('"originalCents":43350');
  expect(next.textContent).toContain('"autostartCard":true');
  expect(next.textContent).not.toContain(token);
  expect(next.textContent).not.toContain(promo);
  expect(calls).toHaveLength(4);
  expect(calls[0]).toEqual({ action: "preview_invite", invite: token });
  expect(calls[2]).toEqual({ action: "preview_invite", invite: token, promo_code: promo });
  expect(calls[3]).toMatchObject({
    invite: token, promo_code: promo, zip: "30518", reviewed_price_cents: 25000,
    terms_consent: true, photo_consent: true, email: "test@example.com",
    service_key: "deep", frequency: "onetime", bedrooms: "5", full_baths: "3", half_baths: "1",
    addons: { insideOven: true, insideFridge: true, insideCabinets: true, interiorWindows: 23, pets: true },
  });
  expect(calls[3].message).toContain("Agreed total $250 (one visit)");
  expect(calls[3].message).not.toContain(promo);
  expect(calls[3].message).not.toContain(token);
  for (const key of ["phone", "sms_version", "sms_consent", "test_token", "attribution", "extra_zones"]) expect(calls[3]).not.toHaveProperty(key);
  expect(sessionStorage.getItem("gh_quote_draft_v1")).toBe(draft);
  expect(sessionStorage.getItem("gh_request_id")).toBe("public-request");
  expect(JSON.stringify(sessionStorage)).not.toContain(token);
  expect(JSON.stringify(sessionStorage)).not.toContain(promo);
  expect(events).toHaveLength(0);
});

it("validates the visit before exposing a promo and preserves details but clears consent on edit", async () => {
  const calls = open();
  await screen.findByLabelText("Email *");
  continueToCard();
  expect(screen.getByLabelText("Preferred date *")).toHaveAttribute("aria-invalid", "true");
  expect(screen.queryByLabelText("Promo code")).toBeNull();
  expect(calls).toHaveLength(1);
  fillVisitDetails({ includePhone: false });
  continueToCard();
  await screen.findByLabelText("Promo code");
  apply(promo);
  await screen.findByText("$250");
  consent();
  expect(screen.getByLabelText(/I agree to photos/)).toBeChecked();
  expect(screen.getByLabelText(/I agree to the Terms/)).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Edit visit details" }));
  expect(await screen.findByLabelText("Email *")).toHaveValue("test@example.com");
  expect(screen.getByLabelText("Preferred date *")).toHaveValue("2099-12-01");
  expect(screen.getByLabelText("Street address *")).toHaveValue("123 Test Street");
  expect(screen.getByLabelText("Your name *")).toHaveValue("Test Person");
  expect(screen.queryByLabelText("Promo code")).toBeNull();
  expect(screen.queryByLabelText(/I agree to the Terms/)).toBeNull();
  fireEvent.change(screen.getByLabelText("Street address *"), { target: { value: "124 Test Street" } });
  continueToCard();
  expect(await screen.findByRole("heading", { name: "Save a card" })).toBeVisible();
  expect(screen.getByText("$250")).toBeVisible();
  expect(screen.queryByLabelText("Promo code")).toBeNull();
  expect(await screen.findByLabelText(/I agree to photos/)).not.toBeChecked();
  expect(screen.getByLabelText(/I agree to the Terms/)).not.toBeChecked();
  const submit = screen.getByRole("button", { name: "Send request & save card" });
  fireEvent.click(submit);
  expect(calls.every(body => body.action === "preview_invite")).toBe(true);
  consent();
  fireEvent.click(submit);
  await screen.findByText(/Card step/);
  const sent = calls.filter(body => !body.action);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ address: expect.stringContaining("124 Test Street"), reviewed_price_cents: 25000 });
});

it("accepts a fixed-price invitation without asking for a promo code", async () => {
  const calls = open({ fixed: true });
  await screen.findByLabelText("Email *");
  expect(screen.queryByLabelText("Promo code")).toBeNull();
  expect(screen.queryByRole("button", { name: "Continue to card" })).toBeNull();
  send();
  const receipt = await screen.findByText(/Card step/);
  expect(receipt.textContent).toContain('"first":433.5');
  expect(receipt.textContent).not.toContain('"autostartCard":true');
  expect(calls[1]).toMatchObject({ invite: token, reviewed_price_cents: 43350 });
  expect(calls[1]).not.toHaveProperty("promo_code");
});

it("refuses expired links without opening a public calculator", async () => {
  const calls = open({ invalid: true });
  expect(await screen.findByText(/private link is incomplete or expired/)).toBeVisible();
  expect(screen.queryByLabelText(/ZIP code/)).toBeNull();
  expect(screen.queryByLabelText("Email *")).toBeNull();
  expect(calls).toHaveLength(1);
});

it("retries an interrupted preview and stops a price mismatch before the card step", async () => {
  open({ fixed: true, unavailable: true, mismatch: true });
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByLabelText("Email *");
  send();
  await waitFor(() => expect(screen.getByText(/couldn’t verify the quoted total/)).toBeVisible());
  expect(screen.queryByText(/Card step/)).toBeNull();
});
