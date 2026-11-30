// @vitest-environment node
import { describe, it, expect } from "vitest";
import { missingRooms, sanitizeChecklist } from "../../api/cleaner";

const done = { name: "Kitchen", items: [], result: "complete" as const };
const after = [{ room: "Kitchen", kind: "after" }];
describe("room outcomes", () => {
  it("requires an explicit outcome even with a photo or a no-photo restriction", () => {
    const legacy = { rooms: [{ name: "Kitchen", items: [{ label: "Sink", done: true }] }] };
    expect(missingRooms(legacy, after)).toEqual(["Kitchen"]);
    expect(missingRooms(legacy, [], "Kitchen")).toEqual(["Kitchen"]);
  });
  it("requires one after photo for a cleaned room and honors photo restrictions", () => {
    expect(missingRooms({ rooms: [done] }, after)).toEqual([]);
    expect(missingRooms({ rooms: [done] }, [{ room: "Kitchen", kind: "before" }])).toEqual(["Kitchen"]);
    expect(missingRooms({ rooms: [done] }, [], "Kitchen")).toEqual([]);
    expect(missingRooms({ rooms: [done] }, [{ room: "Bathroom", kind: "after" }])).toEqual(["Kitchen"]);
  });
  it("requires a reason for partial or skipped work", () => {
    for (const result of ["partial", "skipped"] as const) {
      expect(missingRooms({ rooms: [{ ...done, result }] }, after)).toEqual(["Kitchen"]);
      expect(missingRooms({ rooms: [{ ...done, result, skip_reason: "Client asked us to leave the shelf alone" }] }, after)).toEqual([]);
    }
  });
});

describe("sanitizeChecklist", () => {
  it("keeps skip reasons and the problem note, trims oversized fields", () => {
    const out = sanitizeChecklist({
      rooms: [{ name: "Kitchen", items: [{ label: "x".repeat(200), done: true }], skip_reason: "  Locked  " }],
      problem_note: "Found damage",
    });
    expect(out).not.toBeNull();
    expect(out!.rooms[0].items[0].label.length).toBe(120);
    expect(out!.rooms[0].skip_reason).toBe("  Locked  "); // stored as typed; only emptiness is checked trimmed
    expect(out!.problem_note).toBe("Found damage");
  });

  it("rejects malformed payloads", () => {
    expect(sanitizeChecklist(null)).toBeNull();
    expect(sanitizeChecklist({ rooms: [] })).toBeNull();
    expect(sanitizeChecklist({ rooms: [{ name: "Kitchen", items: "nope" }] })).toBeNull();
  });

  it("B7: rejects one-letter rooms — a split-string corruption must never be stored", () => {
    const oneLetter = { rooms: [{ name: "H", items: [{ label: "Cleaned as agreed", done: false }] }] };
    expect(sanitizeChecklist(oneLetter)).toBeNull();
    const letters = {
      rooms: [
        { name: "Kitchen", items: [{ label: "Counters wiped", done: false }] },
        { name: "o", items: [{ label: "Cleaned as agreed", done: false }] },
      ],
    };
    expect(sanitizeChecklist(letters)).toBeNull();
    expect(sanitizeChecklist({ rooms: [{ name: " ", items: [{ label: "x", done: false }] }] })).toBeNull();
    const ok = sanitizeChecklist({ rooms: [{ name: "  Den  ", items: [{ label: "x", done: false }] }] });
    expect(ok?.rooms[0].name).toBe("Den");
  });
});
