import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import ThankYou from "@/pages/ThankYou";
import SaveCard from "@/pages/SaveCard";

vi.mock("@/components/SEO", () => ({ default: () => null }));
const receipt = {
  submitted: true, justSubmitted: true, kind: "booking", customerEmailSent: true,
  bt: "v2.fresh-request-fixture",
  recap: { date: "2099-01-15", email: "client@example.com" },
  plan: { service: "Standard Cleaning", first: 189, recurring: null, frequency: "onetime" },
};
const booking = { first: "189", service: "Standard Cleaning", date: "2099-01-15" };
type Pending = { resolve: (value: Response) => void; reject: (reason: Error) => void; settled: boolean };
let pending: Pending[];
let requests: Array<{ url: string; method: string }>;

beforeEach(() => {
  pending = [];
  requests = [];
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    requests.push({ url: String(url), method: init?.method ?? "GET" });
    return new Promise<Response>((resolve, reject) => pending.push({ resolve, reject, settled: false }));
  }));
});
afterEach(async () => {
  // Resolve unused deferred checks so their request timeout is not left running.
  await act(async () => {
    for (const request of pending) if (!request.settled) request.resolve(response({ ok: true, booking: null }));
  });
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function response(data: unknown): Response {
  return { ok: true, status: 200, json: async () => data } as Response;
}
async function settle(data: unknown, index = 0) {
  pending[index].settled = true;
  await act(async () => pending[index].resolve(response(data)));
}
function Navigation({ state }: { state: object }) {
  const navigate = useNavigate();
  return <>
    <button onClick={() => navigate("/thank-you", { state })}>Successful booking response</button>
    <button onClick={() => navigate("/elsewhere")}>Go elsewhere</button>
    <button onClick={() => navigate(-1)}>Back</button>
  </>;
}
function open(mode: "push" | "pop" | "incoming" = "push", state: object = receipt) {
  const initialEntries = mode === "push" ? ["/quote"]
    : mode === "incoming" ? ["/thank-you?bt=v2.incoming-fixture"]
    : [{ pathname: "/thank-you", state }];
  render(<MemoryRouter initialEntries={initialEntries}>
    <Navigation state={state} />
    <Routes>
      <Route path="/quote" element={<p>Quote</p>} />
      <Route path="/thank-you" element={<ThankYou />} />
      <Route path="/elsewhere" element={<p>Another page</p>} />
    </Routes>
  </MemoryRouter>);
  if (mode === "push") fireEvent.click(screen.getByRole("button", { name: "Successful booking response" }));
}
function expectNoCardMutation() {
  expect(requests.every(({ url, method }) => url.startsWith("/api/card-status?bt=") && method === "GET")).toBe(true);
  expect(screen.queryByRole("button", { name: /Save my card|Try saving your card|Add a different card|Use this card|Use selected card/ })).not.toBeInTheDocument();
}
function expectReceipt() {
  expect(screen.getByRole("heading", { level: 1, name: "Request received" })).toBeInTheDocument();
  expect(screen.getByText("January 15, 2099")).toBeInTheDocument();
  expect(screen.getByText("Your date isn’t confirmed yet. You’ll pay $0 today.")).toBeInTheDocument();
  expect(screen.getByText("$0", { exact: true })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Your visit" })).toHaveAttribute("href", "/visit?bt=v2.fresh-request-fixture");
}

describe("fresh successful request receipt while card status loads", () => {
  it("shows the accepted request immediately on a real PUSH, then unlocks setup only after the server says it is needed", async () => {
    open();
    expectReceipt();
    expect(screen.getByRole("heading", { name: "Next: save a card with Stripe" })).toBeInTheDocument();
    expect(screen.getByText("Preparing your card step…")).toBeInTheDocument();
    expect(screen.queryByText(/Card saved\. \$0 charged today/)).not.toBeInTheDocument();
    expectNoCardMutation();
    expect(requests).toHaveLength(1);
    await settle({ ok: true, booking });
    expect(screen.getByRole("button", { name: "Save my card with Stripe" })).toBeEnabled();
    expect(requests).toHaveLength(1);
  });

  it.each(["network", "HTTP error"])("retains the receipt after a %s failure and retries only the status read", async (failure) => {
    open();
    pending[0].settled = true;
    await act(async () => {
      if (failure === "network") pending[0].reject(new Error("network unavailable"));
      else pending[0].resolve({ ok: false, status: 503, json: async () => ({ ok: false, error: "unavailable" }) } as Response);
    });
    expectReceipt();
    expect(screen.getByRole("alert")).toHaveTextContent("We couldn’t load the card step");
    expectNoCardMutation();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(requests).toHaveLength(2);
    expectReceipt();
    expectNoCardMutation();
    expect(screen.getByText("Preparing your card step…")).toBeInTheDocument();
    await settle({ ok: true, booking: { ...booking, has_card: "1", card_confirmed: "1" } }, 1);
    expect(screen.getByText(/Card saved\. \$0 charged today/)).toBeInTheDocument();
    expect(requests.every(({ method }) => method === "GET")).toBe(true);
  });

  it.each([
    { name: "existing card choice", extra: { has_card: "1", card_brand: "visa", card_last4: "4242" }, heading: "Use your card on file?" },
    { name: "saved card", extra: { has_card: "1", card_confirmed: "1" }, heading: "Request received" },
    { name: "confirmed visit", extra: { has_card: "1", card_confirmed: "1", booking_confirmed: "1", confirmed_date: "2099-01-16", confirmed_window: "midday" }, heading: "Your visit is confirmed" },
    { name: "cancelled visit", extra: { visit_state: "cancelled" }, heading: "This visit is cancelled" },
  ])("lets the server's $name result replace the preparation state", async ({ name, extra, heading }) => {
    open();
    expectReceipt();
    await settle({ ok: true, booking: { ...booking, ...extra } });
    expect(screen.getByRole("heading", { level: 1, name: heading })).toBeInTheDocument();
    expect(screen.queryByText("Preparing your card step…")).not.toBeInTheDocument();
    expect(requests).toHaveLength(1);
    if (name === "existing card choice") expect(screen.getByRole("button", { name: "Use this card for this booking" })).toBeEnabled();
    if (name === "saved card") expect(screen.getByText(/Card saved\. \$0 charged today/)).toBeInTheDocument();
    if (name === "confirmed visit") expect(screen.getByText("Confirmed", { exact: true })).toBeInTheDocument();
    if (name === "cancelled visit") {
      expect(screen.queryByRole("heading", { name: "Request received" })).not.toBeInTheDocument();
      expectNoCardMutation();
    }
  });

  it("withdraws the optimistic receipt when the server reports an invalid link", async () => {
    open();
    expectReceipt();
    await settle({ ok: true, verified: false, status: "unknown", booking: null });
    expect(screen.getByRole("heading", { name: "This link isn’t valid" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Request received" })).not.toBeInTheDocument();
    expect(screen.queryByText("January 15, 2099")).not.toBeInTheDocument();
    expectNoCardMutation();
  });

  it.each(["pop", "incoming"] as const)("checks the server first on %s entry instead of announcing a newly accepted request", async (mode) => {
    open(mode);
    expect(screen.getByRole("heading", { name: "Checking your card…" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Request received" })).not.toBeInTheDocument();
    expectNoCardMutation();
    await settle({ ok: true, booking: { ...booking, visit_state: "cancelled" } });
    expect(screen.getByRole("heading", { name: "This visit is cancelled" })).toBeInTheDocument();
  });

  it("does not treat stored receipt state without justSubmitted as a fresh success, even on PUSH", () => {
    const { justSubmitted: _freshOnly, ...storedReceipt } = receipt;
    open("push", storedReceipt);
    expect(screen.getByRole("heading", { name: "Checking your card…" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Request received" })).not.toBeInTheDocument();
    expectNoCardMutation();
  });

  it("rechecks after Back returns to the old receipt rather than reusing its justSubmitted flag", () => {
    open();
    expectReceipt();
    fireEvent.click(screen.getByRole("button", { name: "Go elsewhere" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("heading", { name: "Checking your card…" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Request received" })).not.toBeInTheDocument();
    expect(requests).toHaveLength(2);
    expectNoCardMutation();
  });
});


describe("actual Stripe return stays verification-gated", () => {
  it("requires a verified result despite saved=1 and a session_id in the URL", async () => {
    render(<MemoryRouter initialEntries={["/save-card?saved=1&session_id=cs_test_return&bt=v2.return-fixture"]}><SaveCard /></MemoryRouter>);
    expect(screen.getByRole("heading", { name: "Checking your card…" })).toBeInTheDocument();
    expect(screen.queryByText(/Card saved\. \$0 charged today/)).not.toBeInTheDocument();
    await settle({ ok: true, verified: false, status: "pending", booking });
    expect(screen.getByRole("heading", { name: "Checking your card" })).toBeInTheDocument();
    expectNoCardMutation();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(requests).toHaveLength(2);
    await settle({ ok: true, verified: false, status: "saved", booking: { ...booking, has_card: "1", card_confirmed: "1" } }, 1);
    expect(screen.getByRole("heading", { name: "Couldn't verify card" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Card saved" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Cleaning request received" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Card saved\. \$0 charged today/)).not.toBeInTheDocument();
    expectNoCardMutation();
    expect(requests.every(({ url }) => new URL(url, "https://fixture.invalid").searchParams.get("session_id") === "cs_test_return")).toBe(true);
  });
});
