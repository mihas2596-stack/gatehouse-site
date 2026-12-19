import { Link } from "react-router-dom";
import { Mail, MessageCircle, Phone, X } from "lucide-react";
import { Dialog, DialogClose, DialogDescription, DialogOverlay, DialogPortal, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Content } from "@radix-ui/react-dialog";
import portrait from "@/assets/nik-founder.jpeg";

// Let the customer send from their own phone. No automatic texts, opt-in,
// private booking details or website relay in the conversation.
export const NICK_SMS = "sms:+17705258599";

export default function AskNick() {
  const option = "flex min-h-12 items-center justify-center gap-2 rounded-xl border border-border bg-card px-3 py-2 font-semibold text-primary hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <Dialog>
      <DialogTrigger className="mt-2 inline-flex min-h-12 max-w-full items-center justify-center gap-2 rounded-lg text-[15px] text-sage-foreground focus-visible:ring-2 focus-visible:ring-ring min-[360px]:text-base xl:mt-0 xl:shrink-0 xl:gap-1.5 xl:rounded-full xl:border xl:border-sage-foreground/30 xl:bg-card xl:px-4 xl:font-semibold xl:hover:bg-sage/20">
        <img src={portrait} width={38} height={38} alt="" className="size-9 shrink-0 rounded-full object-cover object-top ring-1 ring-border min-[360px]:size-[38px] xl:hidden" />
        <span className="text-left xl:hidden">
          Questions? <span className="font-semibold text-primary underline underline-offset-4">Ask Nick, the owner</span>
        </span>
        <MessageCircle className="hidden xl:block" aria-hidden="true" size={18} />
        <span className="hidden xl:inline">Ask Nick</span>
      </DialogTrigger>
      <DialogPortal>
        <DialogOverlay className="z-[150] bg-black/40" />
        <Content className="fixed left-1/2 top-1/2 z-[151] max-h-[90dvh] w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border bg-background p-4 shadow-warm-lg sm:p-6">
          <div className="flex items-center gap-3 pr-8">
            <img src={portrait} alt="" width={52} height={52} className="h-[52px] w-[52px] shrink-0 rounded-full object-cover object-top" />
            <DialogTitle className="font-heading text-xl font-bold leading-tight text-sage-foreground">Hi, I’m Nick, the owner.</DialogTitle>
          </div>
          <DialogDescription className="my-4 text-base text-foreground">Have a question before booking?</DialogDescription>
          <div className="grid gap-2">
            <a href={NICK_SMS} className="flex min-h-12 items-center justify-center gap-2 rounded-xl bg-primary px-3 py-2 font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring">
              <MessageCircle size={18} aria-hidden="true" />Text Nick
            </a>
            <p className="mb-1 text-center text-sm text-muted-foreground">Opens your messaging app. You can also text (770) 525-8599 from your phone.</p>
            <a href="tel:+17705258599" className={option}><Phone size={18} aria-hidden="true" />Call Nick</a>
            <Link to="/contact" className={option}><Mail size={18} aria-hidden="true" />Send a message</Link>
            <p className="text-center text-sm text-muted-foreground">For website messages, I’ll reply by email within one business day.</p>
          </div>
          <DialogClose aria-label="Close" className="absolute right-1.5 top-1.5 inline-flex size-11 items-center justify-center rounded-full hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"><X size={20} aria-hidden="true" /></DialogClose>
        </Content>
      </DialogPortal>
    </Dialog>
  );
}
