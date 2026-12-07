import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import Owner from "@/pages/Owner";

const visits = ["Casey Alpha", "Casey Beta"].map((name, i) => ({
  id: `visit-${i}`, booking_id: `booking-${i}`, client_name: name,
  client_email: "client@example.com", service: "Standard", visit_date: "2027-01-15",
  window: "morning", address: "1 Test Street", amount_cents: 150,
  status: "report_sent", report_status: "sent", cleaner_name: "Test Cleaner",
  issue_open: false, issue_ever: false, report_bounced: false, is_test: false,
  visit_confirmed: true, entry_agreed: true, checklist: { rooms: [] },
  cleaner_link_issued: true, cleaner_link_active: true, cleaner_link_reusable: true,
  cleaner_link_expires: "2099-01-01T00:00:00Z",
}));

beforeEach(() => {
  sessionStorage.clear(); localStorage.clear();
  window.history.replaceState({}, "", "/owner");
  window.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const u = new URL(String(url), "https://example.com");
    let body: unknown = { ok: true, state: "card_ready" };
    if (u.pathname === "/api/owner-auth") body = { ok: true, session: "test-owner-session" };
    if (u.pathname === "/api/owner") {
      body = u.searchParams.get("view") === "list" ? { ok: true, visits }
        : u.searchParams.get("view") === "roster" ? { ok: true, cleaners: [] }
          : { ok: true, visit: visits.find((v) => v.id === u.searchParams.get("visit_id")), photos: [], events: [] };
    }
    return { ok: true, json: async () => body };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const open = () => render(<HelmetProvider><Owner /></HelmetProvider>);

describe("owner login and visit switching", () => {
  it("opens Preview directly with its admin token even if session storage is unavailable", async () => {
    vi.stubEnv("GATEHOUSE_PREVIEW", "true");
    try {
      open();
      const input = await screen.findByLabelText("Admin token");
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage unavailable"); });
      fireEvent.change(input, { target: { value: "fixture-admin-token" } });
      fireEvent.click(screen.getByRole("button", { name: "Open with admin token" }));
      expect(await screen.findByRole("button", { name: "All visits (2)" })).toBeInTheDocument();
      expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/owner-auth")).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });
  it.each(["email service rejection", "network interruption"])(
    "opens token sign-in when email fails due to %s", async (failure) => {
      const normal = vi.mocked(fetch).getMockImplementation()!;
      const authorization: string[] = [];
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (url === "/api/owner-auth") {
          if (failure === "network interruption") throw new TypeError("offline");
          return { ok: false, status: 500, json: async () => ({ ok: false, error: "email_failed" }) } as Response;
        }
        if (String(url).startsWith("/api/owner?view=list")) {
          authorization.push(new Headers(init?.headers).get("Authorization") ?? "");
        }
        return normal(url, init);
      });
      open();
      fireEvent.click(await screen.findByRole("button", { name: "Send login link to my email" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("We couldn’t send the sign-in link");
      const token = screen.getByLabelText("Admin token");
      fireEvent.change(token, { target: { value: "fixture-admin-token" } });
      fireEvent.click(screen.getByRole("button", { name: "Open with admin token" }));
      expect(await screen.findByRole("button", { name: "All visits (2)" })).toBeInTheDocument();
      expect(authorization).toEqual(["Bearer fixture-admin-token"]);
    },
  );

  it("keeps token sign-in available during a pending email request", async () => {
    let finishEmailRequest!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { finishEmailRequest = resolve; }));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Send login link to my email" }));
    expect(screen.getByRole("button", { name: "Sending sign-in link…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Use admin token instead" })).toBeEnabled();
    await act(async () => finishEmailRequest({ ok: true, json: async () => ({ ok: true }) } as Response));
    expect(screen.getByRole("status")).toHaveTextContent("Check the owner inbox");
    expect(screen.getByRole("button", { name: "Send login link to my email" })).toBeEnabled();
  });

  it("returns an expired session to email login without requiring a storage reset", async () => {
    sessionStorage.setItem("gh_owner_session", "expired-session");
    vi.mocked(fetch).mockResolvedValue({ ok: false, status: 401, json: async () => ({ ok: false, error: "unauthorized" }) } as Response);
    open();
    expect(await screen.findByRole("button", { name: "Send login link to my email" })).toBeInTheDocument();
    expect(sessionStorage.getItem("gh_owner_session")).toBeNull();
  });

  it("opens the exact request after login in fresh browser storage, regardless of list pagination or filters", async () => {
    const id = "969fbbcd-ddf6-45c6-9bec-a9aa63810df2";
    const target = { ...visits[0], id, client_name: "Archived request", is_test: true, status: "paid" };
    const normal = vi.mocked(fetch).getMockImplementation()!;
    const auth: string[] = [];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).includes("view=detail")) {
        expect(String(url)).toBe(`/api/owner?view=detail&visit_id=${id}`);
        auth.push(new Headers(init?.headers).get("Authorization") ?? "");
        return { ok: true, json: async () => ({ ok: true, visit: target, photos: [], events: [] }) } as Response;
      }
      return normal(url, init);
    });
    window.history.replaceState({}, "", `/owner?visit=${id}`);
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Send login link to my email" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/owner-auth", expect.objectContaining({
      body: JSON.stringify({ action: "send", visit: id }),
    })));
    expect(auth).toHaveLength(0);
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("gh_hide_test", "1");
    window.history.replaceState({}, "", `/owner?visit=${id}#ol=test-login-link`);
    open();
    expect(await screen.findByRole("heading", { name: "Archived request" })).toBeInTheDocument();
    expect(auth).toEqual(["Bearer test-owner-session"]);
    expect(window.location.hash).toBe("");
    expect(window.location.search).toBe(`?visit=${id}`);
    cleanup();
    open();
    expect(await screen.findByRole("heading", { name: "Archived request" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "← Back to visits" }));
    expect(window.location.search).toBe("");
  });

  it("offers recovery for a missing request instead of claiming the visit list is empty", async () => {
    sessionStorage.setItem("gh_owner_session", "test-owner-session");
    window.history.replaceState({}, "", "/owner?visit=missing");
    open();
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load this request");
    fireEvent.click(screen.getByRole("button", { name: "Back to all visits" }));
    expect(await screen.findByRole("button", { name: /Casey Beta/ })).toBeInTheDocument();
  });

  it("restores every loaded row when stored filters hide all visible results", async () => {
    sessionStorage.setItem("gh_owner_session", "test-owner-session");
    localStorage.setItem("gh_hide_test", "1");
    const normal = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      String(url).includes("view=list")
        ? { ok: true, json: async () => ({ ok: true, visits: visits.map(v => ({ ...v, is_test: true })) }) } as Response
        : normal(url, init));
    open();
    fireEvent.click(await screen.findByRole("button", { name: /Needs attention \(0\)/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Show all visits (2)" }));
    expect(await screen.findByRole("button", { name: /Casey Alpha/ })).toBeInTheDocument();
    expect(screen.getByLabelText("Hide test bookings")).not.toBeChecked();
  });

  it("discards a cleaner link that arrives after switching customers", async () => {
    sessionStorage.setItem("gh_owner_session", "test-owner-session");
    const normal = vi.mocked(fetch).getMockImplementation()!;
    let resolveLink!: (response: Response) => void;
    vi.mocked(fetch).mockImplementation((url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "get_cleaner_link") return new Promise<Response>((resolve) => { resolveLink = resolve; });
      return normal(url, init);
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "All visits (2)" }));
    fireEvent.click(screen.getByRole("button", { name: /Casey Alpha/ }));
    fireEvent.click(await screen.findByRole("button", { name: "View link & message" }));
    fireEvent.click(screen.getByRole("button", { name: "← Back to visits" }));
    fireEvent.click(screen.getByRole("button", { name: /Casey Beta/ }));
    await act(async () => resolveLink({ ok: true, json: async () => ({ ok: true, url: "https://example.com/alpha-private-job" }) } as Response));
    expect(screen.getByRole("heading", { name: "Casey Beta" })).toBeInTheDocument();
    expect(screen.queryByDisplayValue("https://example.com/alpha-private-job")).not.toBeInTheDocument();
  });

  it("never places a previous customer's delayed payment link into the clipboard", async () => {
    sessionStorage.setItem("gh_owner_session", "test-owner-session");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const normal = vi.mocked(fetch).getMockImplementation()!;
    let resolveLink!: (response: Response) => void;
    vi.mocked(fetch).mockImplementation((url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "client_link") return new Promise<Response>((resolve) => { resolveLink = resolve; });
      return normal(url, init);
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "All visits (2)" }));
    fireEvent.click(screen.getByRole("button", { name: /Casey Alpha/ }));
    // The copy control lives in the card-level "More actions"
    // (the first one; the Payment section has its own below).
    fireEvent.click(screen.getAllByText("More actions")[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Copy client link (visit + payment)" }));
    fireEvent.click(screen.getByRole("button", { name: "← Back to visits" }));
    fireEvent.click(screen.getByRole("button", { name: /Casey Beta/ }));
    await act(async () => resolveLink({ ok: true, json: async () => ({ ok: true, url: "https://example.com/alpha-private-payment" }) } as Response));
    expect(writeText).not.toHaveBeenCalled();
  });

  it("opens the visit list after an emailed login without a reload or hook-order crash", async () => {
    window.history.replaceState({}, "", "/owner?ol=test-login-link");
    open();
    expect(await screen.findByRole("heading", { name: "Visits" })).toBeInTheDocument();
    expect(window.location.search).toBe("");
    // The emailed-login session persists in localStorage (30 days);
    // no copy is left in sessionStorage.
    expect(localStorage.getItem("gh_owner_session")).toBe("test-owner-session");
    expect(sessionStorage.getItem("gh_owner_session")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "All visits (2)" }));
    expect(await screen.findByRole("button", { name: /Casey Alpha/ })).toBeInTheDocument();
  });

  it("does not carry an unsent complaint reason into another customer's visit", async () => {
    sessionStorage.setItem("gh_owner_session", "test-owner-session");
    open();
    fireEvent.click(await screen.findByRole("button", { name: "All visits (2)" }));
    fireEvent.click(await screen.findByRole("button", { name: /Casey Alpha/ }));
    // The issue control lives in the card-level "More actions".
    fireEvent.click(screen.getAllByText("More actions")[0]);
    fireEvent.change(await screen.findByLabelText("Issue reported by email"), { target: { value: "Alpha's complaint" } });
    fireEvent.click(screen.getByRole("button", { name: "← Back to visits" }));
    fireEvent.click(screen.getByRole("button", { name: /Casey Beta/ }));
    fireEvent.click(screen.getAllByText("More actions")[0]);
    expect(await screen.findByLabelText("Issue reported by email")).toHaveValue("");
  });

  it("ignores an old visit response after the owner has selected another customer", async () => {
    sessionStorage.setItem("gh_owner_session", "test-owner-session");
    const fetcher = vi.mocked(fetch);
    const normal = fetcher.getMockImplementation()!;
    let resolveAlpha!: (response: Response) => void;
    fetcher.mockImplementation((url, init) => String(url).includes("visit_id=visit-0")
      ? new Promise<Response>((resolve) => { resolveAlpha = resolve; })
      : normal(url, init));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "All visits (2)" }));
    fireEvent.click(screen.getByRole("button", { name: /Casey Alpha/ }));
    fireEvent.click(screen.getByRole("button", { name: /Casey Beta/ }));
    expect(await screen.findByRole("heading", { name: "Casey Beta" })).toBeInTheDocument();
    await act(async () => resolveAlpha({ ok: true, json: async () => ({ ok: true, visit: visits[0], photos: [], events: [] }) } as Response));
    expect(screen.getByRole("heading", { name: "Casey Beta" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Casey Alpha" })).not.toBeInTheDocument();
  });
});
