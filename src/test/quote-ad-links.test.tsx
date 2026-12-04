import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate, type Location } from "react-router-dom";
import Quote from "@/pages/Quote";
import { showServiceChoices } from "./quote-form";

vi.mock("@/components/SEO", () => ({ default: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const oneTimePath = "/quote?service=standard&frequency=onetime";
const recurringPath = "/quote?service=standard&frequency=every2weeks";
let currentLocation: Location;

function HistoryControls() {
  currentLocation = useLocation();
  const navigate = useNavigate();
  return <>
    <button onClick={() => navigate(oneTimePath)}>Open one-time ad again</button>
    <button onClick={() => navigate(-1)}>Browser Back</button>
  </>;
}

function openQuote(entry: string | Location) {
  return render(<MemoryRouter initialEntries={[entry]}><Quote /><HistoryControls /></MemoryRouter>);
}

beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-04T12:00:00Z"));
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Standard ad links", () => {
  it.each([
    [oneTimePath, "One-time", "One-time cleaning: $219"],
    [recurringPath, "Every other week", "First visit (Standard): $189"],
  ])("starts %s with its advertised plan despite older drafts", (path, label, price) => {
    const oldDraft = JSON.stringify({ savedAt: Date.now(), service: "deep", frequency: "onetime", zip: "30024", step: 2 });
    for (const key of ["gh_quote_draft_v1", "gh_quote_draft_v1:standard:onetime", "gh_quote_draft_v1:standard:every2weeks"]) {
      sessionStorage.setItem(key, oldDraft);
    }
    openQuote(path);
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    expect(screen.getByText(price)).toBeInTheDocument();
    // The plan and unit are visible beside the price, outside collapsed choices.
    expect(screen.getByText(`Standard · ${label} · Per visit`)).toBeVisible();
    expect(screen.getByRole("radio", { name: label })).toBeVisible();
    expect(screen.getByRole("radio", { name: label })).toBeChecked();
    showServiceChoices();
    expect(screen.getByRole("radio", { name: /^Standard Regular upkeep/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByLabelText("Email *")).not.toBeInTheDocument();
  });

  it.each([
    [oneTimePath, "Every other week", "$239 per visit, every other week"],
    [recurringPath, "One-time", "One-time: $279"],
  ])("keeps a manual change from %s through editing and refresh", (path, selected, reviewPrice) => {
    const first = openQuote(path);
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    fireEvent.click(screen.getByRole("radio", { name: selected }));
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    fireEvent.change(screen.getByLabelText("Your name *"), { target: { value: "Example Customer" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to price" }));
    fireEvent.change(screen.getByLabelText("Bedrooms"), { target: { value: "4" } });
    expect(screen.getByText(`Standard · ${selected} · Per visit`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.getByText((_, element) => element?.tagName === "P" && element.textContent === `Your price: ${reviewPrice}`)).toBeInTheDocument();

    // A real refresh retains this history entry's state, not just its URL.
    const savedLocation = currentLocation;
    first.unmount();
    openQuote(savedLocation);
    expect(screen.getByLabelText("Your name *")).toHaveValue("Example Customer");
    expect(screen.getByText((_, element) => element?.tagName === "P" && element.textContent === `Your price: ${reviewPrice}`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to price" }));
    expect(screen.getByLabelText("Bedrooms")).toHaveValue("4");
    expect(screen.getByText(`Standard · ${selected} · Per visit`)).toBeInTheDocument();
  });

  it("restores the earlier manual choice after a second click on the identical ad and Browser Back", () => {
    openQuote(oneTimePath);
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    fireEvent.click(screen.getByRole("radio", { name: "Every other week" }));
    fireEvent.change(screen.getByLabelText("Bedrooms"), { target: { value: "4" } });
    const firstKey = currentLocation.state.quoteDraftKey;

    fireEvent.click(screen.getByRole("button", { name: "Open one-time ad again" }));
    expect(currentLocation.state.quoteDraftKey).not.toBe(firstKey);
    expect(screen.getByLabelText(/ZIP code/)).toHaveValue("");
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30024" } });
    expect(screen.getByText("One-time cleaning: $219")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Browser Back" }));
    expect(currentLocation.state.quoteDraftKey).toBe(firstKey);
    expect(screen.getByLabelText(/ZIP code/)).toHaveValue("30518");
    expect(screen.getByLabelText("Bedrooms")).toHaveValue("4");
    expect(screen.getByText("Standard · Every other week · Per visit")).toBeInTheDocument();
    expect(screen.getByText("First visit (Standard): $239")).toBeInTheDocument();
  });

  it("starts an ordinary quote with one visible one-time choice above the price", () => {
    openQuote("/quote");
    const choice = screen.getByRole("group", { name: "How often" });
    expect(choice).toBeVisible();
    expect(screen.getByRole("radio", { name: "One-time" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Every other week" })).not.toBeChecked();
    expect(choice.closest("details")).toBeNull();
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    expect(screen.getByText("Standard · One-time · Per visit")).toBeInTheDocument();
    const price = screen.getByText("One-time cleaning: $219");
    expect(choice.compareDocumentPosition(price) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    showServiceChoices();
    expect(screen.getAllByRole("group", { name: "How often" })).toHaveLength(1);
    expect(screen.getAllByRole("radio", { name: "One-time" })).toHaveLength(1);
    expect(screen.getAllByRole("radio", { name: "Every other week" })).toHaveLength(1);
  });

  it("keeps the recurring link already used by Services", () => {
    openQuote("/quote?service=recurring");
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    expect(screen.getByText("Standard · Every other week · Per visit")).toBeInTheDocument();
    expect(screen.getByText("First visit (Standard): $189")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Every other week" })).toBeChecked();
  });

  it.each(["onetime", "every2weeks"])("keeps the saved ordinary %s plan instead of applying a new default", frequency => {
    sessionStorage.setItem("gh_quote_draft_v1", JSON.stringify({ savedAt: Date.now(), service: "standard", frequency, zip: "30518", bedrooms: 3, fullBaths: 2, step: 1 }));
    openQuote("/quote");
    const recurring = frequency === "every2weeks";
    expect(screen.getByRole("radio", { name: recurring ? "Every other week" : "One-time" })).toBeChecked();
    expect(screen.getByText(recurring ? "First visit (Standard): $189" : "One-time cleaning: $219")).toBeInTheDocument();
  });

  it.each([["deep", "$329"], ["moveinout", "$369"]])("offers no inapplicable frequency control for %s", (service, price) => {
    openQuote(`/quote?service=${service}&frequency=every2weeks`);
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    expect(screen.queryByRole("group", { name: "How often" })).not.toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Every other week" })).not.toBeInTheDocument();
    expect(screen.getByText(`One-time cleaning: ${price}`)).toBeInTheDocument();
    showServiceChoices();
    fireEvent.click(screen.getByRole("radio", { name: /^Standard Regular upkeep/ }));
    expect(screen.getByRole("group", { name: "How often" })).toBeVisible();
    expect(screen.getByRole("radio", { name: "Every other week" })).toBeChecked();
    expect(screen.getByText("First visit (Standard): $189")).toBeInTheDocument();
  });
});
