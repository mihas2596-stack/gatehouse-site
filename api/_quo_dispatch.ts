import { dbRpc } from "./_db.js";
import { formatQuoMessage, quoPilotOrigin, quoVisitLink } from "./_quo_messages.js";
import { normalizePhone } from "./_sms.js";

export const QUO_VERSION = "2026-03-30";
const messageId = /^AC[A-Za-z0-9_-]{1,128}$/;
type Job = Parameters<typeof formatQuoMessage>[0] & { id: string; phone: string; test: boolean };
type Outcome = "accepted" | "failed" | "unknown" | "retry" | "obsolete";

// US geographic area codes from Google's libphonenumber, US mobile metadata.
// +1 alone also covers Canada and the Caribbean. Unknown/new prefixes fail closed.
// Source: github.com/google/libphonenumber/blob/master/resources/PhoneNumberMetadata.xml
const usAreaCodes = new Set(`
201 202 203 205 206 207 208 209 210 212 213 214 215 216 217 218 219 220 223 224 225 227 228 229
231 234 235 239 240 248 251 252 253 254 256 260 262 267 269 270 272 274 276 279 281 283 301 302
303 304 305 307 308 309 310 312 313 314 315 316 317 318 319 320 321 323 324 325 326 327 329 330
331 332 334 336 337 339 341 346 347 350 351 352 353 360 361 363 364 369 380 385 386 401 402 404
405 406 407 408 409 410 412 413 414 415 417 419 423 424 425 430 432 434 435 440 442 443 445 447
448 458 463 464 469 470 472 475 478 479 480 484 501 502 503 504 505 507 508 509 510 512 513 515
516 517 518 520 530 531 534 539 540 541 551 557 559 561 562 563 564 567 570 571 572 573 574 575
580 582 585 586 601 602 603 605 606 607 608 609 610 612 614 615 616 617 618 619 620 623 626 628
629 630 631 636 640 641 645 646 650 651 656 657 659 660 661 662 667 669 678 680 681 682 686 689
701 702 703 704 706 707 708 712 713 714 715 716 717 718 719 720 724 725 726 727 728 730 731 732
734 737 738 740 743 747 748 754 757 760 762 763 765 769 770 771 772 773 774 775 779 781 785 786
801 802 803 804 805 806 808 810 812 813 814 815 816 817 818 820 821 826 828 830 831 832 835 838
839 840 843 845 847 848 850 854 856 857 858 859 860 862 863 864 865 870 872 878 901 903 904 906
907 908 909 910 912 913 914 915 916 917 918 919 920 925 928 929 930 931 934 936 937 938 940 941
943 945 947 948 949 951 952 954 956 959 970 971 972 973 975 978 979 980 983 984 985 986 989
`.trim().split(/\s+/));

export function isUsRecipient(phone: string): boolean {
  return typeof phone === "string" && normalizePhone(phone) === phone && usAreaCodes.has(phone.slice(2, 5));
}

async function finish(job: string, outcome: Outcome, code: string | null, providerId: string | null = null) {
  const saved = await dbRpc("gh_quo_finish", { p_job: job, p_result: outcome, p_provider_id: providerId, p_code: code });
  if (saved !== true) throw new Error("queue_unavailable");
}

export async function dispatchQuo() {
  // Email-only rehearsal: no outbound text or queue claim.
  if (process.env.VERCEL_ENV === "preview") {
    if (process.env.QUO_SMS_MODE === "live") throw new Error("quo_configuration");
    return;
  }
  const mode = process.env.QUO_SMS_MODE;
  if (mode !== "live" && mode !== "pilot") return;
  const apiKey = process.env.QUO_API_KEY;
  const inbox = process.env.QUO_PHONE_NUMBER_ID || "";
  const pilot = mode === "pilot";
  const allowlisted = pilot ? normalizePhone(process.env.QUO_PILOT_PHONE) : null;
  if (!apiKey || !/^PN[A-Za-z0-9_-]{1,128}$/.test(inbox) || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(process.env.QUO_WEBHOOK_SECRET || "") ||
      (pilot && (!allowlisted || !isUsRecipient(allowlisted) || !quoPilotOrigin() ||
        !/^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY || ""))) ||
      (!pilot && process.env.VERCEL_ENV !== "production")) throw new Error("quo_configuration");

  for (let i = 0; i < 5; i++) {
    const claim = await dbRpc<{ id?: string }>("gh_quo_claim", { p_test: pilot, p_phone: allowlisted });
    if (!claim) throw new Error("queue_unavailable");
    if (!claim.id) return;
    // Re-read consent, STOP, routing, visit state and event currency immediately before send.
    const payload = await dbRpc<Job>("gh_quo_payload", { p_job: claim.id });
    if (!payload) { await finish(claim.id, "retry", "database_unavailable"); return; }
    if (!payload.id) { await finish(claim.id, "obsolete", "stale"); continue; }
    if (payload.id !== claim.id || payload.test !== pilot || (pilot && payload.phone !== allowlisted) || !isUsRecipient(payload.phone)) {
      await finish(claim.id, "failed", "recipient_ineligible"); continue;
    }
    // A pilot recipient agreed to a single confirmation, never follow-up texts.
    if (pilot && payload.kind !== "confirmed") {
      await finish(claim.id, "obsolete", "pilot_confirmation_only"); continue;
    }
    const link = quoVisitLink(payload);
    const content = link && formatQuoMessage(payload, link);
    if (!content || content.length > 1600) {
      await finish(claim.id, "failed", "message_unavailable"); continue;
    }

    // The documented send endpoint has no idempotency key. A lost POST
    // response or worker crash is reconciled manually, never posted twice.
    const requestedAt = new Date().toISOString();
    let response: Response;
    try {
      response = await fetch("https://api.quo.com/messages", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { Authorization: apiKey, "Quo-Api-Version": QUO_VERSION, "Content-Type": "application/json" },
        body: JSON.stringify({ content, from: inbox, to: [payload.phone] }),
      });
    } catch { await finish(claim.id, "unknown", "transport"); return; }
    if (response.status === 202) {
      const record = (await response.json().catch(() => null))?.data;
      if (record && typeof record.id === "string" && messageId.test(record.id) && record.phoneNumberId === inbox &&
          Array.isArray(record.to) && record.to.length === 1 && record.to[0] === payload.phone) {
        await finish(claim.id, "accepted", null, record.id); continue;
      }
      await finish(claim.id, "unknown", "invalid_acknowledgment"); return;
    }
    // A throttled POST was refused before submission. A 408/5xx can mask acceptance.
    const code = "http_" + response.status;
    if (response.status === 429) { await finish(claim.id, "retry", code); return; }
    if (response.status < 400 || response.status === 408 || response.status >= 500) {
      await finish(claim.id, "unknown", code); return;
    }
    if (response.status === 400) {
      // This title is a constant in Quo's versioned error schema. Do not
      // persist free-text error messages; validation errors can echo PII.
      const error = await response.json().catch(() => null);
      if (error?.title === "User Opted Out") {
        const blocked = await dbRpc("gh_quo_keyword", {
          p_id: "reject/" + claim.id, p_phone: payload.phone, p_keyword: "STOP", p_time: requestedAt,
        });
        if (blocked !== true) throw new Error("queue_unavailable");
        await finish(claim.id, "failed", "provider_opt_out"); continue;
      }
    }
    await finish(claim.id, "failed", code);
    if ([401, 402, 403].includes(response.status)) return;
  }
}
