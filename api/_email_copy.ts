import { ISSUE_CONFIRMATION, ISSUE_STEPS } from "../src/config/reclean.js";
import { bookingFrequencyLabel } from "../src/lib/bookingFrequency.js";

// Presentation only. Prices, recipients, deadlines and send/idempotency
// decisions remain with the booking-scoped callers.
const esc = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function emailDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return value;
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(date);
}

export function emailArrivalWindow(value: string): string {
  const labels: Record<string, string> = {
    morning: "7–11 AM ET", midday: "11 AM–2 PM ET", afternoon: "2–5 PM ET",
    flexible: "Flexible — we'll agree an arrival window with you",
  };
  return labels[value] ?? (value ? `${value}${/ET|Atlanta|Eastern/i.test(value) ? "" : " (Atlanta time)"}` : "To be confirmed");
}

export const paymentReviewCopy = `You have 24 hours after we send your photo report to approve payment or report an issue. If you do neither, we’ll charge your card at the next scheduled billing time after that window.\n\n${ISSUE_STEPS} ${ISSUE_CONFIRMATION} Only your new approval can authorize payment (closing the issue does not restart it).`;

export function paymentEmailCopy(amount: string): string {
  const charge = amount && amount !== "—" ? amount : "the agreed visit amount";
  return `Due today: $0.\n\nReview & pay: approving your photo report charges your card ${charge} immediately.\n\n${paymentReviewCopy}`;
}

export function emailDocument(options: {
  firstName: string; heading: string; paragraphs: string[];
  action?: { url: string; label: string };
  linkNote?: boolean;
  supportNote?: boolean;
  actionAfter?: number;
}): string {
  const paragraphs = options.paragraphs.flatMap((p) => p.split("\n\n")).filter(Boolean);
  const paragraph = (p: string) => `<p style="margin:14px 0;">${esc(p).replace(/\n/g, "<br>")}</p>`;
  const position = options.actionAfter ?? 2;
  const action = options.action ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0;max-width:100%;"><tr><td style="background:#904b29;border-radius:8px;text-align:center;"><a href="${esc(options.action.url)}" style="display:block;padding:14px 20px;color:#fff;font-size:18px;line-height:1.35;font-weight:bold;text-decoration:none;">${esc(options.action.label)}</a></td></tr></table>` : "";
  const notes = [
    options.action && options.linkNote !== false && "Keep this link private.",
    options.supportNote !== false && "Questions? Reply to this email.",
  ].filter(Boolean).join(" ");
  return `<div lang="en" style="font-family:Arial,sans-serif;max-width:540px;margin:0 auto;padding:16px;color:#292725;font-size:18px;line-height:1.5;overflow-wrap:anywhere;word-break:break-word;">` +
    `<p style="margin:0 0 12px;font-size:16px;font-weight:bold;color:#35563d;">Gatehouse Home Cleaning</p>` +
    `<h1 style="font-size:26px;line-height:1.2;margin:0 0 12px;">${esc(options.heading)}</h1>` +
    (options.firstName && !["there", "Gatehouse"].includes(options.firstName) ? `<p style="margin:0;">Hi ${esc(options.firstName)},</p>` : "") +
    paragraphs.slice(0, position).map(paragraph).join("") + action + paragraphs.slice(position).map(paragraph).join("") +
    (notes ? `<p style="border-top:1px solid #e6d8c9;padding-top:12px;font-size:16px;color:#4c4945;">${notes}</p>` : "") + "</div>";
}

function reviewMessage(firstName: string, link: string, heading: string, paragraphs: string[]) {
  const label = "View report";
  return {
    text: [`Hi ${firstName},`, heading, paragraphs[0], `${label}:\n${link}`, ...paragraphs.slice(1),
      "Keep this link private.", "Gatehouse Home Cleaning"].join("\n\n") + "\n",
    html: emailDocument({ firstName, heading, paragraphs, action: { url: link, label }, actionAfter: 1, supportNote: false }),
  };
}

export function reportEmail(options: {
  firstName: string; link: string; amount: string; deadline: string; autoChargeBlocked: boolean;
  frequency?: string | null;
  lockedUp?: boolean;
}): { text: string; html: string } {
  const amount = options.amount || "the visit amount shown on your report";
  const frequency = bookingFrequencyLabel(options.frequency);
  const approval = `“Approve & pay” charges your card ${amount}${frequency ? ` (${frequency})` : ""} immediately.`;
  const paragraphs = options.autoChargeBlocked ? [
    "Automatic charging is blocked for this visit. Only you can approve payment.",
    approval,
    `Something still wrong? ${ISSUE_STEPS}`,
  ] : [
    options.deadline ? `Review by ${options.deadline} (Atlanta time).` : "Please review your report within 24 hours.",
    approval,
    `Something wrong? ${ISSUE_STEPS} ${ISSUE_CONFIRMATION} It won’t restart on its own.`,
    "If you do neither within 24 hours after we send your report, we’ll charge your card at the next scheduled billing time.",
  ];
  paragraphs[0] += options.lockedUp ? "\nYour cleaner confirmed they locked up and left your home." :
    "\nYour cleaner has finished the visit. Check each room for completed or skipped work.";
  return reviewMessage(options.firstName, options.link, "Your cleaning report is ready", paragraphs);
}

export function emailReviewDeadline(deadlineMs: number): string {
  return Number.isFinite(deadlineMs) ? new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(deadlineMs) : "";
}

export function reportReminderEmail(options: {
  firstName: string; link: string; issueDeadlineMs: number; nowMs: number;
}): { text: string; html: string } {
  const deadline = emailReviewDeadline(options.issueDeadlineMs);
  const heading = "Your cleaning report is waiting";
  const remaining = options.nowMs < options.issueDeadlineMs;
  const paragraphs = remaining ? [
    `Review by ${deadline} (Atlanta time).`,
    `Choose “Approve & pay” to pay now. Something wrong? ${ISSUE_STEPS} ${ISSUE_CONFIRMATION} It won’t restart on its own.`,
    "If you do neither within 24 hours after we sent your report, we’ll charge your card at the next scheduled billing time.",
  ] : [
    "The 24-hour review period has ended. Check your payment status on your visit page.",
    "If you didn’t approve or report an issue, your card may be charged at the next scheduled billing time.",
  ];
  return reviewMessage(options.firstName, options.link, heading, paragraphs);
}

export function receiptEmail(firstName: string, heading: string, details: string, link: string, kind: "cleaning" | "cancellation" = "cleaning") {
  const help = kind === "cancellation"
    ? "Questions about this fee? Call Gatehouse at (770) 525-8599 with the booking number above."
    : `Something wrong? ${ISSUE_STEPS} We’ll reply within one business day.`;
  return {
    text: [`Hi ${firstName},`, heading, details, help, link, "Gatehouse Home Cleaning"].join("\n\n") + "\n",
    html: emailDocument({ firstName, heading, paragraphs: [details, help], supportNote: false,
      action: { url: link, label: kind === "cancellation" ? "View my visit" : "View report" } }),
  };
}
