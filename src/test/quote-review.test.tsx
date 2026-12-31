import { showExtras, showServiceChoices } from "./quote-form";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Quote from "@/pages/Quote";

// Owner order 2026-10-24 runs a GLOBAL test-price window (until
// 2026-11-25T20:59:59Z after the extensions, most recently 2026-11-20 by 5 days). Pin the clock
// past the window so these regular-price assertions stay deterministic;
// token test mode has its own cases below.
vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-26T00:00:00Z"));
vi.mock("@/components/SEO", () => ({ default: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
afterEach(cleanup);

const openQuote = () => render(<MemoryRouter><Quote /></MemoryRouter>);

describe("booking price confirmation", () => {
  it("restores the calculator and the visit details after reload", () => {
    sessionStorage.removeItem("gh_quote_draft_v1");
    const first = openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.change(screen.getByLabelText("Bedrooms"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    fireEvent.change(screen.getByLabelText("Your name *"), { target: { value: "Example Customer" } });
    first.unmount();

    openQuote();
    // Lands back on step 2 (the step the visitor was on) with the
    // visit details restored.
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
    expect(screen.getByLabelText("Your name *")).toHaveValue("Example Customer");
    // Step 1 is restored too (go back to check).
    fireEvent.click(screen.getByRole("button", { name: "Back to price" }));
    expect(screen.getByLabelText("ZIP code (service area check)")).toHaveValue("30024");
    expect(screen.getByLabelText("Bedrooms")).toHaveValue("4");
    expect(screen.getByText("$279")).toBeInTheDocument();
    sessionStorage.removeItem("gh_quote_draft_v1");
  });

  it("honors an explicit one-time ad link even with a conflicting draft", () => {
    sessionStorage.setItem("gh_quote_draft_v1:standard:onetime", JSON.stringify({
      savedAt: Date.now(), service: "deep", frequency: "every2weeks", step: 1,
    }));
    render(<MemoryRouter initialEntries={["/quote?service=standard&frequency=onetime"]}><Quote /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    expect(screen.getByText("$219")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Email|card number/i)).not.toBeInTheDocument();
  });

  it.each([
    ["deep", "$329"],
    ["moveinout", "$369"],
  ])("includes appliance and cabinet interiors without selling them again for %s", (service, price) => {
    render(<MemoryRouter initialEntries={[`/quote?service=${service}`]}><Quote /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    expect(screen.getByText(`${price}`)).toBeInTheDocument();
    showExtras();
    for (const included of [/Inside oven/i, /Inside fridge/i, /Inside cabinets/i]) {
      expect(screen.queryByRole("checkbox", { name: included })).not.toBeInTheDocument();
    }
    expect(screen.getByRole("checkbox", { name: /Pets/ })).not.toBeChecked();
    expect(screen.getByLabelText(/Interior windows/i)).toHaveValue(0);
  });

  it("uses the selected service instead of cleaning history", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30518" } });
    expect(screen.getByText("$219")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Every other week" }));
    expect(screen.getByText("First visit: $189")).toBeInTheDocument();
    showServiceChoices();
    fireEvent.click(screen.getByRole("radio", { name: /^One-time$/ }));
    expect(screen.getByText("$219")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /^Deep For a lived-in home/i }));
    expect(screen.getByText("$329")).toBeInTheDocument();
    expect(screen.queryByText(/^Then \$/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.getByRole("heading", { name: "Your visit" })).toBeInTheDocument();
  });

  it("shows one unified regular total for the confirmed scenario", () => {
    // 3bd/2ba, Standard, every other week, oven +$35:
    // first visit $224 (189 + 35), then $224 per visit. The Founding
    // Clients program is closed — no founding checkbox exists anymore.
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("radio", { name: "Every other week" }));
    expect(screen.queryByLabelText(/claiming a founding spot/)).not.toBeInTheDocument();
    // Extras start collapsed.
    fireEvent.click(screen.getByRole("button", { name: /Add extras \(optional\) — None selected/ }));
    fireEvent.click(screen.getByLabelText(/Inside oven/));
    expect(screen.getByText("First visit: $224")).toBeInTheDocument();
    expect(screen.getByText("Then $224 per visit")).toBeInTheDocument();
    // No founding language anywhere on the page.
    expect(screen.queryByText(/founding/i)).not.toBeInTheDocument();
  });

  it("shows reduced prices in owner test mode (verified tp token)", async () => {
    // The quote page only scales prices after the server verifies the
    // token — mock that check as verified.
    vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => ({ ok: true }) })));
    render(
      <MemoryRouter initialEntries={["/quote?tp=tp1.9999999999.token"]}>
        <Quote />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    await waitFor(() => {
      expect(screen.getByText(/Test booking: prices on this page are reduced for a payment test/)).toBeInTheDocument();
    });
    // One-time $219 M at 1/100 = $2.19, capped at the $1.50 test ceiling.
    expect(screen.getByText("$1.50")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("does not repeat a past date as the requested date in the booking review", () => {
    Element.prototype.scrollIntoView = vi.fn();
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30518" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    const date = screen.getByLabelText("Preferred date *");
    fireEvent.change(date, { target: { value: "2001-01-01" } });
    const review = screen.getByText("Requested date:", { exact: false });
    expect(review).toHaveTextContent("Choose an available date above");
    fireEvent.change(date, { target: { value: "2099-12-01" } });
    expect(review).toHaveTextContent("2099");
  });

  it("recalculates the summary while preserving details when the visitor edits the price", () => {
    Element.prototype.scrollIntoView = vi.fn();
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30518" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    for (const [label, value] of [["Your name *", "Test Person"], ["Email *", "test@example.com"], ["Phone *", "7705550100"], ["Street address *", "123 Test Street"], ["City *", "Sugar Hill"], ["State *", "GA"], ["Preferred date *", "2099-12-01"]]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }

    fireEvent.click(document.getElementById("b-photo")!);

    fireEvent.click(document.getElementById("b-terms")!);
    expect(screen.getByRole("button", { name: "Send request" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to price" }));
    expect(screen.queryByRole("button", { name: "Send request" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Bedrooms"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.getByLabelText("Your name *")).toHaveValue("Test Person");

    expect(screen.getByRole("button", { name: "Send request" })).toBeInTheDocument();
  });
});
