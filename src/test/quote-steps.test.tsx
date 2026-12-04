import { fillVisitDetails, showServiceChoices } from "./quote-form";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Quote from "@/pages/Quote";

// Pinned past the global test-price window (until 2026-11-25T20:59:59Z,
// extended 2026-11-20 by 5 days) so regular-price assertions stay deterministic.
vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-26T00:00:00Z"));
vi.mock("@/components/SEO", () => ({ default: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
afterEach(cleanup);

const openQuote = () => render(<MemoryRouter><Quote /></MemoryRouter>);

const fillStep2 = () => {
  fillVisitDetails();
  fireEvent.click(screen.getByLabelText(/I agree to photos of the cleaned rooms/));
};

describe("quote steps", () => {
  it("shows the selected date in US English after correcting a rejected date", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    const date = screen.getByLabelText("Preferred date *");
    fireEvent.change(date, { target: { value: "2000-12-02" } });
    fireEvent.blur(date);
    expect(date).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(date, { target: { value: "2099-12-02" } });
    expect(screen.getByText("Selected date: December 2, 2099")).toBeVisible();
    fireEvent.change(date, { target: { value: "" } });
    expect(screen.queryByText(/^Selected date:/)).not.toBeInTheDocument();
  });

  it("shows only the active step, keeps answers on back, and uses the exact step buttons", () => {
    openQuote();
    expect(screen.getByRole("heading", { name: "See your cleaning price" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Your name *")).not.toBeInTheDocument();
    expect(screen.queryByText("Request this booking")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Entry instructions/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Bedrooms")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Your name *"), { target: { value: "Test Person" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to price" }));
    expect(screen.getByRole("heading", { name: "See your cleaning price" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.getByLabelText("Your name *")).toHaveValue("Test Person");
  });

  it("the request shows the exact payment text, the fixed-price rule and no entry secrets field", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    fillStep2();

    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    expect(screen.getByText("$0 charged today")).toBeInTheDocument();
    expect(screen.getByText(/24 hours to approve your report or report an issue/)).toHaveTextContent(/may be charged at the next scheduled billing time after that window/);
    // The resend/version/cleaner clause was removed from the client view.
    expect(screen.queryByText(/does not change if we resend a message, publish a new report version, or change the date or cleaner/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Entry instructions/)).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Gate code, where the key is/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send request" })).toBeInTheDocument();
  });

  it("add extras are grouped, priced, and none are pre-selected", () => {
    openQuote();
    expect(screen.getByRole("button", { name: /Add extras \(optional\) — None selected/ })).toBeInTheDocument();
    // Extras start collapsed; expand them before touching the controls.
    fireEvent.click(screen.getByRole("button", { name: /Add extras \(optional\) — None selected/ }));
    expect((screen.getByLabelText(/Inside oven/) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText(/Inside fridge/) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText(/Inside cabinets/) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText(/Pets/) as HTMLInputElement).checked).toBe(false);
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    expect(screen.getByText("One-time cleaning: $219")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/Inside oven/));
    expect(screen.getByText("One-time cleaning: $254")).toBeInTheDocument();
  });

  it.each([["Deep", "$345"], ["Move-in", "$385"]])("itemizes paid window extras on %s quotes", (name, total) => {
    openQuote();
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    showServiceChoices();
    fireEvent.click(screen.getByRole("radio", { name: new RegExp("^" + name) }));
    fireEvent.click(screen.getByRole("button", { name: /Add extras/ }));
    fireEvent.change(screen.getByRole("spinbutton", { name: /Interior windows/ }), { target: { value: "2" } });
    expect(screen.getByText("One-time cleaning: " + total)).toBeVisible();
    expect(screen.getByRole("list", { name: "Selected add-ons" })).toHaveTextContent("2 interior windows +$16 (this visit)");
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.getByRole("list", { name: "Selected add-ons" })).toHaveTextContent("2 interior windows +$16 (this visit)");
  });

  it("step 1 prices Standard immediately after an eligible ZIP", () => {
    openQuote();
    expect(screen.getByRole("heading", { name: "See your cleaning price" })).toBeInTheDocument();
    expect(screen.getByText("No email or card needed to see your price.")).toBeInTheDocument();
    expect(screen.queryByText("Your price")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    expect(screen.getByText("Your price")).toBeInTheDocument();
    expect(screen.queryByText(/professionally cleaned in the last/i)).not.toBeInTheDocument();
    expect(screen.getByText("One-time cleaning: $219")).toBeInTheDocument();
    expect(screen.queryByText(/Future visits/)).not.toBeInTheDocument();
    expect(screen.getByText("Due today: $0")).toBeInTheDocument();

    showServiceChoices();
    expect(screen.getByRole("link", { name: "See the full room-by-room list" })).toHaveAttribute("href", "/whats-included");
  });

  it("the request summary shows real recurring values, never a literal fmt$ placeholder", () => {
    const openPricedRequest = (oven: boolean) => {
      openQuote();
      fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
      fireEvent.click(screen.getByRole("radio", { name: "Every other week" }));
      if (oven) {
        // Extras start collapsed.
        fireEvent.click(screen.getByRole("button", { name: /Add extras \(optional\) — None selected/ }));
        fireEvent.click(screen.getByLabelText(/Inside oven/));
        // Addon price on step 1 is a single $ sign, not "+$$35".
        expect(document.body.textContent).toContain("+$35");
        expect(document.body.textContent).not.toContain("+$$35");
      }
      fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
      fillStep2();

      expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    };
    // Explicit recurring choice (3-bed M, every other week): first
    // == recurring, so the first recurring branch renders.
    openPricedRequest(false);
    expect(screen.getByText("$189 per visit, every other week")).toBeInTheDocument();
    expect(screen.queryByText(/fmt\$/)).not.toBeInTheDocument();
    cleanup();
    sessionStorage.removeItem("gh_quote_draft_v1");
    // Same home + oven: both totals move by the $35 addon, still equal.
    openPricedRequest(true);
    expect(screen.getByText("$224 per visit, every other week")).toBeInTheDocument();
    expect(screen.queryByText(/fmt\$/)).not.toBeInTheDocument();
  });

  it("home planning inputs are omitted and step changes focus the new heading", () => {
    openQuote();
    expect(screen.queryByText("More about your home (optional)")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Approximate home size — if you know it")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    // jsdom has no real scrolling, so focus on the new heading is
    // the testable half of the scroll fix (the effect scrolls the
    // heading into view, then focuses it).
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Your visit" }));
    expect(screen.queryByText("More about your home (optional)")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Approximate home size — if you know it")).not.toBeInTheDocument();
    expect(screen.queryByText("Any extra areas to clean?")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to price" }));
    expect(screen.getByRole("heading", { name: "See your cleaning price" })).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "See your cleaning price" }));
    expect(screen.queryByText("More about your home (optional)")).not.toBeInTheDocument();
  });

  it("the request payment block answers why the card, without the wall of text", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    fillStep2();

    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "When you pay" })).toBeInTheDocument();
    expect(screen.getByText("$0 charged today")).toBeInTheDocument();
    expect(screen.getByText(/Next: save your card with Stripe/)).toHaveTextContent(/We’ll email you if we can confirm your requested date/);
    expect(screen.getByText(/24 hours to approve your report/)).toHaveTextContent(/If you report an issue in time, payment requires your approval/);
    expect(screen.queryByText(/A report email that bounces blocks/)).not.toBeInTheDocument();
    expect(screen.queryByText(/After your visit we send a status update/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Saving a card is not a confirmed date/)).not.toBeInTheDocument();
    expect(screen.queryByText(/We confirm your date within one business day/)).not.toBeInTheDocument();
  });

  it("a large home is honestly marked as a manual quote, not a fixed price", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("Bedrooms"), { target: { value: "6" } });
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30024" } });
    expect(screen.getByText("Request a custom quote")).toBeInTheDocument();
    expect(screen.getByText(/Homes with 6\+ bedrooms or 6\+ full bathrooms get a custom quote/)).toBeInTheDocument();
  });

  it("allows the requested date to be edited on the same screen as Send request", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    fillVisitDetails();
    expect(screen.queryByRole("radiogroup", { name: /cleaner get in/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Parking|Entry instructions|notes for the cleaner/i)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Preferred date *"), { target: { value: "2099-12-03" } });
    expect(document.body).toHaveTextContent("December 3, 2099");
    expect(document.body).not.toHaveTextContent("December 1, 2099");
    expect(screen.getByRole("button", { name: "Send request" })).toBeVisible();
  });

  it("city is required on step 2", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    for (const [label, value] of [["Your name *", "Test Person"], ["Email *", "test@example.com"], ["Phone *", "7705550100"], ["Street address *", "123 Test Street"], ["State *", "GA"], ["Preferred date *", "2099-12-01"]]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }

    fireEvent.click(screen.getByLabelText(/I agree to photos of the cleaned rooms/));
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(screen.getByLabelText("City *")).toHaveAccessibleDescription("Enter your city.");
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
  });

  it("restores step 2 details and the step after a reload", () => {
    sessionStorage.removeItem("gh_quote_draft_v1");
    const { unmount } = openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    fillStep2();
    // Simulate a reload: unmount and remount. sessionStorage survives.
    unmount();
    openQuote();
    // Lands back on step 2 with the details restored.
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    expect(screen.getByLabelText("Your name *")).toHaveValue("Test Person");
    expect(screen.getByLabelText("Email *")).toHaveValue("test@example.com");
    expect(screen.getByLabelText("Phone *")).toHaveValue("7705550100");
    expect(screen.getByLabelText("Street address *")).toHaveValue("123 Test Street");
    expect(screen.getByLabelText("City *")).toHaveValue("Sugar Hill");
    expect(screen.getByLabelText("Preferred date *")).toHaveValue("2099-12-01");
    expect(screen.queryByRole("radiogroup", { name: /arrange entry/i })).not.toBeInTheDocument();
    // Consent is NOT restored — the visitor re-gives it.
    expect(screen.getByLabelText(/I agree to photos of the cleaned rooms/)).not.toBeChecked();
    sessionStorage.removeItem("gh_quote_draft_v1");
  });

  it("discloses zero due before details and before sending; names the next billing cycle", () => {
    openQuote();
    expect(screen.queryByText("Due today: $0")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30024" } });
    expect(screen.getByText("Due today: $0")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.getByRole("heading", { name: "When you pay" })).toBeVisible();
    expect(screen.getByText("next scheduled billing time").parentElement).toHaveTextContent(/next scheduled billing time after that window/);
    expect(screen.getByText("$0 charged today")).toBeVisible();
  });

  it("rejects a non-Georgia state on step 2", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    for (const [label, value] of [["Your name *", "Test Person"], ["Email *", "test@example.com"], ["Phone *", "7705550100"], ["Street address *", "123 Test Street"], ["City *", "Sugar Hill"], ["State *", "NY"], ["Preferred date *", "2099-12-01"]]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }

    fireEvent.click(screen.getByLabelText(/I agree to photos of the cleaned rooms/));
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(screen.getByLabelText("State *")).toHaveAccessibleDescription("We currently serve Georgia only — please enter GA.");
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
  });
});
