import { fillVisitDetails } from "./quote-form";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Quote from "@/pages/Quote";

// Legacy three-step drafts must restore into the editable request screen.

// Pinned past the global test-price window (until 2026-11-18T20:59:59Z,
// extended 2026-11-12 by 5 days) so regular-price assertions stay deterministic.
vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-21T00:00:00Z"));
vi.mock("@/components/SEO", () => ({ default: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
afterEach(() => {
  cleanup();
  sessionStorage.removeItem("gh_quote_draft_v1");
  vi.unstubAllGlobals();
});

const openQuote = () => render(<MemoryRouter><Quote /></MemoryRouter>);

const fillStep2 = () => {
  fillVisitDetails();
  fireEvent.click(screen.getByLabelText(/I agree to photos of the cleaned rooms/));
};

// Old three-step drafts included the entry choice and omitted consents.
const seedDraft = (step: 2 | 3) => {
  sessionStorage.setItem("gh_quote_draft_v1", JSON.stringify({
    savedAt: Date.now(),
    zip: "30024",
    bedrooms: 3,
    fullBaths: 2,
    halfBaths: 0,
    frequency: "every2weeks",
    service: "standard",
    addons: { insideOven: false, insideFridge: false, insideCabinets: false, interiorWindows: 0, pets: false },
    step,
    contact: { name: "Test Person", email: "test@example.com", phone: "7705550100", address: "123 Test Street", date: "2099-12-01", time: "morning", notes: "", city: "Sugar Hill", state: "GA", apt: "" },
    entry: { method: "home", detail: "", notes: "" },
  }));
};

describe("MA-06 quote draft restore", () => {
  it("a step-3 draft restores to step 2, where the photo consent lives", () => {
    seedDraft(3);
    openQuote();
    // Both consents are presented on the restored, editable screen.
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    expect(screen.getByLabelText(/I agree to the Terms/)).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Send request" })).toBeInTheDocument();
    // The rest of the form is still restored.
    expect(screen.getByLabelText("Your name *")).toHaveValue("Test Person");
    expect(screen.getByLabelText("Email *")).toHaveValue("test@example.com");
    expect(screen.getByLabelText("Preferred date *")).toHaveValue("2099-12-01");
    expect(screen.queryByRole("radio", { name: /I’ll be home/ })).not.toBeInTheDocument();
    // Consent is NOT restored — the visitor re-gives it here.
    expect(screen.getByLabelText(/I agree to photos of the cleaned rooms/)).not.toBeChecked();
  });

  it("a step-2 draft still restores to step 2", () => {
    seedDraft(2);
    openQuote();
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    expect(screen.getByLabelText("Your name *")).toHaveValue("Test Person");
    expect(screen.getByLabelText(/I agree to photos of the cleaned rooms/)).not.toBeChecked();
  });

  it("reloading the request preserves details and requires consent again", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const first = openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue to visit details" }));
    fillStep2();

    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    // Simulate a reload (e.g. the tab was backgrounded on a phone):
    // unmount and remount; sessionStorage survives.
    first.unmount();
    openQuote();
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    expect(screen.getByLabelText("Your name *")).toHaveValue("Test Person");
    expect(screen.getByLabelText(/I agree to photos of the cleaned rooms/)).not.toBeChecked();
    fireEvent.click(screen.getByLabelText(/I agree to photos of the cleaned rooms/));
    fireEvent.click(screen.getByLabelText(/I agree to the/));
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const firstCall = fetchMock.mock.calls[0] as unknown as [string, { body: string }] | undefined;
    expect(firstCall).toBeDefined();
    const body = JSON.parse(firstCall![1].body as string);
    expect(body.photo_consent).toBe(true);
    expect(body.terms_consent).toBe(true);
  });

  it("submitting without Terms shows the error inline and sends nothing", () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue to visit details" }));
    fillStep2();

    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(screen.getByLabelText(/I agree to the Terms/)).toHaveAccessibleDescription("Please agree to the Terms of Service and Privacy Policy.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an Enter-submit on step 2 with valid fields but no consents focuses the photo checkbox instead of dying silently", () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue to visit details" }));
    fillVisitDetails();
    fireEvent.submit(document.getElementById("booking-request")!);
    expect(screen.getByLabelText(/I agree to photos/)).toHaveAccessibleDescription("Please agree to photos for your private report.");
    expect(document.activeElement).toBe(document.getElementById("b-photo"));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
