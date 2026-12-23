import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { OwnerPromoCode } from "@/components/OwnerPromoCode";

const headers = () => ({ Authorization: "Bearer fake-test-owner", "Content-Type": "application/json" });
const promo = { ok: true, amount_cents: 30000, promo_code: "GHJKLMNP23456789", expires_at: Date.now() + 72 * 3600000 };
const response = (payload: object = promo, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
const enterPrice = (value: string) => fireEvent.change(screen.getByLabelText("Final price ($)"), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
function setup() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  vi.stubGlobal("fetch", vi.fn(async () => response()));
  render(<OwnerPromoCode headers={headers} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByLabelText("Final price ($)")).toBeNull();
  click("Personal discount");
  return writeText;
}
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("owner promo code", () => {
  it("creates a code with only the final price and copies just the code on demand", async () => {
    const write = setup();
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Personal discount" })).toHaveAccessibleDescription("One use · 72 hours · First visit only");
    enterPrice("300");
    click("Generate code");
    expect(await screen.findByText(promo.promo_code)).toBeVisible();
    expect(screen.getByText("$300.00")).toBeVisible();
    expect(screen.getByText(/Share privately/)).toBeVisible();
    expect(write).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe("/api/owner");
    expect(init).toMatchObject({ method: "POST", headers: headers(), cache: "no-store" });
    expect(JSON.parse(String(init?.body))).toEqual({ action: "create_promo", amount_cents: 30000 });
    click("Copy code");
    expect(await screen.findByText("Code copied.")).toBeVisible();
    expect(write.mock.calls).toEqual([[promo.promo_code]]);
    click("New code");
    expect(screen.getByLabelText("Final price ($)")).toHaveValue("");
    expect(screen.queryByText(promo.promo_code)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("restores focus and keeps the issued code across closing, reopening and Escape", async () => {
    setup();
    const price = screen.getByLabelText("Final price ($)");
    expect(price).toHaveFocus();
    enterPrice("300");
    click("Generate code");
    expect(await screen.findByRole("button", { name: "Copy code" })).toHaveFocus();
    click("Close");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Personal discount" })).toHaveFocus());
    click("Personal discount");
    expect(screen.getByText(promo.promo_code)).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy code" })).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Personal discount" })).toHaveFocus());
    click("Personal discount");
    expect(screen.getByText(promo.promo_code)).toBeVisible();
    click("New code");
    expect(screen.getByLabelText("Final price ($)")).toHaveFocus();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps cent precision, blocks a double submit and supports manual copying", async () => {
    setup().mockRejectedValueOnce(new Error("unavailable"));
    vi.mocked(fetch).mockResolvedValueOnce(response({ ...promo, amount_cents: 27995 }));
    enterPrice("279,95");
    const form = screen.getByLabelText("Final price ($)").closest("form")!;
    fireEvent.submit(form);
    expect(screen.getByRole("button", { name: "Generating…" })).toBeDisabled();
    fireEvent.submit(form);
    expect(await screen.findByText("$279.95")).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toEqual({ action: "create_promo", amount_cents: 27995 });
    click("Copy code");
    expect(await screen.findByRole("alert")).toHaveTextContent("copy it manually");
    expect(screen.getByText(promo.promo_code)).toBeVisible();
  });

  it("stops offering an expired code in a tab left open", async () => {
    setup();
    vi.useFakeTimers();
    enterPrice("300");
    await act(async () => { click("Generate code"); });
    expect(screen.getByText(promo.promo_code)).toBeVisible();
    act(() => { vi.advanceTimersByTime(72 * 3600000); });
    expect(screen.getByRole("alert")).toHaveTextContent("code expired");
    expect(screen.queryByText(promo.promo_code)).toBeNull();
    expect(screen.getByRole("button", { name: "Generate code" })).toBeEnabled();
  });

  it("never sends invalid, ambiguous or out-of-range prices", () => {
    setup();
    for (const value of ["0", "0.49", "250.123", "1e2", "1,000", "-5", "1000000"]) {
      enterPrice(value);
      click("Generate code");
      expect(screen.getByRole("alert")).toHaveTextContent("Enter a final price");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows no code on wrong prices, invalid codes, expiry, lost access or network failure", async () => {
    setup();
    enterPrice("300");
    for (const bad of [{ amount_cents: 30001 }, { promo_code: "bad" }, { expires_at: 0 }]) {
      vi.mocked(fetch).mockResolvedValueOnce(response({ ...promo, ...bad }));
      click("Generate code");
      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t verify");
      expect(screen.queryByText(promo.promo_code)).toBeNull();
    }
    vi.mocked(fetch).mockResolvedValueOnce(response({ ok: false }, 401));
    click("Generate code");
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign in again");
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("offline"));
    click("Generate code");
    expect(await screen.findByRole("alert")).toHaveTextContent("Check your connection");
    expect(screen.queryByText(promo.promo_code)).toBeNull();
    expect(screen.getByLabelText("Final price ($)")).toHaveValue("300");
    click("Generate code");
    expect(await screen.findByText(promo.promo_code)).toBeVisible();
  });
});
