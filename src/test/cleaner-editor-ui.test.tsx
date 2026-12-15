import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter } from "react-router-dom";
import Cleaner from "@/pages/Cleaner";

vi.mock("@/lib/imageConvert", () => ({ convertToJpeg: async () => new Blob(["fixture"], { type: "image/jpeg" }) }));
const view = () => ({
  ok: true, confirmed: true, editable: true, report_status: "draft", owner_note: null,
  visit: { service: "Standard", date: "2026-11-10", window: "morning", address: "1 Test Street", client_first_name: "Casey", no_photo_zones: "Bedrooms" },
  checklist: { rooms: [
    { name: "Kitchen", items: [{ label: "Counters wiped", done: false }] },
    { name: "Bedrooms", result: "complete", items: [{ label: "Bed made", done: false }], skip_reason: "Client requested no photos" },
  ] },
  photos: [
    { id: "photo-0", room: "Kitchen", kind: "before", url: "/fixture.jpg", note: null, created_at: "2026-11-03" },
    { id: "photo-1", room: "Kitchen", kind: "after", url: "/fixture.jpg", note: null, created_at: "2026-11-03" },
  ],
});
let posts: Record<string, unknown>[];
let holdSave: ((ok: boolean) => void) | null;
let reads: number;
let delaySaves: boolean;
let failUpload: boolean;

beforeEach(() => {
  posts = []; holdSave = null; reads = 0; delaySaves = false; failUpload = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("/api/cleaner?") && !init?.method) {
      reads++;
      // Deliberately old server snapshot after a photo upload.
      return { ok: true, json: async () => view() };
    }
    if (String(url) === "https://upload.example.com/fixture") return { ok: !failUpload };
    const body = JSON.parse(String(init?.body ?? "{}")); posts.push(body);
    if (body.action === "checklist" && delaySaves) {
      const ok = await new Promise<boolean>((resolve) => { holdSave = resolve; });
      return { ok, json: async () => ({ ok }) };
    }
    return { ok: true, json: async () => ({ ok: true, upload_url: "https://upload.example.com/fixture", storage_path: "visits/test/kitchen/fixture.jpg" }) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const open = () => render(<StrictMode><HelmetProvider><MemoryRouter initialEntries={["/cleaner?ct=test-cleaner-token"]}><Cleaner /></MemoryRouter></HelmetProvider></StrictMode>);

describe("cleaner editor with delayed network responses", () => {
  it("opens only one room, keeps completed rooms available, and focuses the selected room", async () => {
    const { container } = open();
    const progress = await screen.findByRole("progressbar", { name: "Rooms ready" });
    expect(progress).toHaveAttribute("value", "1");
    const summaries = [...container.querySelectorAll("details > summary")];
    const kitchen = summaries.find((s) => s.textContent?.startsWith("Kitchen"))!;
    const bedrooms = summaries.find((s) => s.textContent?.startsWith("Bedrooms"))!;
    expect(kitchen).toHaveAttribute("aria-expanded", "true");
    expect(bedrooms).toHaveAttribute("aria-expanded", "false");
    expect(bedrooms).toHaveTextContent("Ready");
    fireEvent.click(bedrooms);
    expect(kitchen).toHaveAttribute("aria-expanded", "false");
    expect(bedrooms).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(bedrooms).toHaveFocus());
    fireEvent.click(screen.getByRole("button", { name: "Next room — Kitchen" }));
    await waitFor(() => expect(kitchen).toHaveFocus());
    expect(bedrooms).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps retry next to the failed room photo and clears the error after retry", async () => {
    failUpload = true;
    const { container } = open();
    await screen.findByRole("progressbar", { name: "Rooms ready" });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["photo"], "test.jpg", { type: "image/jpeg" })] } });
    const retry = await screen.findByRole("button", { name: /^Retry$/ });
    expect(retry.closest('details')?.querySelector('summary')).toHaveTextContent("Kitchen");
    expect(retry.closest('details')?.querySelector('summary')).toHaveTextContent("Photo needs retry");
    failUpload = false;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Retry$/ })).not.toBeInTheDocument());
  });

  it("does not send a report while an extra photo failed, even if a room already has an after photo", async () => {
    failUpload = true;
    const { container } = open();
    fireEvent.click((await screen.findAllByRole("radio", { name: "Complete" }))[0]);
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["photo"], "extra.jpg", { type: "image/jpeg" })] } });
    const finish = await screen.findByRole("button", { name: "Review failed photos" });
    expect(finish).toBeDisabled();
    fireEvent.click(finish);
    expect(posts.filter((p) => p.action === "submit")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.getByRole("button", { name: "Finish & send report" })).toBeEnabled();
  });

  it("offers only after photo capture for current work", async () => {
    const { container } = open();
    await screen.findByRole("progressbar", { name: "Rooms ready" });
    expect(screen.queryByText("Existing damage before cleaning")).not.toBeInTheDocument();
    expect(screen.queryByText("Take damage photo")).not.toBeInTheDocument();
    expect(container.querySelectorAll('input[type="file"]')).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Visit guide" }));
    expect(screen.queryByText(/Take a before photo/)).not.toBeInTheDocument();
    expect(screen.getByText(/Reply “I’ll take it” to accept/)).toBeVisible();
  });

  it("offers no photo controls in a restricted room and explains the alternative", async () => {
    const { container } = open();
    (await screen.findAllByRole("radio", { name: "Complete" }))[0];
    const room = [...container.querySelectorAll("details")].find((e) => e.querySelector("summary")?.textContent?.startsWith("Bedrooms"))!;
    expect(room.querySelectorAll('input[type="file"]')).toHaveLength(0);
    expect(room.textContent).toContain("No photos in this room.");
  });

  it("photo refresh does not replace unsaved checklist edits with an older snapshot", async () => {
    const { container } = open();
    const checkbox = (await screen.findAllByRole("radio", { name: "Complete" }))[0];
    fireEvent.click(checkbox);
    expect(screen.getByText("Saving…")).toBeInTheDocument();
    const oldReads = reads;
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["photo"], "test.jpg", { type: "image/jpeg" })] } });
    await waitFor(() => expect(reads).toBeGreaterThan(oldReads));
    expect(checkbox).toBeChecked();
  });

  it("Finish waits for the queued save instead of publishing before it completes", async () => {
    delaySaves = true;
    open();
    fireEvent.click((await screen.findAllByRole("radio", { name: "Complete" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Finish & send report" }));
    await waitFor(() => expect(holdSave).not.toBeNull());
    expect(posts.filter((p) => p.action === "submit")).toHaveLength(0);
    holdSave!(true);
    await waitFor(() => expect(posts.filter((p) => p.action === "submit")).toHaveLength(1));
    const submitted = posts.find((p) => p.action === "submit") as { checklist: ReturnType<typeof view>["checklist"] };
    expect(submitted.checklist.rooms[0].result).toBe("complete");
  });
});

describe("removing a required after photo", () => {
  async function removeKitchenPhoto() {
    fireEvent.click(await screen.findByRole("button", { name: "Remove photo" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove photo" }));
  }

  it("waits for deletion, then requires a replacement before sending", async () => {
    const original = globalThis.fetch;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (JSON.parse(String(init?.body ?? "{}")).action === "photo_delete") await pending;
      return original(url, init);
    }));
    open();
    fireEvent.click((await screen.findAllByRole("radio", { name: "Complete" }))[0]);
    expect(screen.getByRole("button", { name: "Finish & send report" })).toBeEnabled();
    await removeKitchenPhoto();
    const finish = screen.getByRole("button", { name: "Removing photo…" });
    expect(finish).toBeDisabled();
    fireEvent.click(finish);
    await act(async () => { release(); });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove photo" })).toBeNull());
    expect(screen.getByRole("button", { name: "Complete 1 more room" })).toBeDisabled();
    expect(posts.some((p) => p.action === "submit")).toBe(false);
  });

  it("discards a delayed refresh from before the removal", async () => {
    open();
    await screen.findByRole("button", { name: "Remove photo" });
    const original = globalThis.fetch;
    let release!: () => void;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (!init?.method) await new Promise<void>((resolve) => { release = resolve; });
      return original(url, init);
    }));
    fireEvent(document, new Event("visibilitychange"));
    await removeKitchenPhoto();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove photo" })).toBeNull());
    await act(async () => { release(); });
    expect(screen.queryByRole("button", { name: "Remove photo" })).toBeNull();
  });

  it("blocks Finish until a lost removal response can be checked", async () => {
    open();
    fireEvent.click((await screen.findAllByRole("radio", { name: "Complete" }))[0]);
    const original = globalThis.fetch;
    let offline = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (offline && (!init?.method || JSON.parse(String(init.body)).action === "photo_delete")) throw new Error("offline");
      return original(url, init);
    }));
    await removeKitchenPhoto();
    expect(await screen.findByRole("button", { name: "Refresh photos before sending" })).toBeDisabled();
    offline = false;
    fireEvent.click(screen.getByRole("button", { name: "Refresh photos" }));
    expect(await screen.findByText(/The photo is still in the report/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove photo" })).toBeEnabled();
    expect(posts.some((p) => p.action === "submit")).toBe(false);
  });
});
