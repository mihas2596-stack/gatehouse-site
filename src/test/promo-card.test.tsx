import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import ThankYou from "@/pages/ThankYou";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });

function start(booking: object, reload = false) {
  const state = { submitted: true, justSubmitted: true, autostartCard: true, bt: "v2.synthetic",
    kind: "booking", recap: { originalCents: 51000 }, plan: { first: 270, frequency: "onetime" } };
  const fetcher = vi.fn(async (url: string) => {
    if (url === "/api/create-checkout-session") return new Response('{"ok":false}', {status: 503});
    return new Response(JSON.stringify({ ok: true, booking }));
  });
  vi.stubGlobal("fetch", fetcher);
  render(<MemoryRouter initialEntries={reload ? [{ pathname: "/thank-you", state }] : ["/quote"]}><Routes>
    <Route path="/quote" element={<Link to="/thank-you" state={state}>Send request &amp; save card</Link>} />
    <Route path="/thank-you" element={<ThankYou />} />
  </Routes></MemoryRouter>);
  if (!reload) fireEvent.click(screen.getByRole("link"));
  return () => fetcher.mock.calls.filter(([url]) => url === "/api/create-checkout-session").length;
}

it("opens Stripe once after the verified promo action and offers manual recovery after a failure", async () => {
  const opens = start({ first: "270.00" });
  await screen.findByText(/Something went wrong opening the secure card page/);
  expect(opens()).toBe(1);
  expect(screen.getByText(/\$510 original quote · \$240 off/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Save my card with Stripe" })).toBeEnabled();
});
it("never opens Stripe again just because the customer reloads", async () => {
  const opens = start({ first: "270" }, true);
  await screen.findByRole("button", { name: "Save my card with Stripe" });
  expect(opens()).toBe(0);
});
it("requires an explicit saved-card selection even with a promo", async () => {
  const opens = start({ first: "270", has_card: "1", card_last4: "4242", card_brand:"visa" });
  await screen.findByRole("button", { name: "Use this card for this booking" });
  expect(opens()).toBe(0);
});
it("holds the card step if the status no longer matches the accepted total", async () => {
  const opens = start({ first: "510.00" });
  await screen.findByRole("heading", {name: /check your promo price/});
  expect(screen.queryByRole("button", {name:"Save my card with Stripe"})).toBeNull();
  expect(opens()).toBe(0);
});
