// The sample is illustrative. It reuses the public bedroom photo and
// must never invent another room photo or a record of the pictured visit.
import { afterEach, describe, it, expect, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import ReportShowcase from "@/components/ReportShowcase";
import bedroomPhoto from "@/assets/hero-real-bedroom.webp";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("sample report copy (group 1d)", () => {
  it("says the sample is complete instead of pointing at missing photos", () => {
    render(<ReportShowcase />);
    // Kitchen and Bathroom (the rooms without a photo) render after expanding.
    fireEvent.click(screen.getByRole("button", { name: /Show all rooms/ }));
    expect(screen.getAllByRole("article")).toHaveLength(3);
    expect(within(screen.getByRole("article", { name: "Bedroom" })).getByText("Complete")).toBeVisible();
    const kitchen = within(screen.getByRole("article", { name: "Kitchen" }));
    expect(kitchen.getByText("Partially complete")).toBeVisible();
    expect(kitchen.getByText(/counter behind the microwave/)).toBeVisible();
    const bathroom = within(screen.getByRole("article", { name: "Bathroom" }));
    expect(bathroom.getByText("Skipped")).toBeVisible();
    expect(bathroom.getByText(/leave this room closed/)).toBeVisible();
    expect(screen.queryByText(/photos appear here/)).not.toBeInTheDocument();
    expect(screen.queryByText(/in progress/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/hidden/i)).not.toBeInTheDocument();
  });

  it("identifies the bedroom detail and separates example results from the pictured visit", () => {
    render(<ReportShowcase />);
    const detail = screen.getByRole("img", { name: "Bedroom floor and baseboard — detail from the homepage photo" });
    expect(detail).toHaveAttribute("src", bedroomPhoto);
    expect(screen.getByText("Floor and baseboard detail from our homepage photo.")).toBeVisible();
    expect(screen.getByText("SAMPLE — DEMO ONLY")).toBeVisible();
    const example = screen.getByRole("article", { name: "Bedroom" });
    expect(example).toContainElement(detail);
    expect(within(example).getByText("Complete")).toBeVisible();
    expect(screen.getByText(/These are example results/)).toBeVisible();
    expect(screen.queryByText(/Example checklist|Not done/)).not.toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "Kitchen" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Sample note|left as shown/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Show all rooms/ }));
    expect(screen.getAllByRole("img")).toHaveLength(1);
    expect(screen.queryByText(/before photo|before-and-after/i)).not.toBeInTheDocument();
  });

  it("keeps approve and issue actions local to the demo", () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    render(<ReportShowcase />);
    fireEvent.click(screen.getByRole("button", { name: "Approve (demo)" }));
    expect(screen.getByText("Demo only — no payment was taken.")).toBeVisible();
    expect(screen.getByText("In a real report, approving charges your saved card.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reset demo" }));
    fireEvent.click(screen.getByRole("button", { name: "Report an issue (demo)" }));
    expect(screen.getByText(/Opening the form doesn’t pause payment/)).toBeVisible();
    expect(screen.queryByText(/automatic payment is paused/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send issue (demo)" }));
    expect(screen.getByText("Demo only — no payment was taken.")).toBeVisible();
    expect(screen.getByText(/Once we receive your issue, automatic payment is paused for that visit/)).toBeVisible();
    expect(request).not.toHaveBeenCalled();
  });
});
