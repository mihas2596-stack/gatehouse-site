import { RECLEAN_PROMISE } from "@/config/reclean";
import { useState } from "react";
import { CheckCircle2, Circle, ThumbsUp, Flag, RotateCcw, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import bedroomPhoto from "@/assets/hero-real-bedroom.webp";

type DemoState = "idle" | "approved" | "draft" | "issue";

type DemoCheck = { label: string; done: boolean; note?: string };

// Reuse only the already published bedroom photo. Its floor/baseboard
// detail is a crop of the same image, not another room or another clean.
// The checklist and reason are illustrative, not records of that visit.
export const bedroomPreview = ["Surfaces dusted", "Bed neatly made"];

const reportRooms: { name: string; photo?: { src: string; alt: string; caption: string }; checks: DemoCheck[] }[] = [
  {
    name: "Bedroom",
    photo: { src: bedroomPhoto, alt: "Bedroom floor and baseboard — detail from the homepage photo", caption: "Floor and baseboard detail from our homepage photo." },
    checks: [
      ...bedroomPreview.map(label => ({ label, done: true })),
      { label: "Trash removed", done: false, note: "There was no wastebasket in this room." },
    ],
  },
  {
    name: "Kitchen",
    checks: [
      { label: "Counters and backsplash wiped", done: true },
      { label: "Sink and fixtures cleaned", done: true },
      { label: "Floors vacuumed and mopped", done: true },
    ],
  },
  {
    name: "Bathroom",
    checks: [
      { label: "Toilet and shower cleaned", done: true },
      { label: "Mirror polished", done: true },
      { label: "Floors vacuumed and mopped", done: true },
    ],
  },
];

function RoomCard({ name, photo, checks }: { name: string; photo?: { src: string; alt: string; caption: string }; checks: DemoCheck[] }) {
  return (
    <div className="rounded-lg border border-border/70 bg-background p-3">
      <div className="min-w-0">
          <p className="text-base font-semibold text-sage-foreground">{name}</p>
          {photo && (
            <figure className="mt-2">
              <div className="aspect-[4/3] overflow-hidden rounded-lg">
                <img src={photo.src} alt={photo.alt} loading="lazy" className="h-full w-full origin-[100%_70%] scale-[1.6] object-cover object-right" />
              </div>
              <figcaption className="mt-2 text-sm leading-relaxed text-muted-foreground">{photo.caption}</figcaption>
            </figure>
          )}
          <p className="mt-4 text-sm font-semibold">Example checklist</p>
          <ul className="mt-2 space-y-1">
            {checks.map((check) => (
              <li key={check.label} className="text-sm leading-snug text-foreground">
                <span className="flex items-start gap-1.5">
                  {check.done ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                  ) : (
                    <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span>{check.label} — <strong>{check.done ? "Done" : "Not done"}</strong></span>
                </span>
                {check.note && <span className="mt-0.5 block pl-5 text-sm text-muted-foreground">{check.note}</span>}
              </li>
            ))}
          </ul>
      </div>
    </div>
  );
}

/**
 * Compact sample report: one room preview + an explicit "View sample
 * report" action. The full demo opens on demand — it is marked Sample/Demo
 * throughout, and its buttons are labeled demo actions that send nothing.
 */
const ReportShowcase = () => {
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<DemoState>("idle");

  return (
    <section className="border-b border-border/60 bg-background py-8 md:py-10" aria-label="Sample report">
      <div className="container">
        <div className="mx-auto max-w-2xl">
          <h2 className="text-center font-heading text-2xl font-bold text-sage-foreground md:text-heading-secondary">
            See a sample report
          </h2>
          <p className="mt-3 text-center text-base leading-relaxed text-foreground">
            See how each room’s result, after photos and checklist appear in your report.
          </p>

          <div className="mt-6 rounded-xl border border-border bg-card p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <p className="text-base font-bold text-sage-foreground">Visit report</p>
              <span className="rounded-full bg-peach px-2.5 py-1 text-sm font-bold uppercase tracking-wide text-foreground">
                SAMPLE — DEMO ONLY
              </span>
            </div>

            <div className="space-y-2">
              <RoomCard name={reportRooms[0].name} photo={reportRooms[0].photo} checks={reportRooms[0].checks} />
              {expanded && reportRooms.slice(1).map((room) => (
                <RoomCard key={room.name} name={room.name} photo={room.photo} checks={room.checks} />
              ))}
            </div>
            <p className="mt-3 text-sm text-muted-foreground">Items marked Not done include a reason, so you can decide whether to report an issue.</p>

            {state === "idle" && (
                  <div className="pt-4">
                    <p className="mb-3 text-center text-sm font-medium text-muted-foreground">
                      Try the demo actions below — they send nothing.
                    </p>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <Button
                        size="lg"
                        className="min-h-[48px] flex-1 rounded-full"
                        onClick={() => setState("approved")}
                      >
                        <ThumbsUp className="h-4 w-4" aria-hidden="true" /> Approve (demo)
                      </Button>
                      <Button
                        size="lg"
                        variant="outline"
                        className="min-h-[48px] flex-1 rounded-full"
                        onClick={() => setState("draft")}
                      >
                        <Flag className="h-4 w-4" aria-hidden="true" /> Report an issue (demo)
                      </Button>
                    </div>
                  </div>
                )}

                {state === "approved" && (
                  <div className="mt-4 rounded-lg bg-primary/10 p-4 text-center">
                    <ThumbsUp className="mx-auto h-5 w-5 text-primary" aria-hidden="true" />
                    <p className="mt-1 text-base font-bold text-sage-foreground">Demo only — no payment was taken.</p>
                    <p className="mt-0.5 text-sm text-muted-foreground">In a real report, approving charges your saved card.</p>
                    <button
                      type="button"
                      onClick={() => setState("idle")}
                      className="mt-2 inline-flex min-h-[44px] items-center gap-1 text-sm font-medium text-primary underline"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" /> Reset demo
                    </button>
                  </div>
                )}

                {state === "draft" && (
                  <div className="mt-4 rounded-lg bg-peach/40 p-4 text-center">
                    <p className="font-semibold">Sample issue: The kitchen counter needs attention.</p>
                    <p className="my-3 text-sm">Opening the form doesn’t pause payment. Send your message and wait for confirmation.</p>
                    <Button onClick={() => setState("issue")}>Send issue (demo)</Button>
                    <Button variant="link" onClick={() => setState("idle")}>Back</Button>
                  </div>
                )}

                {state === "issue" && (
                  <div className="mt-4 rounded-lg bg-peach/40 p-4 text-center">
                    <Flag className="mx-auto h-5 w-5 text-primary" aria-hidden="true" />
                    <p className="mt-1 text-base font-bold text-sage-foreground">
                      Demo only — no payment was taken.
                    </p>
                    <p className="mt-0.5 text-sm leading-snug text-muted-foreground">
                      Once we receive your issue, automatic payment is paused for that visit. {RECLEAN_PROMISE} After the fix, you approve the report again to pay — the automatic charge never resumes on its own.
                    </p>
                    <button
                      type="button"
                      onClick={() => setState("idle")}
                      className="mt-2 inline-flex min-h-[44px] items-center gap-1 text-sm font-medium text-primary underline"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" /> Reset demo
                    </button>
                  </div>
                )}
            {!expanded && (
              <Button
                variant="outline"
                size="lg"
                className="mt-4 w-full rounded-full"
                onClick={() => setExpanded(true)}
                aria-expanded="false"
              >
                Show all rooms <ChevronDown className="h-4 w-4" aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};

export default ReportShowcase;
