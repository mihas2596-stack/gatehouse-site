import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Visit from "@/pages/Visit";
import Report from "@/pages/Report";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const booking = { service: "Standard", confirmed_date: "2026-10-01", first: "$129", window: "morning" };
const report = { ok: true, state: "awaiting", amount: "$129", photo_items: [], checklist: { rooms: [] } };
const openVisit = () => render(<MemoryRouter initialEntries={["/visit?bt=client-test"]}><Visit /></MemoryRouter>);

describe("client readiness", () => {
  it("lets a customer save entry for a scheduled re-clean while payment is paused", async () => {
    const data = { ok: true, state: "issue_open", booking, entry_available: true,
      entry: { available: true, method: null, note: "", has_secret: false } };
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith("/api/report?")) return { ok: true, json: async () => ({ ...report, state: "issue_open" }) };
      if (init?.method === "POST") {
        requests.push(JSON.parse(String(init.body)));
        return { ok: true, json: async () => ({ ...data, entry: { ...data.entry, method: "home" } }) };
      }
      return { ok: true, json: async () => data };
    }));
    openVisit();
    const entry = await screen.findByRole("region", { name: "Home entry" });
    expect(within(entry).getByText(/for your re-clean/)).toBeInTheDocument();
    fireEvent.click(within(entry).getByRole("button", { name: "Add entry instructions" }));
    fireEvent.click(within(entry).getByRole("radio", { name: /be home to let/ }));
    fireEvent.click(within(entry).getByRole("button", { name: "Save entry choice" }));
    expect(await within(entry).findByText("Entry instructions saved.")).toBeInTheDocument();
    expect(requests).toEqual([{ bt: "client-test", action: "save_entry", method: "home", note: "", secret: "" }]);
  });

  it("shows refunded as terminal without a future card charge", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, json: async () => String(url).startsWith("/api/report?")
      ? { ...report, state: "refunded" }
      : { ok: true, state: "refunded", booking, has_card: true, card_confirmed: true, card_brand: "visa", card_last4: "4242" } })));
    openVisit();
    expect(await screen.findByRole("heading", { name: "Refunded", level: 1 })).toBeInTheDocument();
    expect(await screen.findByText(/Refunded — no charge/)).toBeInTheDocument();
    expect(screen.queryByText("Card we'll charge")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve.*pay/ })).not.toBeInTheDocument();
  });

  it("refreshes the embedded report when the visit Refresh button is used", async () => {
    let reportState = "issue_open";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, json: async () => String(url).startsWith("/api/report?")
      ? { ...report, state: reportState }
      : { ok: true, state: "issue_open", booking } })));
    openVisit();
    expect(await screen.findByText(/Your card is charged only if you approve/)).toBeInTheDocument();
    reportState = "waived";
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/No charge for this visit/)).toBeInTheDocument();
  });

  it.each(["visit", "report"])("%s explains an issue that arrived while payment was already running", async (page) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, json: async () => String(url).startsWith("/api/report?")
      ? { ...report, state: "issue_open", payment_in_flight: true }
      : { ok: true, state: "issue_open", booking } })));
    render(<MemoryRouter initialEntries={[`/${page}?bt=client-test`]}>{page === "visit" ? <Visit /> : <Report />}</MemoryRouter>);
    expect(await screen.findByText(/A payment was already in progress and may still complete/)).toBeInTheDocument();
    expect(screen.queryByText("Your card is charged only if you approve the report.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resolve issue.*pay/ })).not.toBeInTheDocument();
  });

  it.each(["visit", "report"])("%s retains an issue request ID when the first response is lost", async (page) => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/report" && init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        if (bodies.length === 1) throw new Error("response lost");
        return { ok: true, json: async () => ({ ...report, state: "issue_open", already: true, issue_replayed: true }) };
      }
      return { ok: true, json: async () => String(url).startsWith("/api/report?")
        ? { ...report, checklist: { rooms: [{ name: "Kitchen", items: [{ label: "Sink", done: true }] }] } }
        : { ok: true, state: "report_sent", booking } };
    }));
    render(<MemoryRouter initialEntries={[`/${page}?bt=client-test`]}>{page === "visit" ? <Visit /> : <Report />}</MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Report an issue" }));
    fireEvent.change(screen.getByLabelText("What isn't right?"), { target: { value: "The kitchen sink needs another wipe." } });
    const send = screen.getByRole("button", { name: /Send.*(issue|pause|payment)/i });
    fireEvent.click(send);
    await waitFor(() => expect(send).not.toBeDisabled());
    fireEvent.click(send);
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[0].issue_request_id).toEqual(expect.any(String));
    expect(bodies[1].issue_request_id).toBe(bodies[0].issue_request_id);
    expect(await screen.findByText(page === "visit" ? /Issue received. Automatic payment is paused/ : /Your payment is paused/)).toBeInTheDocument();
    expect(screen.queryByText(/couldn't save your note/)).not.toBeInTheDocument();
  });

  it("an old report link for a cancelled visit has no payment action", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ...report, state: "cancelled" }) })));
    render(<MemoryRouter initialEntries={["/report?bt=client-test"]}><Report /></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "Visit cancelled" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View my visit" })).toHaveAttribute("href", "/visit?bt=client-test");
    expect(screen.queryByRole("button", { name: /Approve.*pay/ })).not.toBeInTheDocument();
  });
});
