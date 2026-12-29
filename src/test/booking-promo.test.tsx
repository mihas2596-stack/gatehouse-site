import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import Quote from "@/pages/Quote";
import ThankYou from "@/pages/ThankYou";
import { fillVisitDetails } from "./quote-form";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });

const code = "GHJKLMNP23456789";
const preview = (amount_cents = 30000) => ({ ok: true, amount_cents, expires_at: Date.now() + 3600000 });
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const button = (name: string) => screen.getByRole("button", { name });
const enter = () => fireEvent.change(screen.getByLabelText(/Promo code/), { target: { value: code } });
const submit = "Send request & save card";
function details(url = "/quote?service=deep") {
  Element.prototype.scrollIntoView = vi.fn();
  render(<MemoryRouter initialEntries={[url]}><Routes>
    <Route path="/quote" element={<Quote />} />
    <Route path="/thank-you" element={<ThankYou />} />
  </Routes></MemoryRouter>);
  if (!screen.queryByLabelText(/Promo code/)) {
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    fireEvent.click(button("Choose a date"));
  }
  fillVisitDetails();
  fireEvent.click(screen.getByLabelText(/I agree to photos/));
  fireEvent.click(screen.getByLabelText(/I agree to the Terms/));
}
async function apply() {
  enter();
  expect(button("Send request")).toBeDisabled();
  fireEvent.click(button("Apply"));
  await screen.findByText(/Promo applied/);
}

it("puts a verified total next to the card action on the normal form and requests setup once", async () => {
  const calls = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("card-status")) return reply({ ok: true, booking: { first: "300.00" } });
    if (url.includes("create-checkout")) return reply({ ok: false }, 503);
    if (JSON.parse(String(init?.body)).action === "preview_promo") return reply(preview());
    return reply({ ok: true, created: true, server_first: "300", bt: "v2.fixture" });
  });
  vi.stubGlobal("fetch", calls);
  details();
  await apply();
  expect(calls).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(calls.mock.calls[0][1]?.body))).toEqual({ action: "preview_promo", price_cents: 32900, promo_code: code });
  expect(screen.getByText("Your total: $300")).toBeVisible();
  expect(screen.getByRole("region", { name: "How payment works" })).toHaveTextContent("$0 charged today");
  expect(JSON.stringify(sessionStorage)).not.toContain(code);
  fireEvent.click(button(submit));
  await screen.findByText(/Something went wrong opening the secure card page/);
  const body = JSON.parse(String(calls.mock.calls[1][1]?.body));
  expect(body).toMatchObject({ promo_code: code, reviewed_price_cents: 30000, price: "300", source: "quote" });
  expect(body).not.toHaveProperty("invite");
  expect(body.message).not.toContain(code);
  expect(calls.mock.calls.filter(([url]) => url.includes("create-checkout"))).toHaveLength(1);
  expect(screen.getByText(/\$329 original quote · \$29 off/)).toBeVisible();
});

it("prevents full-price submission after offline, invalid or higher quotes until explicit removal", async () => {
  const calls = vi.fn().mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(reply(preview(40000)))
    .mockResolvedValueOnce(reply({ errors: { promo_code: "Already used." } }, 409));
  vi.stubGlobal("fetch", calls);
  details();
  enter();
  for (let i = 0; i < 3; i++) {
    fireEvent.click(button("Apply"));
    await waitFor(() => expect(button("Apply")).toBeEnabled());
    expect(button("Send request")).toBeDisabled();
    fireEvent.submit(document.getElementById("booking-request")!);
  }
  expect(screen.getByText("Already used.")).toBeVisible();
  expect(calls).toHaveBeenCalledTimes(3);
  fireEvent.click(button("Remove code"));
  expect(button("Send request")).toBeEnabled();
});

it("holds on a race at submit without losing the customer's details", async () => {
  const calls = vi.fn().mockResolvedValueOnce(reply(preview()))
    .mockResolvedValueOnce(reply({ errors: { promo_code: "This code has already been used." } }, 409));
  vi.stubGlobal("fetch", calls);
  details();
  await apply();
  fireEvent.click(button(submit));
  await screen.findByText("This code has already been used.");
  expect(screen.getByLabelText("Your name *")).toHaveValue("Test Person");
  expect(button("Send request")).toBeDisabled();
  expect(calls).toHaveBeenCalledTimes(2);
});

it("never opens Stripe when an accepted request returns a different amount", async () => {
  const calls = vi.fn().mockResolvedValueOnce(reply(preview()))
    .mockResolvedValueOnce(reply({ ok: true, server_first: "329", bt: "v2.fixture" }));
  vi.stubGlobal("fetch", calls);
  details();
  await apply();
  fireEvent.click(button(submit));
  await screen.findByText(/couldn’t verify your promo price/);
  expect(calls).toHaveBeenCalledTimes(2);
});

it("keeps the regular recurring price visible and requires re-entry on reload", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => reply(preview(12550))));
  details("/quote?frequency=every2weeks");
  await apply();
  expect(screen.getAllByText(/First visit \$125.50, then \$189 per visit, every other week/).length).toBeGreaterThan(0);
  expect(button(submit)).toBeEnabled();
  const key = Object.keys(sessionStorage).find(k => k.startsWith("gh_quote_draft_v1:entry:"))!;
  expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({ promoExpected: true });
  expect(sessionStorage.getItem(key)).not.toContain(code);
  sessionStorage.setItem("gh_quote_draft_v1", sessionStorage.getItem(key)!);
  cleanup();
  details("/quote");
  expect(screen.getByText(/Re-enter your code/)).toBeVisible();
  expect(button("Send request")).toBeDisabled();
  await apply();
  expect(button(submit)).toBeEnabled();
});

it("keeps the total on Back and requires re-application after editing the cleaning", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => reply(preview())));
  details();
  await apply();
  fireEvent.click(button("Back to price"));
  expect(screen.getByText("Promo applied to this visit")).toBeVisible();
  expect(screen.getByText("$300")).toBeVisible();
  fireEvent.change(screen.getByLabelText("Bedrooms"), { target: { value: "4" } });
  fireEvent.click(button("Choose a date"));
  expect(screen.getByText(/Your cleaning details changed/)).toBeVisible();
  expect(button("Send request")).toBeDisabled();
  fireEvent.click(button("Apply"));
  expect(await screen.findByText("Your total: $300")).toBeVisible();
});
