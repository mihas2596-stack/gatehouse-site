import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Visit from "@/pages/Visit";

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
