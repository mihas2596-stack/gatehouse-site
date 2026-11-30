import { describe, it, expect } from "vitest";
import { newCleanerToken, hashToken, tokenHashEquals } from "../../api/_db";
import { sanitizeChecklist, missingRooms } from "../../api/cleaner";

describe("cleaner link tokens", () => {
  it("are long, random and unique", () => {
    const a = newCleanerToken();
    const b = newCleanerToken();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(40);
  });
  it("hash is deterministic and never equals the token", () => {
    const t = newCleanerToken();
    expect(hashToken(t)).toBe(hashToken(t));
    expect(hashToken(t)).not.toBe(t);
    expect(tokenHashEquals(hashToken(t), hashToken(t))).toBe(true);
    expect(tokenHashEquals(hashToken(t), hashToken("other"))).toBe(false);
  });
});

describe("checklist sanitizing (server never trusts the cleaner payload)", () => {
  it("accepts a well-formed checklist and trims oversized fields", () => {
    const out = sanitizeChecklist({
      rooms: [{ name: "Kitchen", items: [{ label: "Counters", done: true }], skip_reason: "  " }],
      problem_note: "x".repeat(5000),
    });
    expect(out).not.toBeNull();
    expect(out!.rooms[0].items[0].done).toBe(true);
    expect(out!.rooms[0].skip_reason).toBeUndefined(); // blank reason dropped
    expect(out!.problem_note!.length).toBe(1000);
  });
  it("rejects malformed payloads", () => {
    expect(sanitizeChecklist(null)).toBeNull();
    expect(sanitizeChecklist({ rooms: "nope" })).toBeNull();
    expect(sanitizeChecklist({ rooms: [{ name: "K", items: [{ done: true }] }] })).toBeNull();
  });
  it("forces done to a strict boolean", () => {
    // B7: the fixture room needs a real (≥2-letter) name — "K" is rejected now.
    const out = sanitizeChecklist({ rooms: [{ name: "Kitchen", items: [{ label: "a", done: "yes" }] }] });
    expect(out!.rooms[0].items[0].done).toBe(false);
  });
});

describe("submission readiness", () => {
  const checklist = { rooms: [
    { name: "Kitchen", result: "complete" as const, items: [] },
    { name: "Bathroom", result: "skipped" as const, skip_reason: "Client requested privacy", client_requested_skip: true, items: [] },
    { name: "Bedroom", result: "partial" as const, skip_reason: "Couldn't move the wardrobe", items: [] },
  ] };
  it("requires an after photo for each cleaned room", () => {
    expect(missingRooms(checklist, [])).toEqual(["Kitchen", "Bedroom"]);
    expect(missingRooms(checklist, [{ room: "Kitchen", kind: "before" }])).toEqual(["Kitchen", "Bedroom"]);
    expect(missingRooms(checklist, [{ room: "Kitchen", kind: "after" }])).toEqual(["Bedroom"]);
    expect(missingRooms(checklist, [{ room: "Kitchen", kind: "after" }], "Bedroom")).toEqual([]);
  });
});

describe("night fixes 2026-10-22", () => {
  it("sanitizeChecklist rejects an empty rooms array", () => {
    expect(sanitizeChecklist({ rooms: [] })).toBeNull();
  });

});
