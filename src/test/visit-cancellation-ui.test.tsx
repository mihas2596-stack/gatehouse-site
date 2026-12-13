import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import Visit from "@/pages/Visit";

vi.mock("@/components/SEO", () => ({ default: () => null }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const visit = (state: string, fee: number) => ({
  ok: true,
  state,
  cancel_fee_cents: fee,
  booking: { service: "Standard", requested_date: "2027-01-02" },
});

function openVisit() {
  render(<MemoryRouter initialEntries={["/visit?bt=test-visit"]}><Visit /></MemoryRouter>);
}

const options = () => screen.findByRole("button", { name: "Cancel options…" });

describe("cancellation on the private visit page", () => {
  it.each(["card_needed", "card_failed", "awaiting_confirmation"])(
    "lets the client cancel for free in %s",
    async (state) => {
      const requests = vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "GET") return Response.json(visit(state, 0));
        expect(JSON.parse(String(init?.body))).toMatchObject({ action: "cancel", scope: "once", expected_fee_cents: 0 });
        return Response.json(visit("cancelled", 0));
      });
      vi.stubGlobal("fetch", requests);
      openVisit();
      fireEvent.click(await options());
      fireEvent.click(screen.getByRole("button", { name: "Yes, cancel — no fee" }));
      expect(await screen.findByRole("heading", { name: "Cancelled" })).toBeInTheDocument();
      expect(screen.queryByText(/Your saved card stays on file/)).not.toBeInTheDocument();
      expect(requests).toHaveBeenCalledTimes(2);
    },
  );

  it("asks for a new decision if confirmation changes a free cancellation to $25", async () => {
    const amounts: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "GET") {
        return Response.json(amounts.length ? visit("confirmed", 2500) : visit("awaiting_confirmation", 0));
      }
      const { expected_fee_cents } = JSON.parse(String(init?.body));
      amounts.push(expected_fee_cents);
      if (amounts.length === 1) {
        return Response.json({ ok: false, error: "cancellation_fee_changed", cancel_fee_cents: 2500 }, { status: 409 });
      }
      return Response.json(visit("cancelled", 2500));
    }));
    openVisit();
    fireEvent.click(await options());
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel — no fee" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The cancellation fee has changed");
    expect(screen.queryByRole("button", { name: /Yes, cancel/ })).not.toBeInTheDocument();
    fireEvent.click(await options());
    expect(amounts).toEqual([0]);
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel — $25 fee applies" }));
    expect(await screen.findByRole("heading", { name: "Cancelled" })).toBeInTheDocument();
    expect(amounts).toEqual([0, 2500]);
  });

  it("shows that a visit cancelled by Gatehouse costs nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...visit("cancelled", 0), cancelled_by_gatehouse: true })));
    openVisit();
    expect(await screen.findByText(/Gatehouse cancelled this visit. You owe nothing for it/)).toBeInTheDocument();
  });

  it("keeps cancellation unavailable in a read-only preview", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...visit("card_needed", 0), preview: true })));
    openVisit();
    await screen.findByRole("heading", { name: "Requested — not confirmed yet" });
    expect(screen.queryByRole("button", { name: "Cancel options…" })).not.toBeInTheDocument();
  });
});
