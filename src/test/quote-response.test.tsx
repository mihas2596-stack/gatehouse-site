import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import Quote from "@/pages/Quote";
import { fillVisitDetails } from "./quote-form";
import ThankYou from "@/pages/ThankYou";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.removeItem("gh_last_bt");
});

function request(beds: number, response: object, ok = true) {
  const fetchMock = vi.fn(async () => ({ ok, json: async () => response }));
  vi.stubGlobal("fetch", fetchMock);
  Element.prototype.scrollIntoView = vi.fn();
  render(<MemoryRouter initialEntries={["/quote"]}><Routes>
    <Route path="/quote" element={<Quote />} />
    <Route path="/thank-you" element={<ThankYou />} />
  </Routes></MemoryRouter>);
  fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
  fireEvent.change(screen.getByLabelText("Bedrooms"), { target: { value: String(beds) } });
  fireEvent.click(screen.getByRole("button", { name: beds > 5 ? "Continue to custom quote" : "Choose a date" }));
  fillVisitDetails({ includePhone: beds <= 5 });
  fireEvent.click(screen.getByLabelText(/I agree to photos/));
  fireEvent.click(screen.getByLabelText(/I agree to the Terms/));
  fireEvent.click(screen.getByRole("button", { name: beds > 5 ? "Request my custom quote" : "Send request" }));
  return fetchMock;
}

it("completes an unpriced request without fetching a payment status or restoring an unrelated visit", async () => {
  const events: Record<string, unknown>[] = [];
  vi.stubGlobal("Termly", { getConsentState: () => ({ analytics: true }) });
  vi.stubGlobal("dataLayer", events);
  sessionStorage.setItem("gh_last_bt", "older-booking");
  const fetchMock = request(6, { ok: true, created: true, needs_custom_quote: true, bt: "custom-quote" });
  expect(events).not.toContainEqual(expect.objectContaining({ event: "gh_lead_submit" }));
  expect(await screen.findByRole("heading", { name: "Custom quote requested" })).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(events.filter(event => event.event === "gh_lead_submit")).toEqual([expect.objectContaining({ form_type: "custom_quote" })]);
  expect(screen.queryByRole("button", { name: /Stripe/ })).toBeNull();
});

it("continues an idempotent replay without counting the request as a new lead", async () => {
  const events: Record<string, unknown>[] = [];
  vi.stubGlobal("Termly", { getConsentState: () => ({ analytics: true }) });
  vi.stubGlobal("dataLayer", events);
  request(6, { ok: true, created: false, needs_custom_quote: true, bt: "replayed-booking" });
  expect(await screen.findByRole("heading", { name: "Custom quote requested" })).toBeInTheDocument();
  expect(events).not.toContainEqual(expect.objectContaining({ event: "gh_lead_submit" }));
});

it("gives the owner contact when an earlier duplicate confirmation could not be sent", async () => {
  const events: Record<string, unknown>[] = [];
  vi.stubGlobal("Termly", { getConsentState: () => ({ analytics: true }) });
  vi.stubGlobal("dataLayer", events);
  sessionStorage.setItem("gh_last_bt", "older-booking");
  const fetchMock = request(3, { ok: true, created: false, duplicate: true, customerEmailSent: false });
  expect(await screen.findByRole("heading", { name: "We already have your request" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Email Gatehouse" })).toHaveAttribute("href", "mailto:hello@gatehousehomecleaning.com");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(events).not.toContainEqual(expect.objectContaining({ event: "gh_lead_submit" }));
});

it("brings a server-rejected date back onto the editable page", async () => {
  const events: Record<string, unknown>[] = [];
  vi.stubGlobal("Termly", { getConsentState: () => ({ analytics: true }) });
  vi.stubGlobal("dataLayer", events);
  request(3, { ok: false, errors: { date: "Please choose a later date." } }, false);
  expect(await screen.findByRole("heading", { name: "Your visit" })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByLabelText("Preferred date *")).toHaveAttribute("aria-invalid", "true"));
  expect(screen.getByLabelText("Preferred date *")).toHaveFocus();
  expect(screen.getByLabelText("Preferred date *")).toHaveAccessibleDescription(/Please choose a later date/);
  expect(events).not.toContainEqual(expect.objectContaining({ event: "gh_lead_submit" }));
});

it("does not count a server-classified test request even with an unmarked public URL", async () => {
  const events: Record<string, unknown>[] = [];
  vi.stubGlobal("Termly", { getConsentState: () => ({ analytics: true }) });
  vi.stubGlobal("dataLayer", events);
  request(6, { ok: true, created: true, needs_custom_quote: true, test_traffic: true });
  expect(await screen.findByRole("heading", { name: "Custom quote requested" })).toBeVisible();
  expect(events).not.toContainEqual(expect.objectContaining({ event: "gh_lead_submit" }));
});
