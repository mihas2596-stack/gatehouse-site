import { useState } from "react";
import { CLEANER_CALL } from "@/config/entry";
import ClientContact from "@/components/ClientContact";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export type DispatchInfo = {
  version: string;
  answer: "accepted" | "declined" | null;
  access: "confirmed" | "unreachable" | "cancel_requested" | null;
  late: boolean;
  today: boolean;
};

export type JobUpdate = "accept" | "decline" | "late" | "entry_confirmed" | "unreachable" | "cancel_requested";

type Props = {
  dispatch: DispatchInfo;
  confirmed: boolean;
  entryReady?: boolean;
  name?: string | null;
  phone?: string | null;
  disabled: boolean;
  sending: boolean;
  error: string;
  onUpdate: (choice: JobUpdate) => void;
};

export default function CleanerDispatch({ dispatch, confirmed, entryReady, name, phone, disabled, sending, error, onUpdate }: Props) {
  const [confirm, setConfirm] = useState<"decline" | "cancel_requested" | null>(null);
  const accepted = dispatch.answer === "accepted";
  const today = confirmed && dispatch.today;
  const entry = dispatch.access;
  return (
    <section aria-label="Job response and entry" aria-busy={sending} className="space-y-3 rounded-xl bg-sage/20 p-3">
      {accepted ? (
        <p role="status" className="font-semibold text-sage-foreground">Job accepted{confirmed ? "." : ". Wait for Gatehouse to confirm the visit."}</p>
      ) : (
        <>
          <p className="font-semibold">Can you take this job?</p>
          <p className="text-sm">{CLEANER_CALL} Share your arrival time. If you can’t confirm entry, do not travel. Trips without access are unpaid.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" className="grow" disabled={disabled} onClick={() => onUpdate("accept")}>Accept job</Button>
            <Button type="button" variant="outline" className="grow" disabled={disabled} onClick={() => setConfirm("decline")}>Decline job</Button>
          </div>
        </>
      )}
      {today && !accepted && <p className="text-sm">Confirming entry or reporting a delay also accepts the job.</p>}
      {!confirmed && <p className="text-sm">Do not travel until Gatehouse confirms the visit and you confirm entry with the client.</p>}
      {confirmed && (
        <>
          {accepted && entry !== "confirmed" && <p className="font-medium">{CLEANER_CALL} Share your arrival time and confirm how to get in.</p>}
          <ClientContact phone={phone} name={name} />
          {today && (
            <>
              {entry === "confirmed" && <p role="status" className="font-semibold text-sage-foreground">Entry confirmed with the client.</p>}
              {entry === "unreachable" && <p role="status" className="rounded-lg bg-amber-50 p-3 font-semibold text-amber-950">
                You couldn’t reach the client. Do not travel. If you reach the client, confirm entry below. Otherwise call Gatehouse before departure.
              </p>}
              {entryReady === false ? <p className="font-semibold">Entry instructions are incomplete. Do not travel. Ask the client to update Home entry, then refresh.</p>
                : entry === null && <p className="text-sm">After your call, choose what happened. Do not travel until the client confirms entry.</p>}
              <div className="flex flex-wrap gap-2">
                {entry !== "confirmed" && <Button type="button" variant={accepted ? "default" : "outline"} className="grow" disabled={disabled || entryReady === false} onClick={() => onUpdate("entry_confirmed")}>Entry confirmed</Button>}
                {entry !== "unreachable" && <Button type="button" variant="outline" className="grow" disabled={disabled} onClick={() => onUpdate("unreachable")}>Can’t reach client</Button>}
                <Button type="button" variant="outline" className="grow" disabled={disabled} onClick={() => setConfirm("cancel_requested")}>Client cancelled</Button>
              </div>
              {dispatch.late && <p role="status" className="text-sm font-semibold">Delay recorded. Call the client and Gatehouse with your new arrival time.</p>}
            </>
          )}
        </>
      )}
      {((today && !dispatch.late) || accepted) && (
        <div className="flex flex-wrap items-center gap-x-4 border-t border-border">
          {today && !dispatch.late && <button type="button" className="min-h-11 font-semibold underline disabled:opacity-50" disabled={disabled} onClick={() => onUpdate("late")}>Running late</button>}
          {accepted && <button type="button" className="min-h-11 text-sm underline disabled:opacity-50" disabled={disabled} onClick={() => setConfirm("decline")}>Decline job</button>}
        </div>
      )}
      {sending && <p role="status">Saving your update…</p>}
      {error && <p role="alert" className="text-sm font-semibold text-destructive">{error}</p>}
      <AlertDialog open={!!confirm} onOpenChange={open => { if (!open) setConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm === "decline" ? "Decline this job?" : "Did the client ask to cancel?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === "decline"
                ? "You won’t be able to start this job. Gatehouse will need to arrange another cleaner."
                : "Gatehouse will review the request. Do not travel or start work. Only Gatehouse or the client can cancel the visit."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Go back</AlertDialogCancel>
            <AlertDialogAction disabled={disabled} onClick={() => { if (confirm) onUpdate(confirm); }}>
              {confirm === "decline" ? "Yes, decline" : "Send for review"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
