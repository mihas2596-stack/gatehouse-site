import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter } from "react-router-dom";
import Cleaner from "@/pages/Cleaner";

vi.mock("@/lib/imageConvert", () => ({ convertToJpeg: async () => new Blob(["fixture"], { type: "image/jpeg" }) }));

type PhotoFixture = { id: string; room: string; kind: string; url: string; note: null; created_at: string };
const photo = (id: string, room: string, kind: string): PhotoFixture =>
  ({ id, room, kind, url: "/fixture.jpg", note: null, created_at: "2026-11-03" });

type RoomFixture = { result?: "complete" | "partial" | "skipped"; name: string; items: { label: string; done: boolean }[]; skip_reason?: string };
const makeView = (overrides: {
  no_photo_zones?: string | null;
  rooms?: RoomFixture[];
  photos?: PhotoFixture[];
} = {}) => ({
  ok: true, confirmed: true, editable: true, report_status: "draft", owner_note: null,
  visit: { service: "Standard", date: "2026-11-10", window: "morning", address: "1 Test Street", client_first_name: "Casey", no_photo_zones: overrides.no_photo_zones ?? null },
  checklist: { rooms: overrides.rooms ?? [{ name: "Kitchen", items: [{ label: "Counters wiped", done: false }] }] },
  photos: overrides.photos ?? [],
});

let fixture = makeView();
let posts: Record<string, unknown>[];
// Once true, the refetch GET fails — simulates a flaky connection after
// an upload, so a test can prove the photo still shows optimistically.
let refetchShouldFail = false;
let loseRegisterResponse = false;

beforeEach(() => {
  posts = [];
  fixture = makeView();
  refetchShouldFail = false;
  loseRegisterResponse = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("/api/cleaner?") && !init?.method) {
      if (refetchShouldFail) return { ok: true, json: async () => ({ ok: false, error: "load_failed" }) };
      return { ok: true, json: async () => fixture };
    }
    if (String(url) === "https://upload.example.com/fixture") return { ok: true };
    const body = JSON.parse(String(init?.body ?? "{}")); posts.push(body);
    if (body.action === "photo_register" && loseRegisterResponse) {
      loseRegisterResponse = false;
      throw new Error("Connection interrupted");
    }
    if (body.action === "photo_register") { refetchShouldFail = true; return { ok: true, json: async () => ({ ok: true, photo_id: "photo-new" }) }; }
    return { ok: true, json: async () => ({ ok: true, upload_url: "https://upload.example.com/fixture", storage_path: "visits/test/kitchen/fixture.jpg" }) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const open = () => render(<StrictMode><HelmetProvider><MemoryRouter initialEntries={["/cleaner?ct=test-cleaner-token"]}><Cleaner /></MemoryRouter></HelmetProvider></StrictMode>);

describe("cleaner room outcomes and uploads", () => {
  it("retries an unconfirmed registration using the original upload", async () => {
    loseRegisterResponse = true;
    const { container } = open();
    await screen.findByRole("radio", { name: "Complete" });
    const file = new File(["test"], "kitchen.jpg", { type: "image/jpeg" });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(posts.filter((p) => p.action === "photo_register")).toHaveLength(2));
    expect(posts.filter((p) => p.action === "photo_sign")).toHaveLength(1);
    const registrations = posts.filter((p) => p.action === "photo_register");
    expect(registrations[1].storage_path).toBe(registrations[0].storage_path);
  });

  it("shows task hints and never infers a result from two old photos", async () => {
    fixture = makeView({ photos: [photo("old-b", "Kitchen", "before"), photo("old-a", "Kitchen", "after")] });
    open();
    const complete = await screen.findByRole("radio", { name: "Complete" });
    expect(complete).not.toBeChecked();
    expect(screen.getByText("Counters wiped")).toBeVisible();
    expect(screen.getByRole("button", { name: "Complete 1 more room" })).toBeDisabled();
    fireEvent.click(complete);
    fireEvent.click(screen.getByRole("button", { name: "Finish & send report" }));
    await waitFor(() => expect(posts.filter((p) => p.action === "submit")).toHaveLength(1));
  });

  it("accepts one after photo and still requires a reason for partial work", async () => {
    fixture = makeView({ photos: [photo("a", "Kitchen", "after")] });
    open();
    fireEvent.click(await screen.findByRole("radio", { name: "Partially complete" }));
    expect(screen.getByRole("button", { name: "Complete 1 more room" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("What did you skip and why?"), { target: { value: "The client asked me to leave the shelf alone." } });
    expect(screen.getByRole("button", { name: "Send to Gatehouse for review" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Finish & send report" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Ready to send/)).not.toBeInTheDocument();
  });

  it("a note or a damage photo cannot substitute for an after photo", async () => {
    fixture = makeView({ photos: [photo("b", "Kitchen", "before")] });
    open();
    fireEvent.click(await screen.findByRole("radio", { name: "Complete" }));
    fireEvent.change(screen.getByLabelText("Room note (optional)"), { target: { value: "Old scuff by the sink." } });
    expect(screen.getByText(/Kitchen: Add one after photo/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Complete 1 more room" })).toBeDisabled();
  });

  it("keeps a single-room job on hold even when the client requested the entire skip", async () => {
    open();
    fireEvent.click(await screen.findByRole("radio", { name: "Skipped" }));
    fireEvent.change(screen.getByLabelText("What did you skip and why?"), { target: { value: "Client cancelled." } });
    fireEvent.click(screen.getByLabelText("The client asked me to skip this room"));
    expect(screen.getByRole("button", { name: "No cleaning completed" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Finish & send report" })).not.toBeInTheDocument();
  });

  it("requires the client's request or an owner decision for a skipped room", async () => {
    fixture = makeView({
      rooms: [
        { name: "Kitchen", items: [{ label: "Counters wiped", done: false }] },
        { name: "Bathroom", items: [{ label: "Sink cleaned", done: true }], result: "complete" },
      ],
      photos: [photo("bath", "Bathroom", "after")],
    });
    open();
    const kitchen = (await screen.findByText("Kitchen", { selector: "strong" })).closest("details")!;
    fireEvent.click(within(kitchen).getByLabelText("Skipped"));
    fireEvent.change(screen.getByLabelText("What did you skip and why?"), { target: { value: "Client was on a call." } });
    expect(screen.getByRole("button", { name: "Waiting for Gatehouse" })).toBeDisabled();
    fireEvent.click(screen.getByLabelText("The client asked me to skip this room"));
    expect(screen.getByRole("button", { name: "Send to Gatehouse for review" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Finish & send report" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Ready to send/)).not.toBeInTheDocument();
  });

  it("honors a no-photo room while still requiring its result", async () => {
    fixture = makeView({ no_photo_zones: "Kitchen" });
    const { container } = open();
    const complete = await screen.findByRole("radio", { name: "Complete" });
    expect(container.querySelectorAll('input[type=file]')).toHaveLength(0);
    expect(complete).not.toBeChecked();
    fireEvent.click(complete);
    expect(screen.getByRole("button", { name: "Finish & send report" })).toBeEnabled();
  });

  it("a registered after photo immediately counts even when the refetch fails", async () => {
    // jsdom has no createObjectURL; stub it so the optimistic path runs.
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", { value: () => "blob:test-kitchen-before", configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: () => {}, configurable: true });
    try {
      const { container } = open();
      const checkbox = await screen.findByRole("radio", { name: "Complete" });
      fireEvent.click(checkbox);
      // Upload via the after-photo camera input.
      const input = container.querySelector('input[capture="environment"]') as HTMLInputElement;
      expect(input).not.toBeNull();
      const file = new File(["fixture"], "photo.jpg", { type: "image/jpeg" });
      fireEvent.change(input, { target: { files: [file] } });
      // The register succeeded but the refetch fails (refetchShouldFail
      // is set by the register mock) — the photo must still show, from
      // the optimistic entry, and the checklist must unlock.
      await waitFor(() => expect(screen.getByAltText("Kitchen after")).toBeInTheDocument());
      expect(screen.getByText(/We couldn't refresh all visit details/)).toBeVisible();
      expect(checkbox).toBeEnabled();
      // A confirmed upload counts even when a later refresh fails.
      expect(screen.getByRole("button", { name: "Finish & send report" })).toBeEnabled();
      expect(screen.queryByText("Take before photo")).not.toBeInTheDocument();
      expect(posts.filter((p) => p.action === "photo_register")).toHaveLength(1);
      // No duplicate-guard error for the photo that just saved.
      expect(screen.queryByText(/same photo you already added/)).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(URL, "createObjectURL", { value: origCreate, configurable: true });
      Object.defineProperty(URL, "revokeObjectURL", { value: origRevoke, configurable: true });
    }
  });
});
