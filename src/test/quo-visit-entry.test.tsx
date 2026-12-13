import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import QuoVisitEntry from "@/pages/QuoVisitEntry";
import Visit from "@/pages/Visit";
vi.mock("@/components/SEO", () => ({ default: () => null }));

const receipt = "v2.isolated-test-token";
const token = "s".repeat(21) + "A";
function Location() { const {pathname, hash, search} = useLocation(); return <output>{pathname + search + hash}</output>; }
function renderLink(ref = token) {
  render(<MemoryRouter initialEntries={[`/v#${ref}`]}><Location /><Routes>
    <Route path="/v" element={<QuoVisitEntry />} /><Route path="/visit" element={<Visit />} />
  </Routes></MemoryRouter>);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); sessionStorage.clear(); });

it("exchanges the fragment in a POST body and opens the correct visit when browser storage is blocked", async () => {
  const network = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/visit?quo_link=1" && init?.method === "POST" && JSON.parse(String(init.body)).token === token) {
      return { ok: true, status: 200, json: async () => ({ bt: receipt }) };
    }
    if (url === "/api/visit?view=customer" && new Headers(init?.headers).get("Authorization") === "Bearer " + receipt) return { ok: true, json: async () => ({ ok: true, state: "awaiting_confirmation", booking: { service: "Standard" } }) };
    throw new Error("Unexpected request");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error("storage disabled"); });
  vi.stubGlobal("fetch", network);
  renderLink();
  await waitFor(() => expect(screen.getByText("/visit", { selector: "output" })).toBeInTheDocument());
  await waitFor(() => expect(network).toHaveBeenCalledWith("/api/visit?view=customer", {
    method: "GET", headers: { Authorization: "Bearer " + receipt }, cache: "no-store", redirect: "error",
  }));
  expect(network.mock.calls.some(([url]) => url.includes(receipt))).toBe(false);
  expect(network.mock.calls.some(([url]) => url.includes(token))).toBe(false);
});

it("allows retry without resubmitting a booking and never opens an older stored visit", async () => {
  sessionStorage.setItem("gh_visit_bt", "other-booking");
  const network = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValueOnce({ ok: false, status: 410 });
  vi.stubGlobal("fetch", network);
  renderLink();
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await screen.findByText(/private link is no longer available/)).toBeInTheDocument();
  expect(network).toHaveBeenCalledTimes(2);
  expect(network.mock.calls.every(([url]) => url === "/api/visit?quo_link=1")).toBe(true);
});

it("handles missing or corrupted fragments before consulting stored visits or the server", async () => {
  sessionStorage.setItem("gh_visit_bt", "other-booking");
  const network = vi.fn(); vi.stubGlobal("fetch", network);
  renderLink("broken");
  expect(await screen.findByText(/private link is no longer available/)).toBeInTheDocument();
  expect(network).not.toHaveBeenCalled();
});
