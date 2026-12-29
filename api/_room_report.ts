import type { VisitPriority } from "./_visit_priority.js";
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
  arrival_request?: import("../src/lib/arrivalPreference.js").ArrivalRequest;
  team_started_by?: "lead" | "partner";
  lead_done?: string;
  partner_done?: string;
  team_correction?: boolean;
  correction_note?: string;
  team_access_review?: boolean;
  team_photo_review?: string[];
  partner_note?: string;
  team_note?: string; // Explicit customer instructions, never copied from Home entry.
  team_note_version?: string;
  team_revisions?: { lead?: string; partner?: string };
  email_only?: boolean;
  email_access?: string;
  email_access_source?: "owner" | "client" | "phone";
  visit_priority?: VisitPriority;
  priority_reviewed?: boolean;
  rooms: ChecklistRoom[];
  problem_note?: string;
  free_cancellation?: boolean; // Set by the server only on new requests.
  started_at?: string;
  submitted_at?: string;
  locked_on?: string; // Server-recorded cleaner confirmation for this service date.
  concerns?: CleanerConcern[];
  correction?: { room: string; task: string };
  delivery?: { at: string; sealed: string; first_at?: string; photo_ids?: string[] };
  previous_report?: { rooms: ChecklistRoom[]; paths: string[] };
};

export function roomNeeds(room: ChecklistRoom, photos: { room: string; kind: string }[], zones?: string | null, names?: string[]): string | null {
  if (!room.result) return "Choose a room result.";
  if (room.result !== "complete" && !room.skip_reason?.trim()) return "Add what you skipped and why.";
  if (room.result !== "skipped" && !room.no_photos && !photoBlocked(zones, room.name, names) &&
      !photos.some((p) => p.room === room.name && p.kind === "after")) return "Add one after photo.";
  return null;
}

export function skipNeedsOwner(room: ChecklistRoom, concerns: CleanerConcern[] = []): boolean {
  return room.result === "skipped" && !room.client_requested_skip &&
    !concerns.some((c) => c.kind === "room_skipped" && c.room === room.name && c.decision);
}

export function roomPhotosBlocked(checklist: Pick<Checklist, "rooms"> | null | undefined, zones: string | null | undefined, room: string): boolean {
  return photoBlocked(zones, room, checklist?.rooms?.map(r => r.name)) || checklist?.rooms?.some((r) => r.name === room && r.no_photos) === true;
}

export function customerRooms(rooms: ChecklistRoom[]): ChecklistRoom[] {
  return rooms.map((r) => ({
    name: r.name, items: (r.items ?? []).map(({ label, done }) => ({ label, done })),
    ...(r.result ? { result: r.result } : {}), ...(r.skip_reason ? { skip_reason: r.skip_reason } : {}),
    ...(r.no_photos ? { no_photos: true } : {}),
  }));
}

// An explicit no-work report is never billable, even when all skips were agreed.
// A completed room with a photo opt-out still counts as work.
export function allRoomsSkipped(rooms?: ChecklistRoom[] | null): boolean {
  return Array.isArray(rooms) && rooms.length > 0 && rooms.every(r => r.result === "skipped");
}

// Every unfinished room needs a price/scope decision before first publication.
// A client-requested skip explains the reason, not consent to the full price.
export function scopeReviewRooms(rooms?: ChecklistRoom[] | null): ChecklistRoom[] {
  return (Array.isArray(rooms) ? rooms : []).filter(r => r.result === "partial" || r.result === "skipped");
}

// Team submissions include an explicit task list. Older solo reports only
// recorded a room result and cannot be interpreted from their task flags.
export function teamReviewRooms(checklist?: Checklist | null): ChecklistRoom[] {
  const rooms = checklist?.rooms ?? [];
  if (!checklist?.lead_done || !checklist?.partner_done) return scopeReviewRooms(rooms);
  return rooms.filter(r => r.result !== "complete" || r.items.some(item => !item.done) ||
    checklist.team_photo_review?.includes(r.name));
}

export function teamApprovalOnly(checklist?: Checklist | null): boolean {
  return !!checklist?.lead_done && !!checklist.partner_done && (!!checklist.team_access_review || teamReviewRooms(checklist).length > 0);
}

export function reportSubmitted(row?: { report_status?: string | null; status?: string | null } | null): boolean {
  return row?.report_status === "submitted" || row?.status === "report_submitted";
}

export function cleaningStarted(row?: { checklist?: unknown } | null): boolean {
  const c = row?.checklist;
  return !!c && typeof c === "object" && "started_at" in c && typeof c.started_at === "string" && !!c.started_at;
}
