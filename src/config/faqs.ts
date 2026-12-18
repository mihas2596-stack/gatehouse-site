import { ISSUE_CONFIRMATION, ISSUE_STEPS, RECLEAN_PROMISE } from "./reclean";
import { CANCELLATION_POLICY_SUMMARY } from "@/config/cancellation";
import { PHOTO_RETENTION_SUMMARY, PHOTO_PUBLICATION_PERMISSION } from "@/config/photo-privacy";
// All site FAQs live here so /faq and any JSON-LD stay in sync.
// Groups render as sections on /faq: Booking, Payment, Access, Quality.
export type FaqGroup = "Booking" | "Payment" | "Access" | "Quality";
export const FAQ_GROUPS: FaqGroup[] = ["Booking", "Payment", "Access", "Quality"];
export const FAQS: { q: string; a: string; group: FaqGroup; link?: { href: string; label: string } }[] = [
  {
    q: "How much does it cost?",
    group: "Booking",
    a: "Your price depends on bedrooms, full bathrooms, the cleaning service you choose, frequency and add-ons. Homes with 6+ bedrooms or 6+ full bathrooms — email hello@gatehousehomecleaning.com for a custom quote.",
    link: { href: "/quote", label: "See your cleaning price" },
  },
  {
    q: "How do I pay?",
    group: "Payment",
    a: "Booking is free — nothing is charged when you send your request. You have 24 hours to review your room-by-room photo report after we send it. Your card is charged when you approve the report, or at the next scheduled billing time after your 24-hour review window if you haven't reported an issue. If you report an issue, the automatic charge is blocked for that visit and never resumes on its own — you approve the report again to pay. If we learn the report email could not be delivered, the automatic charge does not run until the report reaches you another way.",
  },
  {
    q: "Is my card safe with you?",
    group: "Payment",
    a: "Yes. When you pay, your card is processed securely through Stripe, the payment platform used by millions of businesses. We never see or store your full card number.",
  },
  {
    q: "Do I need to be home?",
    group: "Access",
    a: "No. After we confirm your visit, open Your visit to tell us how to get in. You can be home, have someone meet us, or make another arrangement. Add any entry codes only on that private page.",
  },
  {
    q: "What about pets?",
    group: "Booking",
    a: "Pets are welcome. Add the pet option when you book so we can plan for hair and paw prints. Let us know if a pet should stay in a closed room while we work.",
  },
  {
    q: "How do I pause or cancel?",
    group: "Booking",
    a: `Cancel or reschedule on your visit page or by email. ${CANCELLATION_POLICY_SUMMARY} Rescheduling is always free. You can also pause or stop your recurring schedule at any time without a fee.`,
  },
  {
    q: "What if the cleaner can't make it?",
    group: "Booking",
    a: "We’ll contact you as soon as we know. If the arrival window has passed and your cleaner hasn’t arrived, call Gatehouse at (770) 525-8599 before cancelling. If your cleaner can’t come, we’ll offer a new date or cancel at no charge.",
  },
  {
    q: "What if I'm not happy with the cleaning?",
    group: "Quality",
    a: `Report a missed item within 24 hours after we send your photo report. ${ISSUE_STEPS} ${ISSUE_CONFIRMATION} After that, we can charge your card only with your new approval. ${RECLEAN_PROMISE} You can also email hello@gatehousehomecleaning.com with a photo. We review emails manually.`,
  },
  {
    q: "Who will be cleaning my home?",
    group: "Booking",
    a: "Cleans are done by independent cleaning professionals, matched to your home by Gatehouse after a phone screening. Before your visit, your visit page shows your cleaner's name (and a photo when they've agreed to share one). If your cleaner ever changes, we tell you before the visit.",
  },
  {
    q: "When will my cleaner arrive, and how long will the cleaning take?",
    group: "Booking",
    a: "Your confirmation shows your cleaner’s arrival window in Atlanta time. The cleaning itself can take longer than that window. It depends on your home’s size and the service you choose.",
    link: { href: "/contact", label: "Ask for a time estimate" },
  },
  {
    q: "What isn't included in a visit?",
    group: "Booking",
    a: "Exterior windows, walls, laundry, dishes, pet waste and biohazards are not part of a visit. Inside the oven, inside the fridge, inside cabinets and interior windows are optional add-ons with fixed prices — except on deep and move-in/out cleans, where oven, fridge and cabinet interiors are already included.",
    link: { href: "/whats-included", label: "See the full list" },
  },
  {
    q: "What happens with the photos in my report?",
    group: "Quality",
    a: `Photos are for your private report — rooms, not people; faces, documents and screens are avoided. Only you and the Gatehouse team can see them. ${PHOTO_RETENTION_SUMMARY} ${PHOTO_PUBLICATION_PERMISSION} Before your visit, mark any rooms you don't want photographed on your visit page.`,
  },
  {
    q: "Do you bring your own supplies and equipment?",
    group: "Booking",
    a: "Your cleaner brings the supplies and equipment for the visit — vacuum, mop, microfiber cloths, and standard household cleaning products — following the room-by-room checklist. You don't need to provide anything.",
  },
  {
    q: "What if you can't get into my home?",
    group: "Access",
    a: "Your cleaner will contact you to confirm entry before leaving. If we can’t reach you, the cleaner will wait to leave. If they arrive but can’t get in, we’ll pause the visit and contact you to arrange entry or a new date. Save codes only in Entry details on your private visit page.",
  },
  {
    q: "What if something gets damaged?",
    group: "Quality",
    a: "Send a written claim with photos to hello@gatehousehomecleaning.com within 48 hours of service completion. We'll review it with you directly. Two things worth knowing before you book: under our Terms, claims made after 48 hours can't be accepted, and disputes we can't resolve together go to binding arbitration (AAA) instead of court — see our Terms of Service for the details.",
  },
];
