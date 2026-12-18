import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter } from "react-router-dom";
import Cleaner from "@/pages/Cleaner";

const NOTE = "Dog in yard; office last";
const STALE_NOTE = "Old note: no pets";

function open(method: string | null, reportStatus = "draft") {
  const data = {
    ok: true, confirmed: true, editable: reportStatus === "draft", report_status: reportStatus, owner_note: null,
    visit: {
      service: "Standard", date: "2027-01-15", window: "morning", address: "1 Test Street",
      client_first_name: "Casey", client_phone: "4045550100", no_photo_zones: null,
      entry: { method: null, note: NOTE, secret: null, secret_undecryptable: false },
      entry_choice: { method, detail: null, notes: STALE_NOTE },
    },
    checklist: { rooms: [{ name: "Kitchen", items: [{ label: "Counters wiped", done: false }] }] },
    photos: [],
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => data }));
  return render(<HelmetProvider><MemoryRouter initialEntries={["/cleaner?ct=preparation-note-fixture"]}><Cleaner /></MemoryRouter></HelmetProvider>);
}

afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("cleaner preparation notes without a new entry choice", () => {
  it("keeps the agreed home entry and shows the fresh note without asking for a code", async () => {
    open("home");
    await screen.findByText("Client will be home to let you in.");
    expect(screen.getByText(NOTE)).toBeVisible();
    expect(screen.queryByText(STALE_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText(/No entry code has been provided/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Entry arrangements are still missing/)).not.toBeInTheDocument();
  });

  it("shows the note while explaining that an entry arrangement is still needed", async () => {
    open(null);
    await screen.findByText("Entry arrangements are still missing. Contact the client before you leave.");
    expect(screen.getByRole("link", { name: "Call client Casey" })).toHaveAttribute("href", "tel:+14045550100");
    expect(screen.getByRole("link", { name: "Text client Casey" })).toHaveAttribute("href", "sms:+14045550100");
    expect(screen.getByRole("button", { name: "Copy number" })).toBeVisible();
    expect(screen.getByText(NOTE)).toBeVisible();
    expect(screen.queryByText(STALE_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText(/No entry code has been provided/)).not.toBeInTheDocument();
  });

  it("hides preparation notes after the report is submitted even if an old response still contains them", async () => {
    open("home", "submitted");
    await screen.findByText("Gatehouse received your report. Client email has not been confirmed.");
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText(STALE_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText("Client will be home to let you in.")).not.toBeInTheDocument();
    expect(screen.queryByText(/Call the client at least one hour|Wait 15 minutes/)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "1. Before you go" })).not.toBeInTheDocument();
  });
});
