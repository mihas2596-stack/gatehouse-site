import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Report from "@/pages/Report";
import Visit from "@/pages/Visit";
import Quote from "@/pages/Quote";
import { ReportContent } from "@/components/ReportContent";
import { PHOTO_RETENTION_SUMMARY, PHOTO_PUBLICATION_PERMISSION } from "@/config/photo-privacy";
import { fillVisitDetails } from "./quote-form";

vi.mock("@/components/SEO", () => ({ default: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

let report: Record<string, unknown>;
beforeEach(() => {
  sessionStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  report = {
    ok: true, state: "awaiting", amount: "$219", publication_id: "pub-90",
    photos_expired: true, photo_items: [], checklist: null,
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/report?view=customer" && init?.method === "GET" && new Headers(init.headers).get("authorization") === "Bearer test-retention") return { ok: true, json: async () => report };
    if (url === "/api/report" && init?.method === "POST") {
      report = { ...report, state: "issue_open", photo_save_failed: true };
      return { ok: true, json: async () => report };
    }
    if (String(url).startsWith("/api/visit?")) return { ok: true, json: async () => ({
      ok: true, state: "report_sent", has_card: true, card_confirmed: true,
      booking: { confirmed_date: "2026-01-01", window: "morning", first: "$219" },
      entry_available: false,
    }) };
    throw new Error(`Unexpected request: ${url}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

const open = (path: "report" | "visit") => render(
  <MemoryRouter initialEntries={[`/${path}?bt=test-retention`]}>{path === "report" ? <Report /> : <Visit />}</MemoryRouter>,
);

describe("photo access expiry is distinct from an unfinished report", () => {
  it.each(["report", "visit"] as const)("explains expired photos on /%s and keeps the existing payment action", async (path) => {
    open(path);
    expect(await screen.findByText(/Report photos are no longer available because their 90-day access period has ended/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Approve.*pay.*219/i })).toBeEnabled();
    expect(screen.queryByText(/report isn't ready yet/)).not.toBeInTheDocument();
    expect(screen.queryByText(/photos.*attached to the email/)).not.toBeInTheDocument();
  });

  it("still blocks an empty report when the server did not establish expiry", async () => {
    report.photos_expired = false;
    open("report");
    expect(await screen.findByText(/This report isn't ready yet/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve.*pay/i })).not.toBeInTheDocument();
  });

  it("keeps current photos while explaining that others have expired", () => {
    render(<ReportContent photoItems={[{ url: "/current.jpg", room: "Kitchen" }]} photosExpired renderPhoto={(photo) => <img src={photo.url ?? ""} alt="Current photo" />} />);
    expect(screen.getByText(/Some report photos are no longer available/)).toBeInTheDocument();
    expect(screen.getByAltText("Current photo")).toHaveAttribute("src", "/current.jpg");
  });

  it("explains expiry after payment, including a legacy report with no checklist", async () => {
    report.state = "paid";
    open("report");
    expect(await screen.findByRole("heading", { name: /Paid/ })).toBeInTheDocument();
    expect(screen.getByText(/Report photos are no longer available because/)).toBeInTheDocument();
  });

  it.each(["report", "visit"] as const)("confirms the message but reports a failed photo save on /%s", async (path) => {
    open(path);
    fireEvent.click(await screen.findByRole("button", { name: "Report an issue" }));
    fireEvent.change(screen.getByLabelText("What isn't right?"), { target: { value: "A missed spot" } });
    fireEvent.click(screen.getByRole("button", { name: /Send.*pause payment/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your message was saved, but we couldn't save its photo.");
    expect(screen.getByRole("alert")).toHaveTextContent("hello@gatehousehomecleaning.com for help adding it.");
  });
});

it("keeps the exact photo consent within API limits with long permitted contact details", async () => {
  const sent: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return { ok: true, json: async () => ({ ok: true, created: false, duplicate: true, customerEmailSent: false }) };
  }));
  render(<MemoryRouter initialEntries={["/quote?service=standard&frequency=onetime"]}><Quote /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
  fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
  fillVisitDetails();
  for (const [label, value] of [
    ["Your name *", "N".repeat(255)], ["Street address *", "123 " + "A".repeat(196)],
    ["City *", "C".repeat(100)], ["Apartment / unit (optional)", "U".repeat(50)],
  ]) fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByLabelText(/I agree to photos/));
  fireEvent.click(screen.getByLabelText(/I agree to the Terms/));
  fireEvent.click(screen.getByRole("button", { name: "Send request" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(String(sent[0].consent_record)).toContain(`${PHOTO_RETENTION_SUMMARY} ${PHOTO_PUBLICATION_PERMISSION}`);
  expect(String(sent[0].consent_record).length).toBeLessThanOrEqual(2000);
  expect(String(sent[0].message).length).toBeLessThanOrEqual(5000);
  expect(String(sent[0].address).length).toBeLessThanOrEqual(400);
  expect(sent[0].photo_consent).toBe(true);
});
