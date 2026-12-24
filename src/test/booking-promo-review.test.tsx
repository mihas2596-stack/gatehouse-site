import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Quote from "@/pages/Quote";
import {fillVisitDetails} from "./quote-form";
vi.mock("@/components/SEO", () => ({default:()=>null}));
afterEach(()=>{cleanup();sessionStorage.clear();vi.unstubAllGlobals();vi.unstubAllEnvs()});
function open() {
  Element.prototype.scrollIntoView = vi.fn();
  render(<MemoryRouter initialEntries={["/quote?service=deep"]}><Quote /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText(/ZIP code/), {target:{value:"30518"}});
  expect(screen.getByText(/apply a promo code before saving your card/)).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:"Choose a date"}));
}
it("visibly groups a code with the quoted total and does not opt the customer into texts when they read the disclosure",()=>{
  open();
  const request=screen.getByRole("complementary",{name:"Your request"});
  expect(within(request).getByLabelText(/Promo code/)).toBeVisible();
  expect(request).toHaveTextContent("$329");
  const settings=screen.getByRole("button",{name:/Text updates.*Off/});
  expect(settings).toHaveAttribute("aria-expanded","false");
  const sms=screen.getByLabelText(/automated service texts/);
  expect(sms).not.toBeVisible();
  fireEvent.click(settings);
  expect(sms).toBeVisible();
  expect(sms).not.toBeChecked();
  expect(sms).not.toBeRequired();
  expect(sms).toHaveAccessibleDescription(/STOP.*HELP.*Privacy Policy.*Terms of Service/);
  fireEvent.click(sms);fireEvent.click(settings);
  expect(sms).not.toBeVisible();
  expect(settings).toHaveAccessibleName(/Text updates.*On/);
  fireEvent.change(screen.getByLabelText(/Phone \*/),{target:{value:"7705550101"}});
  expect(settings).toHaveAccessibleName(/Text updates.*Off/);
  expect(sms).not.toBeChecked();
});
it("never opens checkout on a lost promo race, shows one warning, and leaves the request intact",async()=>{
  const msg="This code has already been used. Check your request email or ask Gatehouse for help.";
  const req=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ok:true,amount_cents:30000,expires_at:Date.now()+3600000})))
    .mockResolvedValueOnce(new Response(JSON.stringify({ok:false,errors:{promo_code:msg}}),{status:409}));
  vi.stubGlobal("fetch",req);
  open();fillVisitDetails();
  fireEvent.click(screen.getByLabelText(/I agree to photos/));
  fireEvent.click(screen.getByLabelText(/I agree to the Terms/));
  fireEvent.change(screen.getByLabelText(/Promo code/),{target:{value:"LOCALDEMO"}});
  fireEvent.click(screen.getByRole("button",{name:"Apply"}));
  await screen.findByText("Your total: $300");
  fireEvent.click(screen.getByRole("button",{name:"Send request & save card"}));
  await screen.findByText(msg);
  expect(screen.getAllByText(msg)).toHaveLength(1);
  expect(screen.getByRole("button",{name:"Send request"})).toBeDisabled();
  expect(screen.getByLabelText("Email *")).toHaveValue("test@example.com");
  expect(req.mock.calls.map(([url])=>url)).toEqual(["/api/send-contact-email","/api/send-contact-email"]);
});

it.each([true, false])("keeps entry by email separate from optional text consent (%s)", async texts => {
  vi.stubEnv("VITE_QUO_QUOTE_ACTIVE", "true");
  const req = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, amount_cents: 30000, expires_at: Date.now() + 3600000 })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, errors: { promo_code: "Request blocked in fixture." } }), { status: 409 }));
  vi.stubGlobal("fetch", req);
  open();
  fireEvent.change(screen.getByLabelText(/Promo code/), { target: { value: "LOCALDEMO" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  await screen.findByText("Your total: $300");
  fireEvent.click(screen.getByLabelText(/Confirm entry by email instead/));
  expect(screen.queryByLabelText("Phone *")).toBeNull();
  fillVisitDetails({ includePhone: false });
  fireEvent.click(screen.getByRole("button", { name: /Text updates.*Off/ }));
  const box = screen.getByLabelText(/automated service texts/);
  const number = screen.getByLabelText("Mobile number for texts");
  fireEvent.click(box);
  expect(box).not.toBeChecked();
  expect(number).toHaveFocus();
  fireEvent.change(number, { target: { value: "7705550100" } });
  fireEvent.click(box);
  expect(box).toBeChecked();
  if (!texts) fireEvent.click(box);
  fireEvent.click(screen.getByLabelText(/I agree to photos/));
  fireEvent.click(screen.getByLabelText(/I agree to the Terms/));
  fireEvent.click(screen.getByRole("button", { name: "Send request & save card" }));
  await screen.findByText("Request blocked in fixture.");
  const body = JSON.parse(req.mock.calls[1][1].body);
  expect(body).toMatchObject({ email_entry: true, sms_consent: texts, reviewed_price_cents: 30000 });
  expect(body.phone).toBe(texts ? "7705550100" : undefined);
  expect(JSON.stringify(sessionStorage)).not.toContain("7705550100");
});

it("never reuses a text-only number or consent for a different type of cleaning", () => {
  vi.stubEnv("VITE_QUO_QUOTE_ACTIVE", "true");
  open();
  fireEvent.change(screen.getByLabelText(/Promo code/), { target: { value: "LOCALDEMO" } });
  fireEvent.click(screen.getByLabelText(/Confirm entry by email instead/));
  fireEvent.click(screen.getByRole("button", { name: /Text updates.*Off/ }));
  fireEvent.change(screen.getByLabelText("Mobile number for texts"), { target: { value: "7705550100" } });
  fireEvent.click(screen.getByLabelText(/automated service texts/));
  fireEvent.click(screen.getByRole("button", { name: "Back to price" }));
  fireEvent.click(screen.getByText(/Change cleaning type/));
  fireEvent.click(screen.getByRole("radio", { name: /Standard/i }));
  fireEvent.click(screen.getByRole("button", { name: "Choose a date" }));
  expect(screen.getByLabelText("Phone *")).toHaveValue("");
  expect(screen.getByLabelText(/automated service texts/)).not.toBeChecked();
  expect(JSON.stringify(sessionStorage)).not.toContain("7705550100");
});

it("counts selected windows once and restores the original number when all windows are deselected", () => {
  Element.prototype.scrollIntoView = vi.fn();
  render(<MemoryRouter initialEntries={["/quote?service=deep"]}><Quote /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText(/ZIP code/), { target: { value: "30518" } });
  fireEvent.click(screen.getByRole("button", { name: /Add extras/ }));
  const count = document.getElementById("q-windows")!;
  const all = document.getElementById("q-all_windows")!;
  fireEvent.change(count, { target: { value: "12" } });
  expect(screen.getByRole("region", { name: "Your price" })).toHaveTextContent("$425");
  fireEvent.click(all);
  expect(count).toBeDisabled();
  expect(screen.getByRole("region", { name: "Your price" })).toHaveTextContent("$329");
  fireEvent.click(all);
  expect(count).toBeEnabled();
  expect(count).toHaveValue(12);
  expect(screen.getByRole("region", { name: "Your price" })).toHaveTextContent("$425");
});
