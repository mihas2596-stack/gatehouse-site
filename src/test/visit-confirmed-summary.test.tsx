import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Visit from "@/pages/Visit";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });

const profile = { name: "Taylor Morgan", photo: "/cleaner-taylor-fixture.jpg", phone: "(770) 555-0111" };
const confirmed = {
  ok: true, state: "confirmed", entry_available: true,
  booking: { service: "Standard", requested_date: "2099-11-30", confirmed_date: "2099-12-01", window: "midday", first: "$189" },
  cleaner: profile,
  entry: { available: true, method: "home", note: "", has_secret: false, expires_at: null },
};

function open(data: object) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => data }));
  return render(<MemoryRouter initialEntries={["/visit?bt=confirmed-summary-fixture"]}><Visit /></MemoryRouter>);
}

describe("confirmed visit summary", () => {
  it("puts the agreed date, Atlanta arrival window and real cleaner immediately after the title and before entry", async () => {
    open(confirmed);
    const heading = await screen.findByRole("heading", { level: 1, name: "Visit confirmed" });
    const summary = screen.getByRole("region", { name: "Confirmed visit details" });
    expect(heading.nextElementSibling).toBe(summary);
    const entry = screen.getByRole("region", { name: "Home entry" });
    expect(summary.compareDocumentPosition(entry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(summary).getByText("Visit date (confirmed)")).toBeVisible();
    expect(within(summary).getByText("Arrival window (Atlanta time)")).toBeVisible();
    expect(within(summary).getByText("Dec 1, 2099")).toBeVisible();
    expect(within(summary).getByText("11 AM–2 PM ET")).toBeVisible();
    expect(within(summary).getByText(profile.name, { exact: true })).toBeVisible();
    expect(screen.getAllByText("Dec 1, 2099", { exact: true })).toHaveLength(1);
    expect(screen.getAllByText("11 AM–2 PM ET", { exact: true })).toHaveLength(1);
    expect(screen.getAllByText(profile.name, { exact: true })).toHaveLength(1);
    expect(summary.querySelector("img")).toHaveAttribute("src", profile.photo);
    const phoneLink = summary.querySelector('a[href="tel:7705550111"]');
    expect(phoneLink).toBeVisible();
    expect(phoneLink).toHaveTextContent(profile.name);
  });

  it.each([null, { ...profile, name: "" }])("shows an honest assignment-pending state without an invented profile: %s", async (cleaner) => {
    open({ ...confirmed, cleaner });
    const summary = await screen.findByRole("region", { name: "Confirmed visit details" });
    expect(within(summary).getByText("Cleaner assignment pending")).toBeVisible();
    expect(summary.querySelector("img")).toBeNull();
    expect(summary.querySelector('a[href^="tel:"]')).toBeNull();
    expect(within(summary).queryByText(profile.name)).not.toBeInTheDocument();
    expect(within(summary).getByText("Dec 1, 2099")).toBeVisible();
    expect(within(summary).getByText("11 AM–2 PM ET")).toBeVisible();
  });

  it("keeps the requested state and existing requested-date details before confirmation", async () => {
    open({ ...confirmed, state: "awaiting_confirmation", cleaner: null, entry_available: false,
      booking: { service: "Standard", requested_date: "2099-11-30", window: "midday", first: "$189" } });
    await screen.findByRole("heading", { level: 1, name: "Requested — not confirmed yet" });
    expect(screen.queryByRole("region", { name: "Confirmed visit details" })).not.toBeInTheDocument();
    expect(screen.getByText("Requested date — not confirmed yet")).toBeInTheDocument();
    expect(screen.getByText("Nov 30, 2099")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Home entry" })).not.toBeInTheDocument();
  });
});
