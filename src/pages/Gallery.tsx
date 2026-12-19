import { Link } from "react-router-dom";
import { Bath, BedDouble, Check, CookingPot, Expand, LockKeyhole } from "lucide-react";
import SEO from "@/components/SEO";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { CHECKLIST } from "@/config/checklist";

// Only import individually approved, metadata-free public images here.
// Client reports and their private storage are never sources for this page.
type WorkPhoto = { src: string; alt: string; caption: string };
const publishedPhotos: WorkPhoto[] = [];

export function WorkPhotos({ photos }: { photos: readonly WorkPhoto[] }) {
  if (!photos.length) return null;
  return (
    <ul aria-label="Cleaning photos" className="mb-8 grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-5">
      {photos.map(({ src, alt, caption }) => (
        <li key={src}>
          <Dialog>
            <DialogTrigger className="group block w-full overflow-hidden rounded-2xl border border-border bg-card text-left">
              <img src={src} alt={alt} loading="lazy" className="aspect-[3/4] w-full object-cover" />
              <span className="flex min-h-12 items-center justify-between gap-1 px-3 py-2 font-medium">
                {caption}<Expand aria-hidden="true" size={16} className="shrink-0 text-primary" />
              </span>
            </DialogTrigger>
            <DialogContent aria-describedby={undefined} className="max-h-[94dvh] w-[94vw] max-w-3xl gap-3 overflow-auto rounded-xl p-3 [&>button]:right-1 [&>button]:top-1 [&>button]:grid [&>button]:size-11 [&>button]:place-items-center">
              <DialogTitle className="py-1 pl-1 pr-11">{caption}</DialogTitle>
              <img src={src} alt={alt} className="mx-auto max-h-[76dvh] w-full rounded-lg object-contain" />
            </DialogContent>
          </Dialog>
        </li>
      ))}
    </ul>
  );
}

const rooms = [
  { name: "Kitchen", icon: CookingPot },
  { name: "Bathroom", icon: Bath },
  { name: "Bedroom", icon: BedDouble },
];

export default function Gallery() {
  return (
    <div className="container max-w-6xl pb-10 pt-6 md:py-12">
      <SEO title="Our Work | Gatehouse Home Cleaning" url="https://www.gatehousehomecleaning.com/gallery"
        description="Explore the details we check in kitchens, bathrooms and bedrooms. Try a sample of the private photo report you receive after a Gatehouse cleaning." />
      <div className="mx-auto mb-6 max-w-2xl text-center md:mb-9">
        <h1 className="font-heading text-4xl font-bold text-sage-foreground md:text-5xl">Our Work</h1>
        <p className="mt-3 text-lg leading-relaxed">Here’s a look at what we check in each room before we send your private photo report.</p>
      </div>
      <WorkPhotos photos={publishedPhotos} />
      <div className="grid gap-4 md:grid-cols-3">
        {rooms.map(({ name, icon: Icon }) => (
          <section key={name} className="rounded-2xl border border-border bg-card p-5 md:p-6">
            <div className="flex items-center gap-3 text-sage-foreground">
              <Icon size={24} aria-hidden="true" />
              <h2 className="font-heading text-2xl font-bold">{name}</h2>
            </div>
            <ul className="mt-4 space-y-2">
              {CHECKLIST.find(room => room.room === name)?.tasks.slice(0, 3).map(task => (
                <li key={task} className="flex items-start gap-2">
                  <Check aria-hidden="true" className="mt-1 size-4 shrink-0 text-sage-foreground" />{task}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-center gap-x-6 text-center font-semibold text-primary">
        <Link className="inline-flex min-h-11 items-center underline underline-offset-4" to="/whats-included">Full cleaning checklist</Link>
        <Link className="inline-flex min-h-11 items-center underline underline-offset-4" to="/#sample-report">View a sample photo report</Link>
      </div>
      <div className="mx-auto mt-5 flex max-w-2xl items-start gap-3 rounded-2xl bg-secondary/40 p-4 text-sage-foreground">
        <LockKeyhole className="mt-1 size-5 shrink-0" aria-hidden="true" />
        <p>We only share photos of your home publicly with your separate written permission.</p>
      </div>
      <div className="mt-6 text-center">
        <Button asChild variant="hero" size="lg" className="w-full rounded-full sm:w-auto">
          <Link to="/quote" data-main-cta>See My Price</Link>
        </Button>
      </div>
    </div>
  );
}
