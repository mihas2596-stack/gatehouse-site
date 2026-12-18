import { CLEANER_CALL, CLEANER_NO_ENTRY, CLEANER_WAIT } from "@/config/entry";
import { BookOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

const sections = [
  {
    "title": "Before the visit",
    "paragraphs": [
      "Review the private offer in WhatsApp or Slack. Check the area, date, Atlanta arrival window, scope, and pay. Reply “I’ll take it” to accept. Open your visit link and bring your own equipment, cleaning products, and supplies.",
      "Wait for Gatehouse to confirm the visit before traveling. If you cannot take the job or can no longer attend, reply to the offer or call Gatehouse right away so we can arrange another cleaner. Check the address, entry instructions, pet notes, and photo restrictions.",
      `${CLEANER_CALL} ${CLEANER_NO_ENTRY}`,
      `If you can’t get in, contact the client first, then Gatehouse. Pause the visit and don’t submit a report until you’ve completed the cleaning. ${CLEANER_WAIT}`,
      "Once inside, tap Start cleaning if shown and wait for the checklist to open before you begin. If the visit was cancelled, do not start. Contact Gatehouse if the page does not open.",
      "If you find existing damage, describe it to Gatehouse before cleaning that area."
    ]
  },
  {
    "title": "During the visit",
    "paragraphs": [
      "Clean every booked room in the order that works for you. Use the room’s task list to check your work. For example, check kitchen counters for crumbs and sticky spots, the sink for food scraps, and the floor for visible debris. Fix anything you missed before marking the room complete.",
      "Mark each room once. If you skip anything, note what you skipped and why. If the client asks you to skip a room, one note is enough. If you damage an item or can’t clean an entire room and the client hasn’t agreed to skip it, contact Gatehouse right away. Wait for instructions before sending the report."
    ]
  },
  {
    "title": "After the visit",
    "paragraphs": [
      "Add one clear after photo to each room you cleaned where photos are allowed. If the client requested no photos in a room, record its status and leave out the photo. Check all rooms, gather your supplies, and secure the home as instructed.",
      "Once every room has a status, all required photos have uploaded, and there’s no open issue, tap Finish & send report. Wait for confirmation. The client gets the report directly. Gatehouse reviews client concerns. If we confirm that a task on the original checklist was missed or needs a touch-up, we’ll send you the details in writing and coordinate a time to return. Your agreed rate includes one return visit to correct the specific issue. Gatehouse will send your payment for the original visit within 1–3 business days after the visit, even if the client disputes the charge."
    ]
  }
];

export default function VisitGuide() {
  return <Dialog>
    <DialogTrigger asChild><Button variant="outline" className="min-h-11 gap-2"><BookOpen size={18} />Visit guide</Button></DialogTrigger>
    <DialogContent className="z-[120] max-h-[85dvh] w-[calc(100%-2rem)] overflow-y-auto rounded-xl">
      <DialogTitle>Visit guide</DialogTitle>
      <DialogDescription className="sr-only">Gatehouse cleaning instructions</DialogDescription>
      {sections.map(({ title, paragraphs }) => <section key={title}>
        <h2 className="font-heading text-lg font-semibold">{title}</h2>
        {paragraphs.map((p) => <p key={p} className="mt-2 text-base">{p}</p>)}
      </section>)}
      <DialogClose asChild><Button variant="outline" className="min-h-11">Close guide</Button></DialogClose>
    </DialogContent>
  </Dialog>;
}
