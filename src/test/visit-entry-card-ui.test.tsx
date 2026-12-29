import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Visit from "@/pages/Visit";
import { fmtDateUS } from "@/lib/formatDate";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });

const visit = {
  ok: true, state: "confirmed", entry_available: true,
  booking: { service: "Standard", confirmed_date: "2099-12-01", window: "morning", first: "$129" },
  cleaner: { name: "Sam" },
  entry: { available: true, method: null, note: "", has_secret: false, expires_at: null },
};

const open = () => render(<MemoryRouter initialEntries={["/visit?bt=test-booking"]}><Visit /></MemoryRouter>);

describe("client entry card", () => {
  it("shows one prominent action, keeps advice closed, and confirms only the saved response", async () => {
    const calls: object[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith("/api/visit?")) return { ok: true, json: async () => visit };
      if (String(url) === "/api/visit" && init?.method === "POST") {
        calls.push(JSON.parse(String(init.body)));
        return { ok: true, json: async () => ({ ...visit, entry: { ...visit.entry, method: "home" } }) };
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    open();
    const card = await screen.findByRole("region", { name: "Home entry" });
    const add = within(card).getByRole("button", { name: "Add entry instructions" });
    expect(add).toHaveAttribute("aria-expanded", "false");
    expect(within(card).queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(screen.getByText("Before your visit").closest("details")).not.toHaveAttribute("open");
    fireEvent.click(add);
    expect(add).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(within(card).getByRole("radio", { name: /be home to let/ }));
    fireEvent.click(within(card).getByRole("button", { name: "Save entry choice" }));
    expect(await within(card).findByText("Entry instructions saved.")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Edit entry instructions" })).toHaveAttribute("aria-expanded", "false");
    expect(calls).toEqual([{ bt: "test-booking", action: "save_entry", method: "home", note: "", secret: "" }]);
  });

  it("does not describe a parking note as complete entry", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({
      ...visit, entry: { ...visit.entry, method: "arrange", note: "Please park outside" },
    }) })));
    open();
    expect(await screen.findByRole("button", { name: "Add entry instructions" })).toBeInTheDocument();
    expect(screen.queryByText("Entry instructions saved.")).not.toBeInTheDocument();
  });

  it("does not offer the entry editor before the server grants access", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ...visit, entry_available: false }) })));
    open();
    expect(await screen.findByText(/once your cleaner is assigned/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add entry instructions" })).not.toBeInTheDocument();
  });
});


describe("optional visit preparation", () => {
  it.each([null, "home", "arrange"])("saves a note without changing the %s entry choice or sending any code", async (method) => {
    let current = { ...visit, entry: { ...visit.entry, method, has_secret: method === "arrange" } };
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        requests.push(body);
        current = { ...current, entry: { ...current.entry, note: body.notes } };
      }
      return { ok: true, json: async () => current };
    }));
    open();
    const note = await screen.findByRole("textbox", { name: "Anything we should know about access, pets, or rooms to clean last?" });
    fireEvent.change(note, { target: { value: "The dog stays in the yard. Clean the office last." } });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    expect(await screen.findByText("Your note is saved for this visit.")).toBeInTheDocument();
    expect(requests).toEqual([{ bt: "test-booking", action: "update_access", notes: "The dog stays in the yard. Clean the office last." }]);
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByDisplayValue("The dog stays in the yard. Clean the office last.")).toBeInTheDocument();
    if (method === null) expect(screen.queryByText("Entry instructions saved.")).not.toBeInTheDocument();
  });

  it("keeps an unsaved note on failure and does not claim it was saved", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
      ? { ok: false, json: async () => ({ ok: false, error: "db_error" }) }
      : { ok: true, json: async () => visit }));
    open();
    fireEvent.change(await screen.findByRole("textbox", { name: /Anything we should know/ }), { target: { value: "Office last" } });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    expect(await screen.findByText(/Something went wrong/)).toBeInTheDocument();
    expect(screen.getByDisplayValue("Office last")).toBeInTheDocument();
    expect(screen.queryByText("Your note is saved for this visit.")).not.toBeInTheDocument();
  });

  it.each(["card_needed", "awaiting_confirmation"])("shows the exact unconfirmed status and no preparation fields for %s", async (state) => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ...visit, state, entry_available: false, booking: { requested_date: "2099-12-01" } }) })));
    open();
    expect(await screen.findByRole("heading", { name: "Requested — not confirmed yet" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /Anything we should know/ })).not.toBeInTheDocument();
  });
});

describe("entry permission for a visit coordinated by email", () => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const emailVisit = {
    ...visit, email_only: true, entry_ready: true, email_access_can_confirm: true, email_access_confirmed: false,
    entry_revision: "entry-v1", entry_date: today, booking: { ...visit.booking, first: "$300", service: "Deep clean", confirmed_date: today, window: "midday" },
    cleaner: { name: "Sam & Jan", lead_name: "Sam" },
    entry: { ...visit.entry, method: "arrange", has_secret: true },
    entry_choice: { method: "arrange_before", detail: "lockbox", notes: null },
  };
  const confirmation = { name: "Confirm access for today" };

  it("saves shared instructions separately from the lead's note and never posts the entry details", async () => {
    let current = { ...emailVisit, team_note: "", team_note_version: "initial",
      entry: { ...emailVisit.entry, note: "Use the side gate" } };
    const writes: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        current = { ...current, team_note: body.team_note, team_note_version: "v2" };
      }
      return { ok: true, json: async () => current };
    }));
    open();
    fireEvent.click(await screen.findByText("Cleaning instructions for both cleaners"));
    const field = screen.getByLabelText("Room locations, pets or cleaning order");
    expect(field).toHaveValue("");
    fireEvent.change(field, { target: { value: "Clean upstairs last." } });
    fireEvent.click(screen.getByRole("button", { name: "Save team instructions" }));
    expect(await screen.findByText("Instructions saved for both cleaners.")).toBeVisible();
    expect(writes).toEqual([{ action: "save_team_note", bt: "test-booking", entry_revision: "entry-v1",
      team_note: "Clean upstairs last.", team_note_version: "initial" }]);
    expect(screen.getByDisplayValue("Use the side gate")).toBeInTheDocument();
    expect(field).toHaveValue("Clean upstairs last.");
  });

  it("keeps saving a lockbox code and giving permission separate, then clears permission on removal", async () => {
    const calls: Record<string, unknown>[] = [];
    const empty = { ...emailVisit, entry: visit.entry, entry_ready: false, email_access_can_confirm: false };
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return { ok: true, json: async () => empty };
      const payload = JSON.parse(String(init.body));
      calls.push(payload);
      const response = payload.action === "delete_entry" ? { ...empty, entry_revision: "entry-v3", entry_choice: null } :
        { ...emailVisit, entry_revision: "entry-v2", lockup_requested: true, email_access_confirmed: payload.action === "confirm_access" };
      return { ok: true, json: async () => response };
    }));
    const { container } = open();
    const card = await screen.findByRole("region", { name: "Home entry" });
    expect(within(card).queryByRole("button", confirmation)).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Add entry instructions" }));
    fireEvent.click(within(card).getByLabelText(/No one will be home/));
    const code = within(card).getByLabelText(/Entry details \(private/);
    expect(code).toHaveAttribute("type", "password");
    expect(card).toHaveTextContent(/temporary guest code that works only during this visit/);
    fireEvent.change(code, { target: { value: "demo-key" } });
    fireEvent.click(within(card).getByRole("button", { name: "Save entry details" }));
    const button = await within(card).findByRole("button", confirmation);
    expect(calls).toEqual([{ bt: "test-booking", action: "save_entry", entry_revision: "entry-v1", method: "arrange", note: "", secret: "demo-key", secret_action: "replace", lockup_on: today }]);
    expect(code).toHaveValue("");
    expect(container).not.toHaveTextContent("demo-key");
    expect(card).toHaveTextContent("Your cleaner will use the lockbox.");
    expect(card).toHaveTextContent("11 AM–2 PM ET");
    expect(button).toHaveAccessibleDescription(/does not authorize payment/);
    expect(container).not.toHaveTextContent("Access confirmed for today.");
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await within(card).findByText("Access confirmed for today.")).toBeVisible();
    expect(within(card).queryByRole("button", confirmation)).toBeNull();
    expect(calls.slice(1)).toEqual([{ bt: "test-booking", action: "confirm_access", entry_revision: "entry-v2" }]);
    fireEvent.click(within(card).getByRole("button", { name: "Edit entry instructions" }));
    fireEvent.click(within(card).getByRole("button", { name: "Remove entry arrangement" }));
    await within(card).findByText(/Save your entry details first/);
    expect(card).toHaveTextContent("Entry instructions removed.");
    expect(calls[2]).toEqual({ bt: "test-booking", action: "delete_entry", entry_revision: "entry-v2" });
    expect(card).not.toHaveTextContent("Access confirmed for today.");
    expect(within(card).queryByRole("button", confirmation)).toBeNull();
    expect(container.querySelector('a[href^="tel:"]')).toBeNull();
  });

  it.each([
    { preview: true }, { entry_ready: false }, { entry_revision: null },
    { email_access_can_confirm: false }, { entry_available: false },
    { cleaning_started: true }, { report_preparing: true }, { email_only: false },
  ])("cannot offer approval when not eligible: %o", async patch => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ...emailVisit, ...patch }) })));
    open();
    await screen.findByRole("region", { name: "Confirmed visit details" });
    expect(screen.queryByRole("button", confirmation)).toBeNull();
  });

  it("keeps new details separate from the saved arrangement and allows a person to provide entry without a code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({
      ...emailVisit, entry: { ...visit.entry, method: "someone" }, entry_choice: { method: "other_person" },
    }) })));
    open();
    await screen.findByRole("button", confirmation);
    expect(screen.getByText(/Someone will meet your cleaner/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Edit entry instructions" }));
    expect(screen.queryByRole("button", confirmation)).toBeNull();
    fireEvent.click(screen.getByLabelText(/I’ll arrange entry before/));
    fireEvent.change(screen.getByLabelText(/Entry details \(private/), { target: { value: "new-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Hide entry settings" }));
    expect(screen.queryByRole("button", confirmation)).toBeNull();
    expect(screen.getByText(/Save your changes or refresh/)).toBeVisible();
  });

  it("reloads revised instructions on a conflict without claiming or retrying confirmation", async () => {
    const revised = { ...emailVisit, entry: visit.entry, entry_revision: "entry-v2", email_access_can_confirm: false, entry_ready: false };
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => emailVisit })
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: "entry_changed" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => revised });
    vi.stubGlobal("fetch", request);
    open();
    fireEvent.click(await screen.findByRole("button", confirmation));
    expect(await screen.findByText(/Review the latest details/)).toBeVisible();
    expect(screen.queryByText("Access confirmed for today.")).toBeNull();
    expect(screen.queryByRole("button", confirmation)).toBeNull();
    expect(request.mock.calls.map(([,init]) => init.method)).toEqual(["GET","POST","GET"]);
  });

  it("never carries an unsaved code to a changed assignment on a background refresh", async () => {
    const revised = { ...emailVisit, entry_revision: "entry-v2", cleaner: { name: "New team" }, entry: visit.entry, entry_ready: false };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({ ok: true, json: async () => emailVisit })
      .mockResolvedValue({ ok: true, json: async () => revised }));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Edit entry instructions" }));
    fireEvent.change(screen.getByLabelText(/Entry details \(private/), { target: { value: "unused-test-code" } });
    fireEvent(document, new Event("visibilitychange"));
    await screen.findByText("New team");
    expect(screen.queryByRole("button", confirmation)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add entry instructions" }));
    expect(screen.getByLabelText(/Entry details \(private/)).toHaveValue("");
  });

  it("shows only the new date for a scheduled re-clean without copying the original arrival window", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, json: async () => url.startsWith("/api/report?")
      ? { ok: true, state: "issue_open", photo_items: [], checklist: { rooms: [] } }
      : { ...emailVisit, state: "issue_open", booking: visit.booking, entry_date: today } })));
    open();
    const card = await screen.findByRole("region", { name: "Home entry" });
    expect(within(card).getByRole("button", confirmation)).toBeVisible();
    expect(card).toHaveTextContent(fmtDateUS(today));
    expect(card).not.toHaveTextContent(/Dec 1, 2099|AM|PM/);
  });

  it("does not offer confirmation while a rejected note needs correcting", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => emailVisit })
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: "secret_in_note" }) });
    vi.stubGlobal("fetch", request);
    open();
    await screen.findByRole("button", confirmation);
    fireEvent.click(screen.getByText("Add a note for your cleaner"));
    fireEvent.change(screen.getByLabelText(/Anything we should know/), { target: { value: "Simulated rejected note" } });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    expect(await screen.findByText(/Keep codes out of notes/)).toBeVisible();
    expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
      action: "update_access", bt: "test-booking", entry_revision: "entry-v1", notes: "Simulated rejected note",
    });
    expect(screen.queryByRole("button", confirmation)).toBeNull();
    expect(screen.queryByText("Your note is saved for this visit.")).toBeNull();
  });

  it("allows revocation during cleaning without a new permission request", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({
      ...emailVisit, cleaning_started: true, entry_changed_after_start: true, email_access_confirmed: true,
    }) })));
    open();
    expect(await screen.findByText(/Entry changed during cleaning/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Edit entry instructions" }));
    expect(screen.getByRole("button", { name: "Remove entry arrangement" })).toBeEnabled();
    expect(screen.queryByRole("button", confirmation)).toBeNull();
    expect(screen.queryByText(/will call|Access confirmed for today/)).toBeNull();
  });
});
