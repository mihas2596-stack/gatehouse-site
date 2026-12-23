import { afterEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter } from "react-router-dom";
import Visit from "@/pages/Visit";
import Report from "@/pages/Report";
import { convertToJpeg } from "@/lib/imageConvert";

vi.mock("@/components/SEO", () => ({ default: () => null }));
vi.mock("@/lib/imageConvert", () => ({ convertToJpeg: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const report = {
  ok: true, amount: "$149", publication_id: "p1",
  photo_items: [{ url: "https://example.test/a.jpg", room: "Kitchen", kind: "after" }],
  checklist: { rooms: [{ name: "Kitchen", items: [{ label: "Wiped", done: true }] }] },
};
const visit = {
  ok: true, state: "report_sent", has_card: true, card_confirmed: true,
  booking: { service: "Standard", confirmed_date: "2026-11-10", window: "morning", first: "$149" },
};
const cases = [
  { path: "visit", state: "awaiting", trigger: "Report an issue" },
  { path: "report", state: "awaiting", trigger: "Report an issue" },
  { path: "report", state: "paid", trigger: /Something wasn't right/ },
  { path: "report", state: "issue_open", trigger: "Add more details" },
];
async function openDraft({ path, state, trigger } = cases[0]) {
  const posts: Record<string, string>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/report" && init?.method === "POST") posts.push(JSON.parse(String(init.body)));
    return { ok: true, json: async () => url.startsWith("/api/visit") ? visit : { ...report, state } };
  }));
  render(
    <HelmetProvider>
      <MemoryRouter initialEntries={["/" + path + "?bt=test-booking"]}>
        {path === "visit" ? <Visit /> : <Report />}
      </MemoryRouter>
    </HelmetProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: trigger }));
  fireEvent.change(screen.getByLabelText(/Which room/), { target: { value: "Kitchen" } });
  fireEvent.change(screen.getByLabelText(/What isn't right/), { target: { value: "Please check the counter." } });
  return posts;
}

const jpeg = (name: string) => new Blob([name], { type: "image/jpeg" });
const pick = (name: string) => fireEvent.change(screen.getByLabelText(/Add a photo/), {
  target: { files: [new File([name], name, { type: "image/jpeg" })] },
});
const send = () => screen.getByRole("button", { name: /^Send(.*pause payment)?$/ });
function delayConversion() {
  let finish!: (blob: Blob) => void;
  const pending = new Promise<Blob>((resolve) => { finish = resolve; });
  vi.mocked(convertToJpeg).mockReturnValueOnce(pending);
  return (name: string) => act(async () => { finish(jpeg(name)); });
}

describe.each(cases)("/$path $state", (scenario) => {
  it("discards the attachment on Back while keeping the note", async () => {
    const posts = await openDraft(scenario);
    vi.mocked(convertToJpeg).mockResolvedValueOnce(jpeg("first"));
    pick("first.jpg");
    await screen.findByText("Photo attached.");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: scenario.trigger }));
    expect((screen.getByLabelText(/Add a photo/) as HTMLInputElement).files).toHaveLength(0);
    fireEvent.click(send());
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ action: "issue", reason: "Please check the counter.", room: "Kitchen" });
    expect(posts[0].photo).toBeUndefined();
  });

  it("waits for the selected photo before sending", async () => {
    const posts = await openDraft(scenario);
    const finish = delayConversion();
    pick("first.jpg");
    expect(send()).toBeDisabled();
    fireEvent.click(send());
    expect(posts).toHaveLength(0);
    await finish("first");
    await screen.findByText("Photo attached.");
    fireEvent.click(send());
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].photo).toBe("data:image/jpeg;base64," + btoa("first"));
  });

  it("ignores an older selection that finishes last", async () => {
    const posts = await openDraft(scenario);
    const first = delayConversion();
    const second = delayConversion();
    pick("first.jpg");
    pick("second.jpg");
    await second("second");
    await screen.findByText("Photo attached.");
    await first("first");
    fireEvent.click(send());
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].photo).toBe("data:image/jpeg;base64," + btoa("second"));
  });
});

it("allows removal during conversion without restoring the photo later", async () => {
  const posts = await openDraft();
  const finish = delayConversion();
  pick("first.jpg");
  fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
  await finish("first");
  fireEvent.click(send());
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0].photo).toBeUndefined();
});

it("resizes a JPEG above the report API limit before submitting", async () => {
  const posts = await openDraft();
  vi.mocked(convertToJpeg).mockResolvedValueOnce(jpeg("x".repeat(1_100_000))).mockResolvedValueOnce(jpeg("small"));
  pick("large.jpg");
  await screen.findByText("Photo attached.");
  expect(vi.mocked(convertToJpeg).mock.calls.map(([, size]) => size)).toEqual([2048, 1280]);
  fireEvent.click(send());
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0].photo).toBe("data:image/jpeg;base64," + btoa("small"));
});

it("offers explicit text-only submission if a photo cannot be decoded", async () => {
  const posts = await openDraft();
  vi.mocked(convertToJpeg).mockRejectedValueOnce(new Error("decode failed"));
  pick("bad.jpg");
  const submit = await screen.findByRole("button", { name: "Send without photo" });
  expect(posts).toHaveLength(0);
  fireEvent.click(submit);
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0].photo).toBeUndefined();
});
