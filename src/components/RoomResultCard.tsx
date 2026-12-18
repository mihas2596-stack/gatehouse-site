import type { ReactNode } from "react";
import { roomResults, type ChecklistRoom } from "../../api/_room_report";

// The public example and the client report use the same room-level vocabulary.
// Photos and notes are supplied by the caller; the demo never fetches visit data.
export function RoomResultCard({ room, children }: {
  room: Pick<ChecklistRoom, "name" | "result" | "skip_reason">;
  children?: ReactNode;
}) {
  return (
    <article aria-label={room.name} className="min-w-0 rounded-xl border border-border bg-card p-3 text-left [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-heading text-lg font-bold text-sage-foreground">{room.name}</h4>
        <span className={`rounded-full px-3 py-1 text-sm font-semibold ${room.result === "complete" ? "bg-sage/30 text-sage-foreground" : "bg-amber-50 text-amber-950"}`}>
          {room.result ? roomResults[room.result] : "No result recorded"}
        </span>
      </div>
      {room.skip_reason && <p className="mt-2 text-base">{room.skip_reason}</p>}
      {children}
    </article>
  );
}
