import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Quote from "@/pages/Quote";
import SaveCard from "@/pages/SaveCard";
import ThankYou from "@/pages/ThankYou";
import { requestJson } from "@/lib/requestJson";
import { fillVisitDetails } from "./quote-form";

vi.mock("@/components/SEO", () => ({ default: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("booking connection recovery", () => {
  it("aborts a stalled response body and returns control to the caller", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      signal = init.signal;
      return { ok: true, json: () => new Promise(() => {}) };
    }));
    const pending = requestJson("/api/example", {}, 100);
    const rejected = expect(pending).rejects.toThrow("request_timeout");
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(signal?.aborted).toBe(true);
  });

  it("re-enables a stalled booking submit and retries the same request id", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    render(<MemoryRouter initialEntries={["/quote"]}><Quote /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
    fillVisitDetails();
    fireEvent.click(document.getElementById("b-photo")!);
    fireEvent.click(document.getElementById("b-terms")!);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send request" })); });
    // Web Crypto can finish the request signature after React has flushed the click.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
    expect(screen.getByText(/couldn’t confirm whether your request was received/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send request" })).toBeEnabled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send request" })); });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const requests = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(JSON.parse(String(requests[1][1].body)).request_id)
      .toBe(JSON.parse(String(requests[0][1].body)).request_id);
  });

  it("offers status retry and contact help when checking a card stalls", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<MemoryRouter initialEntries={["/save-card?bt=v2.test-only"]}><SaveCard /></MemoryRouter>);
    expect(screen.getByRole("heading", { name: "Checking your card…" })).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
    expect(screen.getByRole("heading", { name: "Couldn't verify card" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
    expect(screen.getByRole("link", { name: "Email Gatehouse for help" })).toHaveAttribute("href", "mailto:hello@gatehousehomecleaning.com");
    expect(screen.queryByRole("button", { name: "Add card" })).not.toBeInTheDocument();
  });
  it("does not let an older card check overwrite a newer cancelled-visit result", async () => {
    vi.useFakeTimers();
    let finishOld: (value: unknown) => void = () => {};
    const old = new Promise((resolve) => { finishOld = resolve; });
    vi.stubGlobal("fetch", vi.fn()
      .mockReturnValueOnce(old)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, booking: { visit_state: "cancelled" } }) }));
    render(<MemoryRouter initialEntries={[{ pathname: "/thank-you", state: { submitted: true, kind: "booking", bt: "v2.test-only" } }]}><ThankYou /></MemoryRouter>);
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Check again" })); });
    expect(screen.getByRole("heading", { name: "This visit is cancelled" })).toBeInTheDocument();
    await act(async () => {
      finishOld({ ok: true, json: async () => ({ ok: true, booking: { has_card: "1", card_confirmed: "1" } }) });
    });
    expect(screen.getByRole("heading", { name: "This visit is cancelled" })).toBeInTheDocument();
    expect(screen.queryByText(/Card saved\. \$0 charged today/)).not.toBeInTheDocument();
  });

});
