import { photoBlocked } from "./_photo_policy.js";

export const roomResults = { complete: "Complete", partial: "Partially complete", skipped: "Skipped" } as const;
export type RoomResult = keyof typeof roomResults;
export type ChecklistRoom = {
  name: string;
  items: { label: string; done: boolean }[];
  result?: RoomResult;
  skip_reason?: string;
  client_requested_skip?: boolean;
  no_photos?: boolean;
};
export type CleanerConcern = { id: string; room: string; kind: "damage" | "room_skipped"; note: string; decision?: string };
export type Checklist = {
  rooms: ChecklistRoom[];
  problem_note?: string;
  submitted_at?: string;
  locked_on?: string; // Server-recorded cleaner confirmation for this service date.
  concerns?: CleanerConcern[];
  correction?: { room: string; task: string };
  delivery?: { at: string; sealed: string; first_at?: string; photo_ids?: string[] };
  previous_report?: { rooms: ChecklistRoom[]; paths: string[] };
};

export function roomNeeds(room: ChecklistRoom, photos: { room: string; kind: string }[], zones?: string | null): string | null {
  if (!room.result) return "Choose a room result.";
  if (room.result !== "complete" && !room.skip_reason?.trim()) return "Add what you skipped and why.";
  if (room.result !== "skipped" && !room.no_photos && !photoBlocked(zones, room.name) &&
      !photos.some((p) => p.room === room.name && p.kind === "after")) return "Add one after photo.";
  return null;
}

export function skipNeedsOwner(room: ChecklistRoom, concerns: CleanerConcern[] = []): boolean {
  return room.result === "skipped" && !room.client_requested_skip &&
    !concerns.some((c) => c.kind === "room_skipped" && c.room === room.name && c.decision);
}

export function roomPhotosBlocked(checklist: Pick<Checklist, "rooms"> | null | undefined, zones: string | null | undefined, room: string): boolean {
  return photoBlocked(zones, room) || checklist?.rooms?.some((r) => r.name === room && r.no_photos) === true;
}

export function customerRooms(rooms: ChecklistRoom[]): ChecklistRoom[] {
  return rooms.map((r) => ({
    name: r.name, items: (r.items ?? []).map(({ label, done }) => ({ label, done })),
    ...(r.result ? { result: r.result } : {}), ...(r.skip_reason ? { skip_reason: r.skip_reason } : {}),
    ...(r.no_photos ? { no_photos: true } : {}),
  }));
}
