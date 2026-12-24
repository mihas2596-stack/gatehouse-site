import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { OwnerEmailAccess, OwnerQuoteInvite } from "@/components/OwnerQuoteInvite";
import { todayInNewYork } from "../../api/_visit_date";

const headers = () => ({ Authorization: "Bearer local-test", "Content-Type": "application/json" });
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const url = "https://example.test/quote#invite=local-fixture";
const setup = () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, url, promo_code: "EXAMPLE" }) })));
  render(<OwnerQuoteInvite headers={headers} />);
  fireEvent.click(screen.getByText("Custom deep clean · email only"));
  change("Customer email", "client@example.test");
  change("Service ZIP", "30518");
  change("Total price ($)", "520");
  change("Bedrooms", "4");
  change("Full baths", "3");
  change("Half baths", "1");
  change("Interior windows with blinds", "12");
  for (const checkbox of screen.getAllByRole("checkbox")) {
    if (["pets", "laundry", "garage", "basement"].includes(checkbox.getAttribute("name") ?? "")) fireEvent.click(checkbox);
  }
  return writeText;
};
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
});

describe("owner email-only quote", () => {
  it("includes all accessible windows without inventing a count and resets for the next job", async () => {
    setup();
    fireEvent.click(screen.getByLabelText(/All safely reachable/));
    expect(screen.getByLabelText("Interior windows with blinds")).toBeDisabled();
    click("Review quote");
    expect(screen.getByText("All safely reachable interior windows with blinds and sills")).toBeVisible();
    click("Create private link");
    await screen.findByText("Copy private quote link");
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({ windows: 0, all_windows: true });
    click("New quote");
    expect(screen.getByLabelText("Interior windows with blinds")).toBeEnabled();
    expect(screen.getByLabelText(/All safely reachable/)).not.toBeChecked();
  });
  it("requires review, keeps promo off by default, and creates only a private link", async () => {
    const write = setup();
    expect(screen.getByLabelText("Include a private promo code")).not.toBeChecked();
    click("Review quote");
    expect(screen.getByText(/12 interior windows with blinds/)).toBeVisible();
    expect(fetch).not.toHaveBeenCalled();
    click("Create private link");
    await screen.findByText("Copy private quote link");
    expect(write).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [path, options] = vi.mocked(fetch).mock.calls[0];
    expect(path).toBe("/api/owner");
    expect(options?.headers).toEqual(headers());
    expect(JSON.parse(String(options?.body))).toEqual({
      action: "create_invite", email: "client@example.test", zip: "30518", amount_cents: 52000,
      bedrooms: 4, full_baths: 3, half_baths: 1, windows: 12, garage: true, pets: true, basement: true, laundry: true,
    });
    click("Copy private quote link");
    await screen.findByText(/Copied. Send the link/);
    expect(write).toHaveBeenCalledWith(url);
    expect(screen.queryByText("Copy promo code")).toBeNull();
  });

  it("rejects invalid discounts, reviews the final amount, and copies the code independently", async () => {
    const write = setup();
    fireEvent.click(screen.getByLabelText("Include a private promo code"));
    change("Final total with code ($)", "520");
    click("Review quote");
    expect(screen.getByRole("alert")).toHaveTextContent("less than the regular total");
    expect(fetch).not.toHaveBeenCalled();
    change("Final total with code ($)", "449.95");
    click("Review quote");
    expect(screen.getByText(/With promo code · \$449.95 total/)).toBeVisible();
    click("Edit quote");
    expect(screen.getByLabelText("Final total with code ($)")).toHaveValue(449.95);
    click("Review quote");
    click("Create private link");
    await screen.findByText("Copy promo code");
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({ amount_cents: 52000, promo_amount_cents: 44995 });
    click("Copy promo code");
    await screen.findByText("Promo code copied.");
    expect(write.mock.calls).toEqual([["EXAMPLE"]]);
    click("New quote");
    expect(screen.queryByText("EXAMPLE")).toBeNull();
    expect(screen.getByLabelText("Include a private promo code")).not.toBeChecked();
    expect(screen.getByLabelText("Customer email")).toHaveValue("");
  });

  it("treats $270 as the final price and shares the link and code separately", async () => {
    const write = setup();
    const heading = screen.getByText("Custom deep clean · email only").closest("summary");
    expect(heading).toBeVisible();
    expect(heading).not.toHaveTextContent(/promo code/i);
    fireEvent.click(screen.getByLabelText("Include a private promo code"));
    expect(screen.getByLabelText("Final total with code ($)")).toHaveAccessibleDescription(/price the client will pay/);
    change("Final total with code ($)", "270");
    click("Review quote");
    expect(screen.getByText("Regular total · $520.00")).toBeVisible();
    expect(screen.getByText("Discount · $250.00 off")).toBeVisible();
    expect(screen.getByText("With promo code · $270.00 total")).toBeVisible();
    expect(fetch).not.toHaveBeenCalled();
    click("Create private link");
    await screen.findByText("Copy promo code");
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({ amount_cents: 52000, promo_amount_cents: 27000 });
    expect(screen.getByText(/give it to the client in person/)).toBeVisible();
    click("Copy private quote link");
    await screen.findByText(/before copying the code/);
    click("Copy promo code");
    await screen.findByText("Promo code copied.");
    expect(write.mock.calls).toEqual([[url], ["EXAMPLE"]]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("requires a current customer email reply and rechecks the team after saving", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) })));
    const refresh = vi.fn().mockResolvedValue(undefined);
    const today = todayInNewYork(Date.now());
    const visit = {
      id: "v", entry_ready: true, visit_date: today, window: "morning", status: "confirmed", visit_confirmed: true,
      report_status: "none", updated_at: "v1", cleaner_id: "a", cleaner_profile: { partner: { id: "b" } }, checklist: { email_access: today + "|morning|a|old" },
    };
    const props = { headers, refresh, busy: false };
    const { rerender } = render(<OwnerEmailAccess {...props} visit={{ ...visit, visit_date: "2098-01-01" }} />);
    expect(screen.queryByText("Record email confirmation")).toBeNull();
    for (const dispatch of [{ answer: "declined" }, { access: "cancel_requested" }]) {
      rerender(<OwnerEmailAccess {...props} visit={{ ...visit, dispatch, checklist: { email_access: today + "|morning|a|b" } }} />);
      expect(screen.queryByText("Record email confirmation")).toBeNull();
      expect(screen.queryByText(/Tell both cleaners directly/)).toBeNull();
    }
    rerender(<OwnerEmailAccess {...props} visit={visit} />);
    expect(screen.getByText(/Keep both cleaners on hold/)).toBeVisible();
    expect(screen.getByText("Record email confirmation")).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    click("Record email confirmation");
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toEqual({ action: "email_access", visit_id: "v", revision: "v1" });
    rerender(<OwnerEmailAccess {...props} visit={{ ...visit, entry_authorized: true, entry_confirmed_by: "client" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Tell both cleaners directly");
    expect(screen.queryByText("Record email confirmation")).toBeNull();
  });
});
