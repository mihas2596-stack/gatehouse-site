import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

type Props = { token: string; visitId: string; publication: string; paid: boolean };
type ReportReference = Omit<Props, "paid">;
type State = "unavailable" | "available" | "requested";

async function submit(action: "view_report" | "request_same_cleaner", props: ReportReference, signal: AbortSignal) {
  const response = await fetch("/api/report", {
    method: "POST", headers: { "Content-Type": "application/json" }, signal,
    body: JSON.stringify({ action, bt: props.token, visit_id: props.visitId, seen_publication_id: props.publication }),
  });
  const data = await response.json();
  if (response.status === 409 && data.error === "unavailable") return "unavailable";
  if (data.error === "report_changed" || data.error === "report_not_viewed") throw new Error("reload_report");
  if (!response.ok || !data.ok || !["unavailable", "available", "requested"].includes(data.same_cleaner)) throw Error();
  return data.same_cleaner as State;
}

// This marker follows the displayed report. Merely fetching a private page in
// the background, or opening an owner's preview, never marks it as viewed.
export function SameCleanerRequest({ token, visitId, publication, paid }: Props) {
  const marker = useRef<HTMLDivElement>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const requestVersion = useRef(0);
  const [state, setState] = useState<State>("unavailable");
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"view" | "request" | "unavailable" | "reload" | null>(null);
  useEffect(() => {
    const node = marker.current;
    if (!node) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    let checking = false;
    let visible = false;
    let checked = false;
    setState("unavailable"); setError(null); setBusy(false);
    async function mark() {
      if (!visible || document.visibilityState !== "visible" || checking || checked) return;
      checking = true;
      const version = requestVersion.current;
      try {
        const next = await submit("view_report", { token, visitId, publication }, controller.signal);
        checked = true;
        if (!controller.signal.aborted && version === requestVersion.current) { setState(next); setError(null); }
      } catch {
        if (!controller.signal.aborted && version === requestVersion.current) setError("view");
      } finally { checking = false; }
    }
    function measure() {
      if (!node) return;
      const rect = node.getBoundingClientRect();
      visible = rect.width > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
      if (visible) void mark();
    }
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) void mark();
    });
    if (observer) observer.observe(node);
    else { measure(); window.addEventListener("scroll", measure, { passive: true }); }
    function onVisibilityChange() {
      if (document.visibilityState === "visible") { checked = false; void mark(); }
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      controller.abort(); observer?.disconnect(); window.removeEventListener("scroll", measure);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [token, visitId, publication, paid, refresh]);

  async function request() {
    const controller = activeRequest.current;
    if (!controller || busy) return;
    requestVersion.current++;
    setBusy(true); setError(null);
    try {
      const next = await submit("request_same_cleaner", { token, visitId, publication }, controller.signal);
      if (!controller.signal.aborted) {
        setState(next);
        if (next === "unavailable") setError("unavailable");
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (cause instanceof Error && cause.message === "reload_report") {
          setState("unavailable"); setError("reload");
        } else setError("request");
      }
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <div ref={marker} className="min-h-px" aria-live="polite">
    {paid && state === "available" && <div className="my-5">
      <Button variant="outline" className="min-h-[44px]" disabled={busy} onClick={() => void request()}>
        {busy ? "Sending request…" : "Request the same cleaner"}
      </Button>
      <p className="mt-2 text-sm text-muted-foreground">We’ll check availability. Sending this request won’t book a visit or charge your card.</p>
    </div>}
    {paid && state === "requested" && <p className="my-5 text-sm" role="status">
      Request received. We’ll check your cleaner’s availability and contact you. No visit is booked and there’s no charge.
    </p>}
    {paid && error === "unavailable" && <p className="my-2 text-sm">A same-cleaner request is unavailable for this visit.</p>}
    {paid && error === "reload" && <p className="my-2 text-sm">Your report changed. Refresh the page to see the latest visit details.</p>}
    {paid && error === "request" && <p role="alert" className="my-2 text-sm">We couldn’t confirm your request. Try again.</p>}
    {paid && error === "view" && <button className="min-h-[44px] text-sm underline" type="button" onClick={() => setRefresh(v => v + 1)}>Retry loading visit options</button>}
  </div>;
}
