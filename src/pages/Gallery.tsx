import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronLeft, ChevronRight, Expand, LockKeyhole } from "lucide-react";
import SEO from "@/components/SEO";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { publishedPhotos, type WorkPhoto } from "@/config/workPhotos";

const initialCount = 6;

function Photo({ src, alt, full = false, wide = false }: { src: string; alt: string; full?: boolean; wide?: boolean }) {
  const [failed, setFailed] = useState(false);
  const frame = full ? "h-[min(70dvh,calc(94dvh-9rem))] w-full"
    : wide ? "aspect-[4/3] w-full md:aspect-[5/3]" : "aspect-[4/5] w-full";
  if (failed) {
    return <span role="status" className={frame + " grid place-items-center bg-muted p-3 text-center"}>Photo unavailable</span>;
  }
  return (
    <img src={src} alt={alt} loading={full ? "eager" : "lazy"} decoding="async"
      onError={() => setFailed(true)}
      className={frame + (full ? " object-contain" : " object-cover motion-safe:transition-transform motion-safe:duration-500 group-hover:scale-[1.025]")} />
  );
}

export function WorkPhotos({ photos }: { photos: readonly WorkPhoto[] }) {
  const [room, setRoom] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [index, setIndex] = useState<number | null>(null);
  const [comparison, setComparison] = useState<number | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const firstExtra = useRef<HTMLButtonElement>(null);
  if (!photos.length) return null;
  const rooms = Array.from(new Set(photos.flatMap(photo => photo.room ? [photo.room] : [])));
  const results = room ? photos.filter(photo => photo.room === room) : photos;
  const count = results.reduce((total, photo) => total + 1 + (photo.before?.length ?? 0), 0);
  const active = index === null ? null : results[index];
  const current = comparison === null ? active : active?.before?.[comparison];
  const stages: { label: string; value: number | null }[] = active?.before?.map((_, i, list) => ({
    label: list.length > 1 ? "Before " + (i + 1) : "Before",
    value: i,
  })) ?? [];
  stages.push({ label: "After", value: null });
  const step = (delta: number) => {
    setComparison(null);
    setIndex(i => i === null ? null : (i + delta + results.length) % results.length);
  };
  return (
    <div className="mb-7">
      {rooms.length > 1 && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
          <label className="relative">
            <span className="sr-only">Filter by room</span>
            <select value={room} onChange={e => { setRoom(e.target.value); setExpanded(false); }}
              className="min-h-11 appearance-none rounded-full border border-sage-foreground/40 bg-background pl-4 pr-10 font-medium text-sage-foreground">
              <option value="">All rooms</option>
              {rooms.map(name => <option key={name}>{name}</option>)}
            </select>
            <ChevronDown size={16} aria-hidden="true" className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sage-foreground" />
          </label>
          <span aria-live="polite" className="text-sm text-muted-foreground">{count} {count === 1 ? "photo" : "photos"}</span>
        </div>
      )}
      <ul aria-label="Cleaning photos" className="grid grid-cols-2 gap-x-3 gap-y-5 md:grid-cols-4 md:gap-5 lg:gap-6">
        {results.slice(0, expanded ? results.length : initialCount).map((photo, i) => (
          <li key={photo.src} className={photo.wide ? "col-span-2 min-w-0" : "min-w-0"}>
            <button type="button" ref={i === initialCount ? firstExtra : undefined} aria-haspopup="dialog"
              onClick={e => { trigger.current = e.currentTarget; setComparison(null); setIndex(i); }}
              className="group block w-full rounded-2xl text-left">
              <span className="relative block overflow-hidden rounded-2xl bg-muted">
                <Photo {...photo} />
                <Expand aria-hidden="true" className="absolute bottom-2 right-2 size-8 rounded-full bg-background/95 p-2 text-sage-foreground md:bottom-3 md:right-3" />
              </span>
              <span className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 px-0.5">
                <span className="font-semibold text-sage-foreground">{photo.caption}</span>
                <span className="text-sm text-muted-foreground">{photo.before ? "Before & after" : "After"}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {!expanded && results.length > initialCount && (
        <div className="mt-6 text-center">
          <Button variant="outline" type="button" className="min-h-11 rounded-full px-6" onClick={() => {
            setExpanded(true);
            requestAnimationFrame(() => firstExtra.current?.focus());
          }}>Show all {results.length} results</Button>
        </div>
      )}
      <Dialog open={!!active} onOpenChange={open => { if (!open) setIndex(null); }}>
        {active && current && index !== null && (
          <DialogContent aria-describedby={undefined}
            className="z-[150] max-h-[94dvh] w-[94vw] max-w-4xl gap-2 overflow-auto rounded-2xl p-3 sm:rounded-2xl [&>button]:right-1 [&>button]:top-1 [&>button]:grid [&>button]:size-11 [&>button]:place-items-center"
            onCloseAutoFocus={e => { e.preventDefault(); trigger.current?.focus({ preventScroll: true }); }}
            onKeyDown={e => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                step(e.key === "ArrowLeft" ? -1 : 1);
              }
            }}>
            <div className="flex min-h-8 flex-wrap items-center gap-x-3 pl-1 pr-11" aria-live="polite">
              <DialogTitle className="text-sage-foreground">{active.caption}</DialogTitle>
              <span className="text-sm tabular-nums text-muted-foreground">{index + 1} of {results.length}</span>
            </div>
            <Photo key={current.src} {...current} full />
            <div className="flex items-center justify-between gap-0 min-[360px]:gap-1">
              <button type="button" aria-label="Previous photo" className="grid size-11 shrink-0 place-items-center rounded-full hover:bg-muted" onClick={() => step(-1)} disabled={results.length < 2}>
                <ChevronLeft aria-hidden="true" />
              </button>
              {active.before ? (
                <div role="group" aria-label="Compare photos" className="flex rounded-full bg-muted p-0.5 min-[360px]:p-1">
                  {stages.map(({ label, value }) => (
                    <button key={label} type="button" aria-pressed={comparison === value}
                      className="min-h-11 min-w-11 whitespace-nowrap rounded-full px-0.5 text-sm font-semibold text-sage-foreground aria-pressed:bg-sage-foreground aria-pressed:text-white min-[360px]:px-2 sm:px-5 sm:text-base"
                      onClick={() => setComparison(value)}>{label}</button>
                  ))}
                </div>
              ) : <span className="text-sm font-semibold text-sage-foreground">After cleaning</span>}
              <button type="button" aria-label="Next photo" className="grid size-11 shrink-0 place-items-center rounded-full hover:bg-muted" onClick={() => step(1)} disabled={results.length < 2}>
                <ChevronRight aria-hidden="true" />
              </button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

export default function Gallery() {
  return (
    <div className="container max-w-6xl pb-10 pt-7 md:py-12">
      <SEO title="Our Work | Gatehouse Home Cleaning" url="https://www.gatehousehomecleaning.com/gallery"
        description="See real before and after photos from a Gatehouse home cleaning. Explore bedrooms, a bathroom, closets and a laundry room, then get your price online." />
      <div className="mx-auto mb-6 max-w-xl text-center md:mb-8">
        <h1 className="font-heading text-4xl font-bold text-sage-foreground md:text-5xl">Our Work</h1>
        <p className="mt-3 text-lg leading-relaxed">A closer look at one home we cleaned. Open a photo to see the details or compare before and after.</p>
      </div>
      <WorkPhotos photos={publishedPhotos} />
      <div className="border-t border-border pt-6">
        <div className="mx-auto flex max-w-xl items-start justify-center gap-2 text-sage-foreground">
          <LockKeyhole className="mt-1 size-4 shrink-0" aria-hidden="true" />
          <p>We only share photos of your home publicly with your separate written permission.</p>
        </div>
        <div className="mt-5 text-center">
          <Button asChild variant="hero" size="lg" className="w-full rounded-full sm:w-auto">
            <Link to="/quote" data-main-cta>See My Price</Link>
          </Button>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-x-6 text-center font-semibold text-primary">
          <Link className="inline-flex min-h-11 items-center underline underline-offset-4" to="/whats-included">Full cleaning checklist</Link>
          <Link className="inline-flex min-h-11 items-center underline underline-offset-4" to="/#sample-report">View a sample photo report</Link>
        </div>
      </div>
    </div>
  );
}
