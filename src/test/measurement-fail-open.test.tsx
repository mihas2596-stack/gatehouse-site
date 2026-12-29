import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter } from "react-router-dom";
import { trackFunnel } from "../lib/measurement";
import SaveCard from "../pages/SaveCard";

describe("checkout when analytics is unavailable", () => {
  beforeEach(() => {
    vi.stubGlobal("Termly", { getConsentState: () => ({ analytics: true }) });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.sessionStorage.removeItem("gh_funnel_emitted");
    window.sessionStorage.removeItem("gh_visit_bt");
  });

  it("allows the same accepted request to retry once after a failed push", () => {
    vi.stubGlobal("dataLayer", Object.freeze([]));
    const submit = () => trackFunnel("gh_lead_submit", { form_type: "quote" }, "fixture-request");
    expect(submit()).toBe(false);
    expect(window.sessionStorage.getItem("gh_funnel_emitted")).toBeNull();

    const queue: unknown[] = [];
    vi.stubGlobal("dataLayer", queue);
    expect(submit()).toBe(true);
    expect(submit()).toBe(false);
    expect(queue).toEqual([{ event: "gh_lead_submit", form_type: "quote" }]);
  });

  it("ignores a malformed queue even for an event without a retry key", () => {
    vi.stubGlobal("dataLayer", {});
    expect(trackFunnel("gh_page_view", { page_path: "/quote" })).toBe(false);
  });

  it("keeps the verified booking receipt visible when the card event throws", async () => {
    const push = vi.fn(() => { throw new Error("Broken tag"); });
    vi.stubGlobal("dataLayer", { push });
    const fetchStatus = vi.fn(async () => new Response(JSON.stringify({
      ok: true, verified: true, status: "saved",
      booking: { request_received: "1", has_card: "1", card_confirmed: "1", booking_confirmed: "0" },
    }), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchStatus);
    render(
      <HelmetProvider>
        <MemoryRouter initialEntries={["/save-card?saved=1&session_id=cs_live_fixture&bt=fixture-booking"]}>
          <SaveCard />
        </MemoryRouter>
      </HelmetProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Cleaning request received" })).toBeTruthy();
    expect(screen.getByText(/Card saved\. \$0 charged today\./)).toBeTruthy();
    expect(push).toHaveBeenCalledWith({ event: "gh_card_saved", form_type: "quote" });
    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });
});
