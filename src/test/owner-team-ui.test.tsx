import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import Owner from "@/pages/Owner";

const roster = [
  { id: "a", name: "Alex", active: true },
  { id: "b", name: "Bailey", active: true },
  { id: "c", name: "Charlie", active: true },
  { id: "d", name: "Drew", active: false },
];
const base = {
  id: "v1", booking_id: "b1", client_name: "Sample Client", client_email: "client@example.test",
  service: "Deep", address: "Test street", amount_cents: 39900, visit_date: "2098-12-30", window: "morning",
  status: "requested", visit_confirmed: false, report_status: "none", request_approved: true,
  cleaner_name: null, cleaner_id: null, cleaner_profile: null,
  checklist: { rooms: ["Kitchen", "Bathroom", "Bedroom"].map(name => ({ name, items: [] })) },
};
const team = {
  ...base, status: "confirmed", visit_confirmed: true, cleaner_id: "a", cleaner_name: "Alex & Bailey",
  cleaner_profile: { lead_name: "Alex", partner: { id: "b", name: "Bailey" } },
  cleaner_link_issued: true, cleaner_link_active: true, cleaner_link_reusable: true,
};
const lead = "https://example.test/cleaner?ct=lead";
const second = "https://example.test/cleaner?ct=second";
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const partnerLabel = "Second cleaner (optional)";
async function setup(assigned = false, links = { url: lead, partner_url: second }, extra = false, emailOnly = false) {
  window.history.replaceState({}, "", "/owner");
  window.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  sessionStorage.clear();
  sessionStorage.setItem("gh_owner_session", "test");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const calls: Record<string, string>[] = [];
  let visit: Record<string, unknown> = assigned ? team : base;
  if (emailOnly) visit = { ...visit, checklist: { ...base.checklist, email_only: true }, client_phone: "4045550100" };
  const other = { ...team, id: "v2", booking_id: "b2", client_name: "Other", cleaner_id: "c" };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "https://example.test");
    const view = u.searchParams.get("view");
    if (u.pathname === "/api/owner") {
      const fields = view === "list" ? { visits: extra ? [visit, other] : [visit] } : view === "roster"
        ? { cleaners: roster } : { visit, events: [], photos: [] };
      return { ok: true, json: async () => ({ ok: true, ...fields }) };
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push(body);
    if (body.action === "assign_confirm") visit = team;
    if (body.action === "set_cleaner") visit = { ...team, cleaner_name: "Alex", cleaner_profile: {} };
    return { ok: true, json: async () => ({ ok: true, email_sent: true, ...links }) };
  }));
  render(<HelmetProvider><Owner /></HelmetProvider>);
  fireEvent.click(await screen.findByRole("button", { name: /All visits/ }));
  fireEvent.click(await screen.findByRole("button", { name: /Sample Client/ }));
  await screen.findByRole("heading", { name: "Sample Client" });
  await waitFor(() => expect(screen.queryByText("Checking the schedule…")).not.toBeInTheDocument());
  return { calls, writeText };
}
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("owner two-person assignment", () => {
  it("keeps one visit, prevents duplicates and inactive cleaners, and sends both IDs", async () => {
    const { calls } = await setup();
    change("Cleaner", "a");
    const select = screen.getByLabelText(partnerLabel);
    expect(within(select).queryByRole("option", { name: "Alex" })).toBeNull();
    expect(within(select).queryByRole("option", { name: "Drew" })).toBeNull();
    change(partnerLabel, "b");
    change("Cleaner", "b");
    expect(select).toHaveValue("");
    change("Cleaner", "a");
    change(partnerLabel, "b");
    click("Assign & confirm visit");
    expect(await screen.findByText("Room assignments")).toBeInTheDocument();
    expect(calls.filter(c => c.action === "assign_confirm")).toEqual([
      expect.objectContaining({ booking_id: "b1", cleaner_id: "a", partner_id: "b", expected_cleaner_id: "", expected_partner_id: "" }),
    ]);
  });

  it("previews the split before confirming and keeps email-only entry with the owner", async () => {
    const { calls } = await setup(false, undefined, false, true);
    expect(screen.queryByLabelText("Client phone")).toBeNull();
    expect(document.querySelector('a[href^="tel:"],a[href^="sms:"]')).toBeNull();
    expect(document.querySelector('a[href="mailto:client@example.test"]')).not.toBeNull();
    change("Cleaner", "a");
    change(partnerLabel, "b");
    expect(screen.getByText(/You confirm entry by email/)).toBeInTheDocument();
    const preview = screen.getByText("Preview room assignments");
    fireEvent.click(preview);
    expect(preview.parentElement).toHaveTextContent("Alex · Kitchen");
    expect(preview.parentElement).toHaveTextContent("Bailey · Bathroom, Bedroom");
    click("Swap entry duty and room assignments");
    expect(screen.getByLabelText("Cleaner")).toHaveValue("b");
    expect(screen.getByLabelText(partnerLabel)).toHaveValue("a");
    expect(preview.parentElement).toHaveTextContent("Bailey · Kitchen");
    expect(preview.parentElement).toHaveTextContent("Alex · Bathroom, Bedroom");
    expect(calls.some(c => c.action === "assign_confirm")).toBe(false);
  });

  it("checks second assignments on other visits too", async () => {
    await setup(false, undefined, true);
    change("Cleaner", "a");
    change(partnerLabel, "b");
    expect(screen.getByText(/overlapping arrival window/)).toBeInTheDocument();
    change(partnerLabel, "");
    expect(screen.queryByText(/overlapping arrival window/)).toBeNull();
  });

  it("fetches each private URL on demand and never mixes role links", async () => {
    const { calls, writeText } = await setup(true);
    click("Copy link · Bailey");
    await screen.findByText(/Link copied for Bailey/);
    click("Copy link · Alex");
    await screen.findByText(/Link copied for Alex/);
    expect(writeText.mock.calls).toEqual([[second], [lead]]);
    const request = { action: "get_cleaner_link", booking_id: "b1", expected_cleaner_id: "a", expected_partner_id: "b" };
    expect(calls.filter(c => c.action === "get_cleaner_link")).toEqual([request, request]);
    expect(screen.queryByText("View link & message")).toBeNull();
  });

  it.each(["", lead])("blocks an absent or duplicate second URL (%s)", async partner_url => {
    const { writeText } = await setup(true, { url: lead, partner_url });
    click("Copy link · Bailey");
    await screen.findByText(/links couldn’t be verified/);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("can remove a partner without changing the lead or leaving a private URL visible", async () => {
    const { calls, writeText } = await setup(true);
    writeText.mockRejectedValueOnce(new Error("Unavailable"));
    click("Copy link · Bailey");
    expect(await screen.findByDisplayValue(second)).toBeInTheDocument();
    click("Change team");
    expect(screen.getByLabelText(partnerLabel)).toHaveValue("b");
    change(partnerLabel, "");
    click("Change cleaner");
    await screen.findByText("Copy cleaner link");
    expect(screen.queryByDisplayValue(second)).toBeNull();
    expect(calls.find(c => c.action === "set_cleaner")).toMatchObject({
      cleaner_id: "a", partner_id: "", expected_cleaner_id: "a", expected_partner_id: "b",
    });
  });
});
