import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Visit from "@/pages/Visit";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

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
