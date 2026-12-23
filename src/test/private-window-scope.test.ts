import { it, expect, vi } from "vitest";
import { addAgreedRooms, createInvitation, readInvitation, quotePreview } from "../../api/_invitation";
import { buildWorkRooms } from "../../api/_work_scope";
import { partnerRoomNames } from "@/lib/teamRooms";

it("binds all accessible windows to the private scope, once, with one responsible cleaner", () => {
  const input = { email:"test@example.test", zip:"30518", amount_cents:51000, promo_amount_cents:27000,
    bedrooms:4, full_baths:3, half_baths:1, windows:0, all_windows:true, pets:true, garage:true, basement:true, laundry:true };
  vi.stubEnv("ADMIN_TOKEN","isolated-test");
  try {
    expect(createInvitation({ ...input, windows: 12 }, "isolated-test")).toBeNull();
    const result = createInvitation(input, "isolated-test")!;
    const offer = readInvitation(new URL(result.url).hash.slice(8))!;
    expect(quotePreview(offer, result.promo_code)).toMatchObject({all_windows:true, windows:0, promo_amount_cents:27000});
    const rooms = buildWorkRooms({bedrooms:"4",fullBaths:"3",halfBaths:"1",deep:true,addons:{pets:true}});
    addAgreedRooms(rooms,offer);
    const second = partnerRoomNames(rooms);
    expect([true,false].map(flag => rooms.filter(r=>second.has(r.name) === flag)
      .flatMap(r=>r.items).filter(i=>i.label.includes("interior windows")).length).sort()).toEqual([0,1]);
    expect(rooms.flatMap(r=>r.items).filter(i=>i.label.includes("Blinds"))).toHaveLength(1);
  } finally { vi.unstubAllEnvs(); }
});
