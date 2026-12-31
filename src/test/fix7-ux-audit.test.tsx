import { fillVisitDetails, showServiceChoices } from "./quote-form";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import Quote from "@/pages/Quote";
import Index from "@/pages/Index";
import Contact from "@/pages/Contact";
import Services from "@/pages/Services";
import Terms from "@/pages/Terms";
import SaveCard from "@/pages/SaveCard";
import { FAQS } from "@/config/faqs";
import { CITIES } from "@/config/cities";
import { earliestServiceDate } from "@/config/service-area";

// Pinned past the global test-price window (until 2026-11-25T20:59:59Z,
// extended 2026-11-20 by 5 days) so regular-price assertions
// stay deterministic. earliestServiceDate() reads the real clock, so the
// expected earliest-visit date is computed from it, not from Date.now.
vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-26T00:00:00Z"));
vi.mock("@/components/SEO", () => ({ default: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/measurement", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/measurement")>(), campaignAttribution: () => ({}), trackFunnel: () => true }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const openQuote = () => render(<MemoryRouter><Quote /></MemoryRouter>);

const fillStep2 = () => {
  fillVisitDetails();
  fireEvent.click(screen.getByLabelText(/I agree to photos of the cleaned rooms/));
};

const openRequest = () => {
  openQuote();
  fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
  fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
  fillStep2();

};

describe("fix7 — UX audit fixes", () => {
  it("step 1 shows the earliest visit date next to the price", () => {
    openQuote();
    expect(screen.queryByText(/Earliest date you can request/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30024" } });
    const iso = earliestServiceDate();
    const expected = new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
    expect(screen.getByText(`Earliest date you can request: ${expected}`)).toBeInTheDocument();
  });

  it("step 1: How often is two cards, not a select", () => {
    openQuote();
    expect(screen.queryByRole("combobox", { name: "How often" })).not.toBeInTheDocument();
    const recurring = screen.getByRole("radio", { name: "Every other week" });
    const onetime = screen.getByRole("radio", { name: "One-time" });
    expect(onetime).toBeVisible();
    expect(onetime).toBeChecked();
    fireEvent.click(recurring);
    expect(recurring).toBeChecked();
    expect(onetime).not.toBeChecked();
  });

  it("step 1: Deep explains inclusions and links to the full checklist", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    showServiceChoices();
    fireEvent.click(screen.getByRole("radio", { name: /^Deep/ }));
    expect(screen.getByText(/For a lived-in home. Adds oven, fridge, cabinet and drawer interiors/)).toBeVisible();
    expect(screen.getByText(/Included in your price: inside the oven, fridge, and cabinets/)).toBeVisible();
    expect(screen.getByRole("link", { name: "See the full room-by-room list" })).toHaveAttribute("href", "/whats-included");
  });

  it("step 1: extras button shows the selection and expansion state", () => {
    openQuote();
    const btn = () => screen.getByRole("button", { name: /Add extras \(optional\) —/ });
    expect(btn().textContent).toMatch(/None selected/);
    expect(btn()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(btn());
    expect(btn()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByLabelText(/Inside oven/));
    expect(btn().textContent).toMatch(/Inside oven/);
    expect(btn().textContent).not.toMatch(/None selected/);
  });

  it("step 2 omits home planning and offers only one optional SMS choice", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.queryByText("More about your home (optional)")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Text me booking updates/ })).not.toBeInTheDocument();
    const texts = screen.getByRole("button", { name: /Text updates.*Off/ });
    expect(texts).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(texts);
    expect(texts).toHaveAttribute("aria-expanded", "true");
    const optIn = screen.getByRole("checkbox", { name: /automated service texts from Gatehouse Home Cleaning/ });
    expect(optIn).not.toBeChecked();
    expect(optIn).not.toBeRequired();
    expect(optIn).toHaveAccessibleDescription(/optional.*frequency varies.*rates may apply.*STOP.*HELP.*Privacy Policy.*Terms of Service/i);
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  });

  it("step 2 leaves entry notes for the private visit page", () => {
    openQuote();
    fireEvent.change(screen.getByLabelText("ZIP code (service area check)"), { target: { value: "30024" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    expect(screen.queryByLabelText(/parking|entry instructions|door code/i)).not.toBeInTheDocument();
  });

  it("request: arbitration opt-out note and Stripe button", () => {
    vi.stubEnv("VITE_SERVICE_SMS_ENABLED", "true");
    openRequest();
    const texts = screen.getByRole("button", { name: /Text updates.*Off/ });
    expect(texts).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(texts);
    expect(texts).toHaveAttribute("aria-expanded", "true");
    const consent = screen.getByRole("checkbox", { name: /automated service texts/ });
    expect(consent).not.toBeChecked();
    expect(consent).not.toBeRequired();
    fireEvent.click(consent);
    expect(consent).toBeChecked();
    expect(screen.getByText("Binding arbitration means disputes are resolved outside court. You can opt out within 30 days — see Terms, Section 16.5.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send request" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue to save card/ })).not.toBeInTheDocument();
  });

  it("home page: How it works 02/03, city line, single CTA wording", () => {
    render(<HelmetProvider><MemoryRouter><Index /></MemoryRouter></HelmetProvider>);
    expect(screen.getByText(/For 6\+ bedrooms or 6\+ full baths, we’ll email you a custom quote\./)).toBeVisible();
    expect(screen.getByText("Choose a date and save a card with Stripe. Your visit is pending until we confirm your date, arrival window and cleaner by email.")).toBeVisible();
    expect(screen.getByText(/Get a private photo report and checklist after the visit\./)).toBeInTheDocument();
    // 16.11 item 2 (owner decision): step 3 no longer carries the
    // auto-charge clause — it lives in "When you pay" below, and step 3
    // only says the report can be approved to pay.
    expect(screen.getByText(/next scheduled billing time after that window/)).toBeInTheDocument();
    expect(screen.queryByText(/Approve to pay — or your card is charged automatically/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Check our service area" })).toBeInTheDocument();
    expect(document.getElementById("when-you-pay")).not.toBeNull();
    const ctas = screen.getAllByRole("link", { name: "See My Price" });
    expect(ctas).toHaveLength(2);
    for (const cta of ctas) expect(cta.getAttribute("href")).toBe("/quote");
    expect(ctas[0]).toHaveAccessibleDescription("No email or card needed to get started.");
    expect(screen.getByText("No email or card needed to get started.")).toBeVisible();
  });

  it("FAQ data: no ungrounded visit-duration claim, and always-free rescheduling", () => {
    const duration = FAQS.find((f) => f.q === "When will my cleaner arrive, and how long will the cleaning take?");
    expect(duration?.a).toContain("your home’s size and the service you choose");
    expect(duration?.a).not.toContain("2–4 hours");
    const cancel = FAQS.find((f) => f.q === "How do I pause or cancel?");
    expect(cancel?.a).toContain("Rescheduling is always free.");
    expect(cancel?.a).toContain("cancel for free any time before cleaning starts, even within 48 hours of your visit");
    expect(cancel?.a).not.toContain("$25");
    const cost = FAQS.find((f) => f.q === "How much does it cost?");
    expect(cost?.a).toContain("Homes with 6+ bedrooms or 6+ full bathrooms");
  });

  it("Terms §6: rescheduling is free and new cancellations are free until work starts", () => {
    render(<MemoryRouter><Terms /></MemoryRouter>);
    expect(screen.getByText("Rescheduling:")).toBeInTheDocument();
    expect(screen.getByText("free at any time.")).toBeInTheDocument();
    expect(screen.getByText(/cancel for free any time before cleaning starts/)).toBeInTheDocument();
    expect(screen.queryByText(/\$25\b/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Free cancellation or rescheduling/)).not.toBeInTheDocument();
  });

  it("city pages: dead sections are gone; only 'Homes in …' renders", () => {
    // LB-32: the unrendered sections (with their stale payment text)
    // are deleted, not kept around — payment lives once, in CityPage's
    // "Visit at a glance" box.
    for (const c of CITIES) {
      expect(c.sections.map((s) => s.heading)).toEqual([`Homes in ${c.name}`]);
    }
    const duluth = CITIES.find((c) => c.slug === "duluth")!;
    expect(duluth.sections[0].text).not.toContain("repeat every other week");
    const roswell = CITIES.find((c) => c.slug === "roswell")!;
    expect(roswell.sections[0].text).toContain("for homes with 6+ bedrooms or 6+ full bathrooms, email us for a custom quote.");
  });

  it("explains the price on every service card and pairs each price with the correct quote", () => {
    render(<MemoryRouter><Services /></MemoryRouter>);
    const cards = screen.getAllByRole("article");
    expect(cards).toHaveLength(4);
    const expected = [
      ["$149", "/quote?service=standard&frequency=onetime"],
      ["$129", "/quote?service=recurring"],
      ["$249", "/quote?service=deep"],
      ["$279", "/quote?service=moveinout"],
    ];
    cards.forEach((card, i) => {
      expect(card).toHaveAccessibleDescription(/up to 2 bedrooms and 2 full bathrooms\. Your exact price depends on room counts and optional extras/);
      expect(card).toHaveTextContent(`From ${expected[i][0]} per visit`);
      expect(card.querySelector("a")).toHaveAttribute("href", expected[i][1]);
    });
  });

  it("Contact: no privacy checkbox, one reply-time line, map caption, submit works", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ ok: true, customerEmailSent: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<MemoryRouter><Contact /></MemoryRouter>);
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByText(/By sending this message you agree to our/)).toBeInTheDocument();
    expect(screen.getAllByText(/We reply within one business day\./)).toHaveLength(1);
    expect(screen.getByText("Service area — we come to you; there is no walk-in office.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Your Name *"), { target: { value: "Test Person" } });
    fireEvent.change(screen.getByLabelText("Email Address *"), { target: { value: "test@example.com" } });
    fireEvent.change(screen.getByLabelText("Your Message *"), { target: { value: "Hello?" } });
    fireEvent.click(screen.getByRole("button", { name: /Send My Question/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init).toBeDefined();
    const body = JSON.parse(String(init?.body));
    expect(body.name).toBe("Test Person");
    expect(body.email).toBe("test@example.com");
  });

  it("SaveCard: standalone save shows the unified one-line status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ ok: true, verified: true, status: "saved", booking: null }) }));
    render(<MemoryRouter initialEntries={["/save-card?saved=1&session_id=cs_test_audit"]}><SaveCard /></MemoryRouter>);
    await screen.findByRole("heading", { name: "Card saved" });
    expect(screen.getByText(/Card: saved ✓ · Visit: not requested yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Your date is awaiting confirmation/)).toBeNull();
  });
});
