import { priorityNames, priorityRoom, type VisitPriority } from "../../api/_visit_priority";
import { RoomResultCard } from "./RoomResultCard";
import { roomResults, type ChecklistRoom } from "../../api/_room_report";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { validServiceDate } from "@/config/service-area";
import { fmtDateUS } from "@/lib/formatDate";

// V4: one shared report body for /visit (embedded section) and /report
// (standalone page). The CONTENT never changes with state — only the
// actions around it do — so a paid report shows the same photos and
// checklist as an awaiting one.
//
// Photo tiles are zoomable on both pages through ZoomablePhoto: the
// dialog is portaled to <body> so it sits above the fixed header
// (z-110 vs the header's z-100) — a global `isolation: isolate` on
// main/section/footer caps any in-page dialog below the header,
// so no z-index inside the page can win; the portal escapes it.
// has a 44px Close button, closes on Escape or backdrop tap, locks
// body scroll while open, and returns focus to the thumbnail that
// opened it.

const fmtDeadline = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
};

export function ReviewNotice({ report, children }: {
  report: { report_window_ends?: string | null; deadline?: string | null; review_elapsed?: boolean; charge_timer_blocked?: boolean; charge_timer_block_reason?: string | null };
  children?: ReactNode;
}) {
  const blocked = Boolean(report.charge_timer_blocked || report.charge_timer_block_reason);
  const end = report.report_window_ends ?? (!blocked ? report.deadline : null);
  const date = !report.review_elapsed && end ? fmtDeadline(end) : "";
  const automatic = !blocked && !report.review_elapsed && report.deadline && children;
  if (!date && !automatic && report.charge_timer_block_reason !== "issue_ever" && report.charge_timer_block_reason !== "approval_required") return null;
  return (
    <div className="mb-4 space-y-1 rounded-xl bg-sage/20 p-3 text-left">
      {date && <p className="text-base text-sage-foreground">Review by <strong>{date}</strong> (Atlanta time).</p>}
      {automatic && <p className="text-sm">{children}</p>}
      {report.charge_timer_block_reason === "approval_required" && <p className="text-sm font-medium">We’ll charge your card only if you approve this report.</p>}
      {report.charge_timer_block_reason === "issue_ever" && <p className="text-sm font-medium">Automatic payment is disabled for this visit because an issue was reported.</p>}
    </div>
  );
}

export type ApprovalDateBlock = { date: string; reclean: boolean };

export function ApprovalDateNotice({ date, reclean }: { date?: string | null; reclean?: boolean }) {
  const dateLabel = date && validServiceDate(date) ? fmtDateUS(date) : null;
  const message = reclean
    ? `You can approve the report after your re-clean${dateLabel ? ` on ${dateLabel}` : ""}.`
    : dateLabel
      ? `This visit is on ${dateLabel} — you can approve the report after the visit.`
      : "You can approve the report after your visit.";
  return (
    <p className="mb-3 rounded-lg border border-border bg-muted p-3 text-sm font-medium" role="status">
      {message}
    </p>
  );
}

export type ReportPhotoItem = {
  url: string;
  thumb_url?: string | null;
  room?: string;
  note?: string;
  kind?: string;
};

export type ReportChecklistData = {
  visit_priority?: VisitPriority;
  rooms: ChecklistRoom[];
  problem_note?: string;
};

export function ZoomablePhoto({ src, alt, children, photos, index }: {
  src: string;
  alt: string;
  children: ReactNode;
  // Cabinets audit (fix 5): when the full photo list is passed, the
  // dialog gains Previous / Next and a counter (room + Before/After
  // travel in the alt text). Without it, the dialog stays single-frame.
  photos?: Array<{ src: string; alt: string }>;
  index?: number;
}) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState(0);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  const hasNav = Boolean(photos && photos.length > 1 && typeof index === "number");
  const currentPhoto = hasNav && photos ? photos[current] ?? { src, alt } : { src, alt };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
      if (hasNav && photos) {
        if (e.key === "ArrowRight") setCurrent((c) => Math.min(c + 1, photos.length - 1));
        if (e.key === "ArrowLeft") setCurrent((c) => Math.max(c - 1, 0));
      }
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      triggerRef.current?.focus();
    };
  }, [open, hasNav, photos]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="block w-full text-left"
        onClick={() => { setCurrent(index ?? 0); setOpen(true); }}
        aria-label={`Enlarge photo: ${alt}`}
      >
        {children}
      </button>
      {open && createPortal(
        <div
          className="fixed inset-0 z-[110] bg-black/90 flex flex-col items-center justify-center p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
          role="dialog"
          aria-modal="true"
          aria-label={`Enlarged photo: ${currentPhoto.alt}`}
          onClick={() => setOpen(false)}
        >
          <img
            src={currentPhoto.src}
            alt={currentPhoto.alt}
            className="max-w-full max-h-[75vh] object-contain rounded-lg"
            onClick={(e) => e.stopPropagation()}
          />
          {hasNav && photos && (
            <p className="text-white text-sm mt-3 text-center">
              Photo {current + 1} of {photos.length} — {currentPhoto.alt}
            </p>
          )}
          {hasNav && photos && (
            <div className="flex items-center gap-3 mt-3" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                aria-label="Previous photo"
                disabled={current === 0}
                className="min-h-[44px] min-w-[44px] px-4 rounded-lg bg-white text-black text-sm font-semibold disabled:opacity-40"
                onClick={() => setCurrent((c) => Math.max(c - 1, 0))}
              >
                Previous
              </button>
              <button
                type="button"
                aria-label="Next photo"
                disabled={current === photos.length - 1}
                className="min-h-[44px] min-w-[44px] px-4 rounded-lg bg-white text-black text-sm font-semibold disabled:opacity-40"
                onClick={() => setCurrent((c) => Math.min(c + 1, photos.length - 1))}
              >
                Next
              </button>
            </div>
          )}
          <button
            ref={closeRef}
            type="button"
            aria-label="Close enlarged photo"
            className="absolute top-4 right-4 min-h-[44px] min-w-[44px] px-3 rounded-lg bg-white text-black text-sm font-semibold"
            onClick={() => setOpen(false)}
          >
            Close
          </button>
        </div>,
        document.body
      )}
    </>
  );
}

// Checklist with a visible legend: symbols alone don't explain
// themselves, and an unfilled item must never read as done.
export function ReportChecklistView({ checklist }: { checklist: ReportChecklistData }) {
  if (!checklist || checklist.rooms.length === 0) return null;
  if (checklist.rooms.some((r) => r.result)) return (
    <div className="mb-4"><h3 className="mb-2 font-semibold">Room results</h3>
      <ul className="divide-y">{checklist.rooms.map((r) => <li key={r.name} className="py-2">
        <div className="flex flex-wrap justify-between gap-2"><strong>{r.name}</strong><span>{r.result ? roomResults[r.result] : "No result recorded"}</span></div>
        {r.skip_reason && <p className="mt-1 text-sm">{r.skip_reason}</p>}
      </li>)}</ul>
    </div>
  );
  return (
    <div className="mb-4">
      <h3 className="font-semibold mb-2">What was done</h3>
      <p className="text-sm text-muted-foreground mb-2">
        <span aria-hidden="true">✓ Done · ○ Not done</span>
        <span className="sr-only">Checklist legend: checkmark means done, circle means not done.</span>
      </p>
      {checklist.rooms.map((r) => (
        <div key={r.name} className="mb-2">
          <p className="text-sm font-semibold">
            {r.name}
            {r.skip_reason ? <span className="font-normal text-muted-foreground"> — skipped: {r.skip_reason}</span> : null}
          </p>
          <ul className="pl-5 text-sm">
            {r.items.map((it, i) => (
              <li key={i} className={`list-none ${it.done ? "" : "text-muted-foreground"}`}>
                <span aria-hidden="true">{it.done ? "✓ " : "○ "}</span>
                <span className="sr-only">{it.done ? "Done: " : "Not done: "}</span>
                {it.label}
              </li>
            ))}
          </ul>
        </div>
      ))}

    </div>
  );
}

export type ReportPhotoNavContext = {
  // Position of this photo in the whole report, in display order.
  index: number;
  total: number;
  // Full-size list for the lightbox Previous / Next (alt carries room
  // + Before/After). Photos without a URL are left out.
  photos: Array<{ src: string; alt: string }>;
  // Caption for the grid tile: "Before" / "After", plus a frame
  // number when several photos in the room share the same stage.
  frameLabel: string;
};

export function ReportContent({
  photoItems,
  checklist,
  excludedRooms,
  photosExpired = false,
  renderPhoto,
}: {
  photoItems: ReportPhotoItem[];
  checklist?: ReportChecklistData | null;
  excludedRooms?: string[];
  photosExpired?: boolean;
  renderPhoto: (p: ReportPhotoItem, i: number, ctx: ReportPhotoNavContext) => ReactNode;
}) {
  const roomTargets = useRef(new Map<string, HTMLDivElement>());
  // Use the same room order for the cards and the zoom viewer. Keep rooms
  // without photos, photos without a matching checklist row and older reports.
  const results = new Map<string, ChecklistRoom>();
  const grouped = new Map<string, ReportPhotoItem[]>();
  if (checklist?.rooms.some(r => r.result)) {
    for (const room of checklist.rooms) {
      results.set(room.name, room);
      grouped.set(room.name, []);
    }
  }
  for (const p of photoItems ?? []) {
    const key = p.room || "Your home";
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(p);
  }
  const priority = checklist?.visit_priority;
  const rooms = [...grouped.entries()];
  if (priority) rooms.sort(([a], [b]) => Number(priorityRoom(priority, b)) - Number(priorityRoom(priority, a)));
  const hasPhotos = rooms.some(([, items]) => items.length > 0);
  const shown = new Set(rooms.filter(([, items]) => items.length).map(([r]) => r.toLowerCase()));
  const excluded = (excludedRooms ?? [])
    .map((r) => r.trim())
    .filter((r) => r && !shown.has(r.toLowerCase()));
  // Flat display order (room order, before before after) — the
  // lightbox navigates this list, and the counter reads from it.
  const sortedRooms = rooms.map(([room, items]) => ({
    room,
    items: [...items].sort((a, b) => (a.kind === "before" ? 0 : 1) - (b.kind === "before" ? 0 : 1)),
  }));
  const needsReview = sortedRooms.filter(({ room }) => results.has(room) && results.get(room)?.result !== "complete");
  const flat: Array<{ p: ReportPhotoItem; room: string; alt: string }> = [];
  for (const { room, items } of sortedRooms) {
    for (const p of items) {
      if (!p.url) continue;
      flat.push({ p, room, alt: `${room} — ${p.kind === "before" ? "before" : "after"} cleaning` });
    }
  }
  const flatIndex = new Map<ReportPhotoItem, number>();
  flat.forEach((f, i) => flatIndex.set(f.p, i));
  return (
    <>
      {photosExpired && (
        <p className="text-sm text-muted-foreground mb-3">
          {hasPhotos ? "Some report photos are" : "Report photos are"} no longer available because their 90-day access period has ended.
        </p>
      )}
      {!hasPhotos && !photosExpired && (
        <p className="text-sm text-muted-foreground mb-3">No photos are included in this report.</p>
      )}
      {excluded.length > 0 && (
        <div className="mb-4">
          <h3 className="font-semibold mb-2">Not photographed</h3>
          <p className="text-sm text-muted-foreground">
            You asked us not to photograph: {excluded.join(", ")}. No photos were taken in these rooms.
          </p>
        </div>
      )}
      {priority && (
        <div className="mb-3 rounded-xl bg-sage/20 px-4 py-3 text-sage-foreground">
          <p className="font-semibold">Your priority: {priorityNames[priority]}</p>
          <p className="mt-1 text-sm">Your cleaner reviewed this area. See the room results below for any missed work.</p>
        </div>
      )}
      {results.size > 0 && (
        <div className="mb-4 text-left">
          <h3 className="mb-2 font-semibold">Room results</h3>
          <div role="group" aria-label="Room overview" className={needsReview.length
            ? "rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-950"
            : "rounded-xl bg-sage/30 px-3 py-2 text-sage-foreground"}>
            <p className="font-semibold">{results.size - needsReview.length} of {results.size} {results.size === 1 ? "room" : "rooms"} marked complete</p>
            {needsReview.length > 0 && (
              <>
                <p className="mt-1 text-sm">Review the rooms that weren’t marked complete.</p>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                  {needsReview.map(({ room }) => (
                    <button key={room} type="button" className="min-h-11 max-w-full text-left font-medium underline underline-offset-4 [overflow-wrap:anywhere]"
                      onClick={() => {
                        const target = roomTargets.current.get(room);
                        target?.focus({ preventScroll: true });
                        target?.scrollIntoView({ block: "start" });
                      }}>
                      View {room}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {sortedRooms.map(({ room, items }) => {
        const result = results.get(room);
        const photos = items.length > 0 && (
          <div className={`mt-3 grid gap-2 ${items.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
            {items.map((p, i) => {
              const sameStage = items.filter((x) => x.kind === p.kind);
              const n = sameStage.indexOf(p) + 1;
              const stage = p.kind === "before" ? "Before" : "After";
              const frameLabel = sameStage.length > 1 ? `${stage} · ${n} of ${sameStage.length}` : stage;
              const ctx: ReportPhotoNavContext = {
                index: flatIndex.get(p) ?? 0,
                total: flat.length,
                photos: flat.map((f) => ({ src: f.p.url as string, alt: f.alt })),
                frameLabel,
              };
              return (
                <div key={i}>{renderPhoto(p, i, ctx)}</div>
              );
            })}
          </div>
        );
        return (
          <div key={room} ref={el => {
            if (el) roomTargets.current.set(room, el);
            else roomTargets.current.delete(room);
          }} tabIndex={-1} className="mb-4 scroll-mt-28 rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
            {result ? (
              <RoomResultCard room={result}>
                {photos}
              </RoomResultCard>
            ) : (
              <>
                <h3 className="mb-2 font-semibold">{room}</h3>
                {photos}
              </>
            )}
          </div>
        );
      })}
      {checklist && !results.size && <ReportChecklistView checklist={checklist} />}
      <details className="my-3 border-t border-border text-base">
        <summary className="cursor-pointer py-3 font-semibold">Was anything damaged?</summary>
        <p>For a damage claim, <a className="underline" href="mailto:hello@gatehousehomecleaning.com?subject=Damage%20claim">email Gatehouse about the damage</a> within 48 hours after cleaning ends. Include a detailed description, photos and proof of value if applicable. Late claims are waived.</p>
        <p className="mt-2">For missed cleaning, use “Report an issue” and send your message within 24 hours after we send the report. The damage claim deadline is separate.</p>
        <a href="/terms" target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center underline">Read sections 7 and 10 of our Terms</a>
      </details>
    </>
  );
}
