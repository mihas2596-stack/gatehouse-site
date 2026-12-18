import { describe, expect, it } from "vitest";
import { emailArrivalWindow, emailDate, emailDocument, paymentEmailCopy, receiptEmail, reportEmail, reportReminderEmail } from "../../api/_email_copy";
import { cleanerEmailDraft, cleanerJobMessage } from "../lib/cleanerMessage";

describe("customer email clarity", () => {
  it("formats a date without changing the requested day and labels Atlanta arrival windows", () => {
    expect(emailDate("2027-01-15")).toBe("Friday, January 15, 2027");
    expect(emailDate("2027-02-30")).toBe("2027-02-30");
    expect(emailArrivalWindow("midday")).toBe("11 AM–2 PM ET");
    expect(emailArrivalWindow("flexible")).toContain("agree an arrival window");
  });

  it("keeps quote lines separate, escapes customer text and offers one main action", () => {
    const html = emailDocument({ firstName: '<img src=x>', heading: "Request received",
      paragraphs: ["Date: Friday\nPrice: $189", "First paragraph\n\nNext paragraph"],
      action: { url: 'https://example.com/?a=1&b="2"', label: "View my visit" },
    });
    expect(html).toContain("Date: Friday<br>Price: $189");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("<img");
    expect(html).toContain("?a=1&amp;b=&quot;2&quot;");
    expect(html.match(/<table /g)).toHaveLength(1);
  });

  it("states immediate approval payment, the send-based 24-hour clock and the permanent issue block", () => {
    const text = paymentEmailCopy("$189");
    expect(text).toContain("Due today: $0");
    expect(text).toContain("24 hours after we send your photo report");
    expect(text).toContain("send your message. Wait for confirmation");
    expect(text).toContain("charges your card $189 immediately");
    expect(text).toContain("next scheduled billing time");
    expect(text).toContain("closing the issue does not restart it");
    expect(paymentEmailCopy("—")).toContain("the agreed visit amount");
    expect(paymentEmailCopy("—")).not.toContain("—");
  });

  it("a reissued report after a complaint never announces an automatic payment deadline", () => {
    const common = { firstName: "Jane", amount: "$189", deadline: "Friday, 3 PM", link: "https://example.com/visit" };
    const blocked = reportEmail({ ...common, autoChargeBlocked: true });
    expect(blocked.text).toContain("charges your card $189 immediately");
    expect(blocked.text).toContain("Automatic charging is blocked for this visit");
    expect(blocked.text).not.toContain("Review by");
    expect(blocked.text).not.toContain("charged automatically 24 hours");
    const normal = reportEmail({ ...common, autoChargeBlocked: false });
    for (const body of [blocked.text, blocked.html, normal.text, normal.html]) {
      expect(body).toContain("Open “Report an issue” and send your message.");
    }
    expect(normal.text).toContain("next scheduled billing time");
    expect(normal.text).toContain("Review by Friday, 3 PM (Atlanta time)");
  });

  it("report reminders use one private action, exact Atlanta time and no automatic-charge promise at that minute", () => {
    const link = "https://example.com/visit?bt=fixture#report";
    const issueDeadlineMs = Date.parse("2026-12-04T18:30:00Z");
    const active = reportReminderEmail({ firstName: "Jane", link, issueDeadlineMs, nowMs: issueDeadlineMs - 1000 });
    const ended = reportReminderEmail({ firstName: "Jane", link, issueDeadlineMs, nowMs: issueDeadlineMs });
    for (const message of [active, ended]) {
      expect(message.html.match(/<a href=/g)).toHaveLength(1);
      expect(message.html).toContain(link);
      expect(message.text).toContain(link);
      expect(message.text).toContain("next scheduled billing time");
      expect(message.text).not.toMatch(/reply to this email/i);
      expect(message.html).not.toMatch(/reply to this email/i);
    }
    expect(active.text).toMatch(/Review by .+1:30 PM EST.*Atlanta time/);
    expect(active.text).toContain("won’t restart on its own");
    for (const body of [active.text, active.html]) {
      expect(body).toContain("send your message. Wait for confirmation");
      expect(body).toContain("24 hours after we sent your report");
    }
    expect(ended.text).not.toContain("Wait for confirmation");
    expect(ended.text).toContain("review period has ended");
    expect(ended.html).not.toContain("Review by");
  });

  it("shows one action, the same private link in both formats and the review deadline first", () => {
    const link = "https://example.com/visit?bt=fixture#report";
    const report = reportEmail({ firstName: "Lee", amount: "$189", deadline: "Fri, 3 PM ET", link, autoChargeBlocked: false });
    for (const message of [report, receiptEmail("Lee", "Your cleaning is paid", "Amount paid: $189", link)]) {
      expect(message.html.match(/<a /g)).toHaveLength(1);
      expect(message.html).toContain(`href="${link}"`);
      expect(message.html).not.toMatch(/mailto:|reply to this email/i);
      expect(message.html.match(/Gatehouse Home Cleaning/g)).toHaveLength(1);
      for (const body of [message.text, message.html]) {
        expect(body.split(link)).toHaveLength(2);
        expect(body).toContain("Report an issue");
        expect(body).toContain("send your message");
        expect(body).toContain("$189");
      }
    }
    for (const body of [report.html, report.text]) {
      expect(body.indexOf("Review by")).toBeLessThan(body.indexOf(link));
      expect(body.indexOf(link)).toBeLessThan(body.indexOf("Approve "));
      expect(body).toContain("24 hours");
    }
  });

  it("opens a short unsent draft without a recipient, private notes or client address", () => {
    const link = "https://example.com/cleaner?key=fixture&x=2#photos";
    const draft = new URL(cleanerEmailDraft({ visit_date: "2027-01-15", window: "morning", address: "Private address" }, link));
    expect(draft.protocol).toBe("mailto:");
    expect(draft.pathname).toBe("");
    expect([...draft.searchParams.keys()]).toEqual(["subject", "body"]);
    expect(draft.searchParams.get("subject")).toContain("Jan 15, 2027");
    const body = draft.searchParams.get("body")!;
    expect(body).toContain("7–11 AM ET");
    expect(body.split(link)).toHaveLength(2);
    expect(body).toContain("Finish & send report");
    expect(body).toContain("Call the client 60–90 minutes before you plan to leave for the home.");
    expect(body).toContain("Confirm entry with the client before leaving");
    expect(body).not.toMatch(/Private address|@|\$|client phone|door code/);
    expect(body.split(/\s+/).length).toBeLessThan(50);
  });

  it("the manual cleaner message explains entry, room restrictions and when to finish", () => {
    const text = cleanerJobMessage({ visit_date: "2027-01-15", window: "morning", address: "123 Test St" }, "https://example.com/job");
    expect(text).toContain("Jan 15, 2027 · 7–11 AM ET");
    expect(text).toContain("assigned Gatehouse visit");
    expect(text).toContain("Check entry and pet notes");
    expect(text).toContain("Call the client 60–90 minutes before you plan to leave for the home.");
    expect(text).toContain("No answer? Contact Gatehouse. If entry is still unconfirmed at departure time, don’t travel or send a report.");
    expect(text).toContain("Wait 15 minutes from your first call or text at the door.");
    expect(text).toContain("If the client still hasn’t responded, you may leave.");
    expect(text).toContain("Pause the visit and don’t submit a report.");
    expect(text).toContain("call or text the client first. If you still can’t enter, call or text Gatehouse");
    expect(text).toContain("one after photo per cleaned room where photos are allowed");
    expect(text).toContain('changes are saved, tap "Finish & send report"');
    expect(text).toContain("Keep this job link private");
  });
});
