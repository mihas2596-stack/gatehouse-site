import { describe, expect, it, vi, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { OwnerInquiries } from "../components/OwnerInquiries";
import { ownerInquiry, recordInquiry } from "../../api/_inquiries";
import { dbInsert, dbSelectStrict, dbUpdateReturning } from "../../api/_db";

vi.mock("../../api/_db", () => ({
  dbInsert: vi.fn(), dbSelectStrict: vi.fn(), dbUpdateReturning: vi.fn(),
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.resetAllMocks(); });
const edit = { action: "inquiry_update", id: "10000000-0000-4000-8000-100000000000",
  updated_at: "2026-12-28T10:20:30.123456+00:00", estimate_cents: 30000, status: "waiting_cleaner" };
describe("private contact inquiries", () => {
  it("recognizes a retry only when the stored record exists", async () => {
    vi.mocked(dbInsert).mockResolvedValue(null);
    vi.mocked(dbSelectStrict).mockResolvedValueOnce({ ok: true, rows: [{ id: edit.id }] })
      .mockResolvedValueOnce({ ok: false, rows: [] });
    expect(await recordInquiry(edit.id, { name: "Test" })).toBe(true);
    expect(await recordInquiry(edit.id, { name: "Test" })).toBe(false);
    expect(vi.mocked(dbInsert).mock.calls[0]).toEqual(vi.mocked(dbInsert).mock.calls[1]);
  });
  it("rejects invalid estimates and prevents stale edits", async () => {
    const json = vi.fn();
    await ownerInquiry({ ...edit, estimate_cents: -1 }, json);
    expect(json).toHaveBeenCalledWith(400, expect.anything());
    expect(dbUpdateReturning).not.toHaveBeenCalled();
    vi.mocked(dbUpdateReturning).mockResolvedValue([]);
    await ownerInquiry(edit, json);
    expect(dbUpdateReturning).toHaveBeenCalledWith("gh_inquiries", "id=eq." + edit.id + "&updated_at=eq." + encodeURIComponent(edit.updated_at),
      { status: edit.status, estimate_cents: 30000 });
    expect(json).toHaveBeenLastCalledWith(409, expect.anything());
  });
  it("only saves an internal estimate and shows edit conflicts", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true,
      items: [{ ...edit, created_at: edit.updated_at, name: "Example", status: "new", estimate_cents: null }] }) })
      .mockResolvedValueOnce({ status: 409 });
    vi.stubGlobal("fetch", fetcher);
    render(<OwnerInquiries headers={() => ({})} />);
    fireEvent.click(await screen.findByText(/Website inquiries · 1 open/));
    fireEvent.click(screen.getByText("Example"));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: edit.status } });
    fireEvent.change(screen.getByLabelText(/Private estimate/), { target: { value: "300" } });
    fireEvent.click(screen.getByText("Save inquiry"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Refresh/));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual(edit);
  });
});
