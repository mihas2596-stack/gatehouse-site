import { Mail, MessageCircle, X } from "lucide-react";
import { Dialog, DialogClose, DialogDescription, DialogOverlay, DialogPortal, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Content } from "@radix-ui/react-dialog";
import portrait from "@/assets/nik-founder.jpeg";

// Both links open the customer's own app. No automatic messages or opt-in.
export const NICK_SMS = "sms:+17705258599";
const ownerEmail = "hello@gatehousehomecleaning.com";

export function OwnerContactLinks() {
  const option = "group flex min-h-12 items-center gap-3 rounded-xl border border-border bg-background px-3 py-2 text-left hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <div className="grid min-w-0 gap-2">
      <a href={NICK_SMS} className={option}>
        <MessageCircle size={19} aria-hidden="true" className="shrink-0 text-primary" />
        <span>
          <span className="block font-semibold text-primary group-hover:underline">Text Nick</span>
          <span className="block text-sm text-foreground">(770) 525-8599</span>
        </span>
      </a>
      <a href={`mailto:${ownerEmail}`} className={option}>
        <Mail size={19} aria-hidden="true" className="shrink-0 text-primary" />
        <span className="min-w-0">
          <span className="block font-semibold text-primary group-hover:underline">Email Nick</span>
          <span className="block text-sm text-foreground [overflow-wrap:anywhere]">{ownerEmail}</span>
        </span>
      </a>
    </div>
  );
}

export default function AskNick() {
  return (
    <Dialog>
      <DialogTrigger className="mt-2 inline-flex min-h-12 max-w-full items-center justify-center gap-2 rounded-lg text-[15px] text-sage-foreground focus-visible:ring-2 focus-visible:ring-ring min-[360px]:text-base nav:hidden">
        <img src={portrait} width={38} height={38} alt="" className="size-9 shrink-0 rounded-full object-cover object-top ring-1 ring-border min-[360px]:size-[38px]" />
        <span className="text-left">
          Questions? <span className="font-semibold text-primary underline underline-offset-4">Contact the owner</span>
        </span>
      </DialogTrigger>
      <DialogPortal>
        <DialogOverlay className="z-[150] bg-black/40" />
        <Content className="fixed left-1/2 top-1/2 z-[151] max-h-[90dvh] w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border bg-background p-4 shadow-warm-lg sm:p-6">
          <div className="flex items-center gap-3 pr-8">
            <img src={portrait} alt="" width={52} height={52} className="h-[52px] w-[52px] shrink-0 rounded-full object-cover object-top" />
            <DialogTitle className="font-heading text-xl font-bold leading-tight text-sage-foreground">Hi, I’m Nick, the owner.</DialogTitle>
          </div>
          <DialogDescription className="my-4 text-base text-foreground">Have a question about your cleaning? Text or email me directly.</DialogDescription>
          <OwnerContactLinks />
          <DialogClose aria-label="Close" className="absolute right-1.5 top-1.5 inline-flex size-11 items-center justify-center rounded-full hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"><X size={20} aria-hidden="true" /></DialogClose>
        </Content>
      </DialogPortal>
    </Dialog>
  );
}
