import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Visit from "@/pages/Visit";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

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
  const team = { ...profile, name: "Taylor Morgan & Alex Lee", lead_name: profile.name };

  it("shows both cleaners, the entry assignment and email-only entry without SMS or phone instructions", async () => {
    const { container } = open({ ...confirmed, email_only: true, cleaner: team });
    const summary = await screen.findByRole("region", { name: "Confirmed visit details" });
    expect(within(summary).getByText(team.name)).toBeVisible();
    expect(within(summary).getByText(/Taylor Morgan will take care of entry and lock-up if needed/)).toBeVisible();
    const entry = screen.getByRole("region", { name: "Home entry" });
    expect(within(entry).getByText(/Come back here on your visit day to confirm access/)).toBeVisible();
    expect(within(entry).queryByRole("button", { name: "Confirm access for today" })).toBeNull();
    expect(within(entry).getByRole("link", { name: "email Gatehouse" })).toHaveAttribute("href", "mailto:hello@gatehousehomecleaning.com");
    expect(container.querySelector('a[href^="tel:"]')).toBeNull();
    expect(summary).toHaveTextContent("Gatehouse coordinates access.");
    expect(container).not.toHaveTextContent(/handles entry|will call|call or text|opted in to texts/i);
    fireEvent.click(screen.getByText("Before your visit"));
    expect(screen.getByText(/reply within 15 minutes of that email/)).toBeVisible();
  });

  it("shows an acknowledged entry and keeps phone instructions off for a solo email-only visit", async () => {
    const { container } = open({ ...confirmed, email_only: true, email_access_confirmed: true });
    expect(await screen.findByText("Access confirmed for today.")).toBeVisible();
    expect(container).not.toHaveTextContent(/Come back here on your visit day|Confirm access for today|will call/);
    expect(container.querySelector('a[href^="tel:"]')).toBeNull();
  });

  it("does not ask for entry again after the owner verifies email without a door code", async () => {
    const { container } = open({ ...confirmed, email_only: true, email_access_confirmed: true, entry: null });
    expect(await screen.findByText("Access confirmed for today.")).toBeVisible();
    expect(screen.getByText(/add private entry instructions here if needed/)).toBeVisible();
    expect(container).not.toHaveTextContent(/Tell your cleaner how to get in|We still need to confirm/);
  });

  it("keeps regular visits on the phone flow, using only the lead's contact for a team", async () => {
    const { container } = open({ ...confirmed, cleaner: team });
    expect(await screen.findByRole("link", { name: "Call cleaner Taylor Morgan" })).toHaveAttribute("href", "tel:7705550111");
    expect(container).toHaveTextContent("Taylor Morgan will take care of entry and lock-up if needed.");
    expect(container).toHaveTextContent("Your cleaner will call");
    expect(container).not.toHaveTextContent(/Confirm entry by email|Confirm access for today|Come back here on your visit day/);
  });

  it("puts rescheduling before optional preparation and keeps the inactive report last", async () => {
    open(confirmed);
    const schedule = await screen.findByRole("region", { name: "Choose a new date" });
    const prep = screen.getByText("Before your visit");
    const photos = screen.getByText("Photo preferences");
    const report = document.getElementById("report")!;
    expect(schedule.compareDocumentPosition(prep) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(photos.compareDocumentPosition(report) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(prep.closest("details")?.open).toBe(false);
    expect(photos.closest("details")?.open).toBe(false);
    expect(screen.getByRole("button", { name: /Cancel options/ })).toBeVisible();
  });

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

  it("updates an open request, preserves unsaved preferences and stops polling after confirmation", async () => {
    const timer = vi.spyOn(window, "setInterval");
    const stop = vi.spyOn(window, "clearInterval");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    open({ ...confirmed, state: "awaiting_confirmation", cleaner: null, entry_available: false });
    const heading = await screen.findByRole("heading", { name: "Requested — not confirmed yet" });
    const index = timer.mock.calls.findIndex(c => c[1] === 45_000);
    const tick = timer.mock.calls[index][0] as () => void;
    const zones = screen.getByLabelText(/Rooms you.*skip in photos/);
    fireEvent.change(zones, { target: { value: "Nursery" } });
    vi.mocked(fetch).mockClear().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ ok: true, json: async () => confirmed } as Response);
    visibility.mockReturnValue("hidden");
    await act(async () => tick());
    expect(fetch).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    await act(async () => tick());
    expect(heading).toBeVisible();
    await act(async () => tick());
    expect(screen.getByRole("heading", { name: "Visit confirmed" })).toBeVisible();
    expect(screen.getByLabelText(/Rooms you.*skip in photos/)).toHaveValue("Nursery");
    expect(stop).toHaveBeenCalledWith(timer.mock.results[index].value);
  });

  it("ignores a late pending response after a newer confirmation", async () => {
    const pending = { ...confirmed, state: "awaiting_confirmation", cleaner: null };
    open(pending);
    await screen.findByRole("heading", { name: "Requested — not confirmed yet" });
    let release!: (r: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ ok: true, json: async () => confirmed } as Response);
    fireEvent(document, new Event("visibilitychange"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("heading", { name: "Visit confirmed" });
    await act(async () => release({ ok: true, json: async () => pending } as Response));
    expect(screen.getByRole("heading", { name: "Visit confirmed" })).toBeVisible();
  });

  it("keeps the requested state and existing requested-date details before confirmation", async () => {
    open({ ...confirmed, state: "awaiting_confirmation", cleaner: null, entry_available: false,
      booking: { service: "Standard", requested_date: "2099-11-30", window: "midday", first: "$189" } });
    await screen.findByRole("heading", { level: 1, name: "Requested — not confirmed yet" });
    expect(screen.queryByRole("region", { name: "Confirmed visit details" })).not.toBeInTheDocument();
    expect(screen.getByText("Requested date")).toBeInTheDocument();
    expect(screen.getByText("Nov 30, 2099")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Home entry" })).not.toBeInTheDocument();
  });
});
